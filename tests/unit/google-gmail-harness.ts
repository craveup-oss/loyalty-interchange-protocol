import { LoyaltyEngine } from "@loyalty-interchange/reference";
import {
  CampaignService,
  CustomerDataService,
  EngagementService,
  GmailMessagingAdapter,
  GmailSendLog,
  GoogleConnection,
  type CampaignState,
  type CustomerDataState,
  type EngagementState,
  type GmailSendLogState,
  type GmailSettings,
  type MessageJob
} from "@loyalty-interchange/server";
import type { AsyncStateStore } from "@loyalty-interchange/storage";
import { makeProgram } from "../fixtures.js";
import { FakeGoogle, MemorySecretStore, MemorySettingsStore, MemoryStateStore } from "./google-fakes.js";

export const REDIRECT = "http://127.0.0.1:8080/admin/api/v1/connect/google/callback";
export const GUESTS = [
  { id: "ada", name: "Ada Lovelace", marketing: true },
  { id: "ben", name: "Ben Ōtani", marketing: false },
  { id: "cy", name: "Cy Young", marketing: true }
] as const;

export interface GmailHarness {
  google: FakeGoogle;
  engine: LoyaltyEngine;
  customers: CustomerDataService;
  campaigns: CampaignService;
  engagement: EngagementService;
  connection: GoogleConnection;
  adapter: GmailMessagingAdapter;
  log: GmailSendLog;
  logStore: MemoryStateStore<GmailSendLogState>;
  secrets: MemorySecretStore;
  settings: MemorySettingsStore;
  waits: number[];
  /** `now` is the computer's clock. Add to `jump` as well when it is set to another time without time passing. */
  clock: { now: number; jump: number };
  /** While true, Google cannot be reached to end access. */
  revokeUnreachable(value: boolean): void;
  /** Another adapter over the same records, as after a restart. */
  restartAdapter(): GmailMessagingAdapter;
  /** Signs in with whichever account the fake offers. */
  connect(): Promise<void>;
  /** Sends the adapter's requests to another origin, such as a port where nothing listens. */
  reroute(origin: string | undefined): void;
  /** Makes the adapter's next spacing wait stop until released. */
  holdNextSleep(): { started: Promise<void>; release: () => void };
  send(input?: { purpose?: MessageJob["purpose"]; segment?: string; content?: Record<string, unknown>; key?: string }): Promise<MessageJob>;
  queue(input?: { purpose?: MessageJob["purpose"]; segment?: string; content?: Record<string, unknown>; key?: string }): Promise<MessageJob>;
  close(): Promise<void>;
}

let sequence = 0;

/** A connected install with three guests, one of whom has not agreed to marketing. */
export async function gmailHarness(overrides: GmailSettings = {}, timeoutMs = 2_000): Promise<GmailHarness> {
  const google = new FakeGoogle();
  google.redirectUris = [REDIRECT];
  const endpoints = await google.start();
  const engine = new LoyaltyEngine(makeProgram());
  const customers = await CustomerDataService.create({
    engine, persistEngine: () => undefined, store: new MemoryStateStore<CustomerDataState>()
  });
  for (const guest of GUESTS) {
    await customers.upsertProfile({
      member_id: guest.id, display_name: guest.name, email: `${guest.id}@example.test`,
      consent: { marketing: guest.marketing, source: "checkout" }
    });
  }
  const campaigns = await CampaignService.create({
    engine, persistEngine: () => undefined,
    store: new MemoryStateStore<CampaignState>() as AsyncStateStore<CampaignState>
  });
  await campaigns.upsertSegment({ segment_id: "everyone", name: "Everyone", member_ids: GUESTS.map(({ id }) => id) });
  await campaigns.upsertSegment({ segment_id: "ada-only", name: "Ada", member_ids: ["ada"] });
  await campaigns.upsertSegment({ segment_id: "cy-only", name: "Cy", member_ids: ["cy"] });
  const secrets = new MemorySecretStore();
  const settings = new MemorySettingsStore({
    sender_name: "Corner Bistro",
    postal_address: "1 Example Street, Springfield, 00000",
    public_url: "https://rewards.example.com",
    spacing_seconds: 3,
    ...overrides
  }, secrets);
  const clock = { now: Date.now(), jump: 0 };
  const waits: number[] = [];
  let revokeDown = false;
  const connection = new GoogleConnection({
    secrets, settings, endpoints, now: () => clock.now,
    fetch: (input, init) => revokeDown && String(input).endsWith("/revoke") ? Promise.reject(new TypeError("fetch failed")) : fetch(input, init)
  });
  await connection.saveClient({ client_id: google.clientId, client_secret: google.clientSecret });
  const connect = async (): Promise<void> => {
    const { url } = await connection.begin({ redirect_uri: REDIRECT, binding: "session" });
    await connection.complete({ ...(await google.consent(url)), binding: "session" });
  };
  await connect();
  const logStore = new MemoryStateStore<GmailSendLogState>();
  const log = await GmailSendLog.create({ store: logStore as AsyncStateStore<GmailSendLogState> });
  let rerouted: string | undefined;
  let held: { started: () => void; gate: Promise<void> } | undefined;
  const makeAdapter = (): GmailMessagingAdapter => new GmailMessagingAdapter({
    connection, settings, secrets, log, timeoutMs,
    fetch: (input, init) => fetch(rerouted ? String(input).replace(new URL(endpoints.gmailSend).origin, rerouted) : input, init),
    now: () => clock.now,
    ticks: () => clock.now - clock.jump,
    sleep: async (milliseconds) => {
      waits.push(milliseconds);
      const hold = held;
      held = undefined;
      if (hold) {
        hold.started();
        await hold.gate;
      }
      clock.now += milliseconds;
    },
    contactFor: (member) => {
      const profile = customers.profile(member.member_id);
      return profile ? { ...(profile.email ? { email: profile.email } : {}), ...(profile.display_name ? { name: profile.display_name } : {}) } : undefined;
    }
  });
  const adapter = makeAdapter();
  const engagement = await EngagementService.create({
    engine, campaigns, schedulerIntervalMs: false, adapters: [adapter],
    store: new MemoryStateStore<EngagementState>() as AsyncStateStore<EngagementState>
  });
  await engagement.upsertConnector({ connector_id: "gmail", name: "Gmail", type: "gmail", configuration: {} });
  const queue: GmailHarness["queue"] = (input = {}) => engagement.enqueue({
    idempotency_key: input.key ?? `job-${++sequence}`,
    connector_id: "gmail",
    segment_id: input.segment ?? "everyone",
    template_id: "note",
    content: input.content ?? { subject: "Soup of the day", text: "Tomato and basil, all week." },
    purpose: input.purpose ?? "marketing"
  });
  return {
    google, engine, customers, campaigns, engagement, connection, adapter, log, logStore, secrets, settings, waits, clock, queue, connect,
    restartAdapter: makeAdapter,
    revokeUnreachable: (value) => {
      revokeDown = value;
    },
    reroute: (origin) => {
      rerouted = origin;
    },
    holdNextSleep: () => {
      let started = (): void => undefined;
      let release = (): void => undefined;
      const begun = new Promise<void>((resolve) => { started = resolve; });
      const gate = new Promise<void>((resolve) => { release = resolve; });
      held = { started, gate };
      return { started: begun, release };
    },
    send: async (input) => engagement.runJob((await queue(input)).job_id),
    close: async () => {
      await engagement.close();
      await campaigns.close();
      await google.stop();
    }
  };
}

export function headersOf(raw: string): Map<string, string> {
  const head = raw.slice(0, raw.indexOf("\r\n\r\n")).replace(/\r\n[ \t]/g, " ");
  return new Map(head.split("\r\n").map((line) => {
    const colon = line.indexOf(":");
    return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()] as [string, string];
  }));
}

export function bodyOf(raw: string): string {
  return raw.slice(raw.indexOf("\r\n\r\n") + 4);
}
