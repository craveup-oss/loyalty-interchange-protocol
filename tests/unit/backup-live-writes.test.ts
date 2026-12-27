import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteStateStore, copySqliteDatabase } from "@loyalty-interchange/storage-sqlite";
import {
  backupLayout,
  createBackup,
  createDemoPlatform,
  restoreBackup,
  type BackupLayout
} from "@loyalty-interchange/server";

let directory: string;
let databasePath: string;
let layout: BackupLayout;

function save(key: string, value: string): void {
  const store = new SqliteStateStore<string>({ path: databasePath, key });
  store.save(value);
  store.close();
}

function load<T>(path: string, key: string): T | null {
  const store = new SqliteStateStore<T>({ path, key });
  try {
    return store.load();
  } finally {
    store.close();
  }
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "lip-backup-live-"));
  databasePath = join(directory, "reference.db");
  save("seed", "first");
  // Larger than one copy step, so the copy spans several turns and writes land inside it.
  save("padding", "x".repeat(12_000_000));
  layout = backupLayout(databasePath);
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

// Commits the same number under two keys, again and again, and never moves its
// writes out of the write-ahead log: only a copy made through SQLite can see them.
const WRITER = `
  const Database = require("better-sqlite3");
  const database = new Database(process.argv[1]);
  database.pragma("journal_mode = WAL");
  database.pragma("wal_autocheckpoint = 0");
  database.pragma("busy_timeout = 5000");
  const put = database.prepare(
    "INSERT INTO lip_state (state_key, value, updated_at) VALUES (?, ?, ?) " +
    "ON CONFLICT(state_key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
  );
  const commit = database.transaction((count) => {
    const at = new Date().toISOString();
    put.run("pair-a", JSON.stringify(count), at);
    put.run("pair-b", JSON.stringify(count), at);
  });
  let count = 0;
  const next = () => {
    count += 1;
    commit(count);
    process.stdout.write(count + "\\n");
    setTimeout(next, 2);
  };
  next();
`;

interface Writer {
  committed(): number;
  reaches(count: number): Promise<void>;
  stop(): Promise<void>;
}

function startWriter(): Writer {
  const child: ChildProcess = spawn(process.execPath, ["-e", WRITER, databasePath], {
    stdio: ["ignore", "pipe", "pipe"]
  });
  let committed = 0;
  let problem = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    const counts = chunk.toString().trim().split("\n").map(Number).filter(Number.isFinite);
    committed = Math.max(committed, ...counts);
  });
  child.stderr?.on("data", (chunk: Buffer) => { problem += chunk.toString(); });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  return {
    committed: () => committed,
    reaches: async (count) => {
      while (committed < count) {
        if (child.exitCode !== null) throw new Error(`The writer stopped early: ${problem}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
    stop: async () => {
      child.kill();
      await exited;
    }
  };
}

describe("a backup taken while another process is writing", () => {
  it("holds every write that was committed before it started, and no half-made one", async () => {
    const writer = startWriter();
    try {
      await writer.reaches(20);
      const plain = join(directory, "plain-copy.db");
      copyFileSync(databasePath, plain);
      const before = writer.committed();
      const record = await createBackup(layout, { now: new Date() });
      await writer.reaches(writer.committed() + 1);
      const after = writer.committed();

      const copy = join(directory, "read-back.db");
      copyFileSync(join(layout.folder, record.name), copy);
      const first = load<number>(copy, "pair-a");
      expect(first).toBe(load<number>(copy, "pair-b"));
      expect(first).toBeGreaterThanOrEqual(before);
      expect(first).toBeLessThanOrEqual(after);
      expect(load<string>(copy, "seed")).toBe("first");
      // What a copy of the bytes would have saved: none of the other process's writes.
      expect(load<number>(plain, "pair-a")).toBeNull();
    } finally {
      await writer.stop();
    }
  }, 30_000);
});

describe("a backup taken while guests are being written", () => {
  const GUESTS_BEFORE = 40;

  it("restores to a consistent state with guest profiles and campaigns", async () => {
    const platform = await createDemoPlatform({ databasePath, reset: true, seed: false });
    const addGuest = (index: number) => platform.customerData.upsertProfile({
      member_id: `member-${String(index).padStart(4, "0")}`,
      display_name: `Guest ${index}`,
      email: `guest-${index}@example.test`,
      attributes: { note: "x".repeat(50_000) },
      consent: { marketing: index % 2 === 0, source: "signup-form" }
    });
    for (let index = 0; index < GUESTS_BEFORE; index += 1) await addGuest(index);
    const segment = await platform.campaigns.upsertSegment({ name: "First guests", member_ids: ["member-0000"] });
    const campaign = await platform.campaigns.upsertCampaign({
      name: "Welcome back",
      reward_id: "five-off",
      segment_id: segment.segment_id
    });

    let written = GUESTS_BEFORE;
    let writing = true;
    const writer = (async () => {
      while (writing) {
        await addGuest(written);
        written += 1;
        await new Promise((resolve) => setImmediate(resolve));
      }
    })();
    const during = { start: 0, end: 0 };
    const record = await createBackup(layout, {
      now: new Date(),
      copy: async (source, destination) => {
        during.start = written;
        await copySqliteDatabase(source, destination);
        during.end = written;
      }
    });
    writing = false;
    await writer;
    await platform.close();
    expect(during.end).toBeGreaterThan(during.start);

    await restoreBackup({ databasePath, backupPath: join(layout.folder, record.name) });
    const restored = await createDemoPlatform({ databasePath, seed: false });
    try {
      const profiles = restored.customerData.listProfiles();
      const members = new Set(restored.engine.inspectAdmin().members.map(({ member }) => member.member_id));
      expect(profiles.length).toBeGreaterThanOrEqual(during.start);
      expect(profiles.length).toBeLessThanOrEqual(during.end + 1);
      expect(profiles.every((profile) => members.has(profile.member_id))).toBe(true);
      expect(profiles.find((profile) => profile.member_id === "member-0039")).toMatchObject({
        email: "guest-39@example.test",
        consent: { marketing: false }
      });
      expect(restored.campaigns.snapshot().campaigns).toEqual([
        expect.objectContaining({ campaign_id: campaign.campaign_id, name: "Welcome back" })
      ]);
    } finally {
      await restored.close();
    }
  }, 30_000);
});
