import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LoyaltyEngine, type LoyaltyEngineState } from "@loyalty-interchange/reference";
import { SqliteStateStore } from "@loyalty-interchange/storage-sqlite";
import { makeContext, makeEnroll, makeHybridProgram, makeOrder, makeProgram } from "../../../tests/fixtures.js";
import {
  exportSqliteMigration,
  importSqliteMigration,
  parseMigrationArchive,
  readMigrationArchive,
  writeMigrationArchive
} from "./migration.js";

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(resolve(tmpdir(), "lip-migration-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })
  ));
});

function sourceState(): {
  engine: LoyaltyEngine;
  accrualRequest: Parameters<LoyaltyEngine["postAccrual"]>[0];
  accrualEntryId: string;
} {
  const engine = new LoyaltyEngine(makeProgram());
  engine.enroll(makeEnroll());
  const accrualRequest = {
    context: makeContext("migration-accrual"),
    member_id: "member-001",
    order: makeOrder({ order_id: "migration-order" })
  };
  const accrual = engine.postAccrual(accrualRequest);
  engine.reserve({
    context: makeContext("migration-reserve"),
    redemption_id: "migration-redemption",
    member_id: "member-001",
    reward_id: "one-dollar-off",
    order: makeOrder({ order_id: "migration-redemption-order" })
  });
  return {
    engine,
    accrualRequest,
    accrualEntryId: accrual.entry.entry_id
  };
}

function saveState(path: string, state: LoyaltyEngineState): void {
  const store = new SqliteStateStore<LoyaltyEngineState>({
    path,
    key: state.program_id
  });
  store.save(state);
  store.close();
}

function loadState(path: string, programId: string): LoyaltyEngineState | null {
  const store = new SqliteStateStore<LoyaltyEngineState>({ path, key: programId });
  const state = store.load();
  store.close();
  return state;
}

describe("OpenRegulars migration archive", () => {
  it("exports and imports the complete engine state without losing idempotency", async () => {
    const directory = await temporaryDirectory();
    const source = resolve(directory, "source.db");
    const target = resolve(directory, "target.db");
    const output = resolve(directory, "migration.json");
    const program = makeProgram();
    const fixture = sourceState();
    const state = fixture.engine.exportState();
    saveState(source, state);

    const archive = exportSqliteMigration({ databasePath: source, program });
    expect(archive.summary).toMatchObject({
      members: 1,
      balances: 1,
      ledger_entries: 1,
      reservations: 1,
      open_reservations: 1,
      order_accruals: 1
    });
    expect(archive.summary.idempotency_records).toBeGreaterThanOrEqual(3);

    await writeMigrationArchive(output, archive);
    expect((await stat(output)).mode & 0o777).toBe(0o600);
    const fromFile = await readMigrationArchive(output, program);
    importSqliteMigration({ archive: fromFile, databasePath: target, program });

    expect(loadState(target, program.program_id)).toEqual(state);
    const restored = new LoyaltyEngine(program, { state: fromFile.state });
    const retried = restored.postAccrual({
      ...fixture.accrualRequest,
      context: {
        ...fixture.accrualRequest.context,
        request_id: "migration-retry"
      }
    });
    expect(retried.entry.entry_id).toBe(fixture.accrualEntryId);
    expect(restored.getLedger()).toHaveLength(1);
  });

  it("rejects tampering, a different target program, and accidental overwrite", async () => {
    const directory = await temporaryDirectory();
    const source = resolve(directory, "source.db");
    const target = resolve(directory, "target.db");
    const program = makeProgram();
    const state = sourceState().engine.exportState();
    saveState(source, state);
    const archive = exportSqliteMigration({ databasePath: source, program });

    const tampered = structuredClone(archive);
    tampered.state.points[0]![1] += 1;
    expect(() => parseMigrationArchive(tampered)).toThrow(/checksum/);

    const changedProgram = makeProgram();
    changedProgram.earn_rate.points += 1;
    expect(() => parseMigrationArchive(archive, changedProgram)).toThrow(/target program/);

    importSqliteMigration({ archive, databasePath: target, program });
    expect(() =>
      importSqliteMigration({ archive, databasePath: target, program })
    ).toThrow(/already exists/);
    expect(() =>
      importSqliteMigration({ archive, databasePath: target, program, force: true })
    ).not.toThrow();
  });

  it("refuses missing source databases and existing output files", async () => {
    const directory = await temporaryDirectory();
    const missing = resolve(directory, "missing.db");
    expect(() =>
      exportSqliteMigration({ databasePath: missing, program: makeProgram() })
    ).toThrow(/does not exist/);

    const source = resolve(directory, "source.db");
    const output = resolve(directory, "migration.json");
    const state = sourceState().engine.exportState();
    saveState(source, state);
    const archive = exportSqliteMigration({
      databasePath: source,
      program: makeProgram()
    });
    await writeMigrationArchive(output, archive);
    await expect(writeMigrationArchive(output, archive)).rejects.toThrow();
    expect(JSON.parse(await readFile(output, "utf8"))).toMatchObject({
      format: "lip-engine-state",
      format_version: 1
    });
  });

  it.each(["balance", "ledger entry", "expiring lot"])(
    "refuses a %s outside the safe integer range before writing it anywhere",
    async (place) => {
      const directory = await temporaryDirectory();
      const source = resolve(directory, "source.db");
      const target = resolve(directory, "target.db");
      const program = makeProgram();
      const state = sourceState().engine.exportState();
      saveState(source, state);
      const unsafe = structuredClone(exportSqliteMigration({ databasePath: source, program }));
      if (place === "balance") unsafe.state.points[0]![1] = Number.MAX_SAFE_INTEGER + 1;
      if (place === "ledger entry") unsafe.state.ledger[0]![1].amount = -Number.MAX_SAFE_INTEGER - 1;
      if (place === "expiring lot") unsafe.state.point_lots[0]![1].remaining = 0.5;
      unsafe.checksum.value = createHash("sha256")
        .update(JSON.stringify({ program: unsafe.program, state: unsafe.state }))
        .digest("hex");

      expect(() => importSqliteMigration({ archive: unsafe, databasePath: target, program })).toThrow(/safe integer range/);
      expect(existsSync(target)).toBe(false);
      saveState(source, unsafe.state);
      expect(() => exportSqliteMigration({ databasePath: source, program })).toThrow(/safe integer range/);
    }
  );

  const withPoints = (balance: number, remaining: number) => {
    const program = makeProgram();
    const state = sourceState().engine.exportState();
    state.points[0]![1] = balance;
    state.point_lots[0]![1].remaining = remaining;
    return { program, state };
  };

  it.each([
    ["an expiring balance below zero", 10, -1, /must not be negative/],
    ["a balance that would leave the range when its points expire", 1 - Number.MAX_SAFE_INTEGER, 2, /safe integer range/]
  ])("refuses %s", async (_name, balance, remaining, message) => {
    const source = resolve(await temporaryDirectory(), "source.db");
    const { program, state } = withPoints(balance, remaining);
    saveState(source, state);
    expect(() => exportSqliteMigration({ databasePath: source, program })).toThrow(message);
  });

  it.each([
    ["an ordinary negative balance", -40, 0],
    ["a negative balance that still has expiring points", -40, 11],
    ["the lowest balance", -Number.MAX_SAFE_INTEGER, 0],
    ["a balance that reaches the lowest amount when its points expire", 2 - Number.MAX_SAFE_INTEGER, 2]
  ])("still moves %s", async (_name, balance, remaining) => {
    const directory = await temporaryDirectory();
    const source = resolve(directory, "source.db");
    const target = resolve(directory, "target.db");
    const { program, state } = withPoints(balance, remaining);
    saveState(source, state);
    importSqliteMigration({ archive: exportSqliteMigration({ databasePath: source, program }), databasePath: target, program });
    expect(loadState(target, program.program_id)!.points[0]![1]).toBe(balance);
  });

  it("counts expiring points without a unit as the program's main one", async () => {
    const source = resolve(await temporaryDirectory(), "source.db");
    const { program, state } = withPoints(1 - Number.MAX_SAFE_INTEGER, 2);
    Object.assign(state.point_lots[0]![1], { unit: null });
    saveState(source, state);
    expect(() => exportSqliteMigration({ databasePath: source, program })).toThrow(/safe integer range/);
  });

  /** One captured redemption that used two lots, and one reversed. Costs 100 points each. */
  function redeemed() {
    const program = makeProgram();
    const engine = new LoyaltyEngine(program);
    engine.enroll(makeEnroll());
    for (const [id, amount] of [["a", 60], ["b", 240]] as const) {
      engine.postManualAdjustment({
        context: makeContext(`credit-${id}`), member_id: "member-001", program_id: program.program_id, adjustment_id: id,
        amount, classification: "correction", reason: "Synthetic", qualifies_for_tier: false
      });
    }
    const redeem = (id: string) => {
      const { reservation } = engine.reserve({
        context: makeContext(`reserve-${id}`), redemption_id: id, member_id: "member-001", reward_id: "one-dollar-off",
        order: makeOrder({ order_id: `order-${id}` })
      });
      engine.capture({ context: makeContext(`capture-${id}`), reservation_id: reservation.reservation_id, order_id: `order-${id}` });
      return reservation.reservation_id;
    };
    const captured = redeem("kept");
    engine.reverse({ context: makeContext("reverse"), reservation_id: redeem("reversed"), reason: "Synthetic" });
    return { program, captured, state: engine.exportState() };
  }

  it("moves a captured and a reversed redemption, and the captured one can still be reversed", async () => {
    const directory = await temporaryDirectory();
    const source = resolve(directory, "source.db");
    const target = resolve(directory, "target.db");
    const { program, captured, state } = redeemed();
    expect(state.point_lot_consumptions.map(([id, used]) => [id, used.reduce((sum, { amount }) => sum + amount, 0)])).toEqual([[captured, 100]]);
    saveState(source, state);
    importSqliteMigration({ archive: exportSqliteMigration({ databasePath: source, program }), databasePath: target, program });
    const engine = new LoyaltyEngine(program, { state: loadState(target, program.program_id)! });
    engine.reverse({ context: makeContext("reverse-kept"), reservation_id: captured, reason: "Synthetic" });
    const after = engine.exportState();
    expect(after.points[0]![1]).toBe(300);
    expect(after.point_lots.reduce((sum, [, { remaining }]) => sum + remaining, 0)).toBe(300);
    saveState(source, after);
    expect(() => exportSqliteMigration({ databasePath: source, program })).not.toThrow();
  });

  it.each([
    ["negative", [-1]],
    ["fractional", [0.5]],
    ["unsafe", [Number.MAX_SAFE_INTEGER + 1]],
    ["more than the redemption cost", [60, 41]]
  ])("refuses redeemed amounts that are %s", async (_name, used) => {
    const source = resolve(await temporaryDirectory(), "source.db");
    const { program, state } = redeemed();
    const entryId = state.point_lots[0]![0];
    state.point_lot_consumptions[0]![1] = used.map((amount) => ({ entryId, amount }));
    saveState(source, state);
    expect(() => exportSqliteMigration({ databasePath: source, program })).toThrow(/does not match its cost/);
  });

  it("moves what the engine leaves at both ends of the range, in every account", async () => {
    const program = makeHybridProgram();
    const engine = new LoyaltyEngine(program);
    engine.enroll(makeEnroll());
    const top = Number.MAX_SAFE_INTEGER;
    for (const unit of ["points", "credits", "stamps"] as const) {
      for (const [index, amount] of [-top, top, top, -5].entries()) {
        engine.postManualAdjustment({
          context: makeContext(`${unit}-${index}`), member_id: "member-001", program_id: program.program_id, adjustment_id: `${unit}-${index}`,
          unit, amount, classification: "correction", reason: "Synthetic", qualifies_for_tier: false
        });
      }
    }
    const directory = await temporaryDirectory();
    const source = resolve(directory, "source.db");
    saveState(source, engine.exportState());
    const archive = exportSqliteMigration({ databasePath: source, program });
    expect(() => importSqliteMigration({ archive, databasePath: resolve(directory, "target.db"), program })).not.toThrow();
  });
});
