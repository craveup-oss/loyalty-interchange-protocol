import { createHash, createHmac, randomUUID } from "node:crypto";
import type { Member, RedemptionReservation } from "@loyalty-interchange/protocol";
import type { LoyaltyEngine } from "@loyalty-interchange/reference";
import { EngineError } from "@loyalty-interchange/reference";
import type { AsyncStateStore } from "@loyalty-interchange/storage";
import type { CampaignService } from "./campaigns.js";
import { MEMBER_ERASED, onlyErasedGuests, settledStatus, withoutErasedGuests } from "./engagement-erasure.js";
import { DeliveryStopped, agreedToMarketing, currentRecipient } from "./engagement-recheck.js";
import { checkedSender } from "./outbound-request.js";
import { assertSafeOutboundUrl, type SafeOutboundUrlOptions } from "./outbound-url.js";
import { countReservationStatuses } from "./reservation-counts.js";

export interface MessagingConnector {
  connector_id: string;
  name: string;
  type: string;
  active: boolean;
  created_at: string;
  updated_at: string;
}

interface StoredMessagingConnector extends MessagingConnector {
  configuration: Record<string, unknown>;
  secret?: string;
}

export interface MessageDelivery {
  delivery_id: string;
  member_id: string;
  status: "pending" | "delivered" | "failed" | "skipped";
  attempts: number;
  next_attempt_at?: string;
  delivered_at?: string;
  error?: string;
}

export interface MessageJob {
  job_id: string;
  idempotency_key: string;
  connector_id: string;
  segment_id: string;
  template_id: string;
  content: Record<string, unknown>;
  purpose: "marketing" | "transactional";
  status: "queued" | "running" | "completed" | "partial" | "failed";
  created_at: string;
  completed_at?: string;
  deliveries: MessageDelivery[];
}

export interface EngagementState {
  version: 1;
  connectors: StoredMessagingConnector[];
  jobs: MessageJob[];
}

export interface EngagementServiceOptions {
  store: AsyncStateStore<EngagementState>;
  engine: LoyaltyEngine;
  campaigns: CampaignService;
  reset?: boolean;
  schedulerIntervalMs?: number | false;
  adapters?: MessagingConnectorAdapter[];
  /** Development-only opt-in for loopback/private connector receivers. */
  allowPrivateNetworks?: boolean;
}

export interface EngagementSnapshot {
  connectors: Array<MessagingConnector & {
    configuration: Record<string, unknown>;
    secret_configured: boolean;
  }>;
  jobs: MessageJob[];
}

export interface ConnectorDelivery {
  message_id: string;
  member: Member;
  template_id: string;
  content: Record<string, unknown>;
  purpose: MessageJob["purpose"];
  occurred_at: string;
}

export interface ConnectorDeliveryInput {
  connector: MessagingConnector;
  configuration: Record<string, unknown>;
  secret?: string;
  delivery: ConnectorDelivery;
  /** How many guests this job goes to, without the skipped ones. */
  recipients: number;
  /** When the job was queued. `delivery.occurred_at` is when this attempt began. */
  queued_at: string;
  /**
   * The guest as they are now. Throws DeliveryStopped when the message must not
   * go to them any more: let that pass. It reads memory only, so an adapter that
   * waits or queues calls it immediately before the message leaves.
   */
  recheck(): Member;
}

export interface MessagingConnectorAdapter {
  type: string;
  /** False when the credential is a connection the adapter keeps itself, such as an OAuth sign-in. */
  requiresSecret?: boolean;
  /**
   * Where this adapter would reach a guest. With it, a marketing job sends one
   * copy per address, and none to an address whose holder said no. It is called
   * for many guests at once, so it must answer from memory.
   */
  addressFor?(member: Member): string | undefined;
  deliver(input: ConnectorDeliveryInput): Promise<void>;
}

export interface EngagementAnalytics {
  generated_at: string;
  members: {
    total: number;
    active: number;
    marketing_consented: number;
  };
  balances: Array<{
    unit: string;
    outstanding: number;
    reserved: number;
  }>;
  ledger_by_day: Array<{
    date: string;
    unit: string;
    earned: number;
    redeemed: number;
    expired: number;
  }>;
  rewards: Array<{
    reward_id: string;
    reserved: number;
    captured: number;
    reversed: number;
    expired: number;
  }>;
  campaigns: {
    configured: number;
    runs: number;
    members_targeted: number;
    rewards_issued: number;
  };
}

function timestamp(): string {
  return new Date().toISOString();
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function withDelivery(job: MessageJob, delivery: MessageDelivery): MessageJob {
  return {
    ...job,
    deliveries: job.deliveries.map((candidate) =>
      candidate.delivery_id === delivery.delivery_id ? delivery : candidate
    )
  };
}

function validateUrl(value: unknown, options: SafeOutboundUrlOptions): string {
  if (typeof value !== "string") {
    throw new EngineError("validation_failed", "Connector URL is required", 422);
  }
  if (!URL.canParse(value)) {
    throw new EngineError("validation_failed", "Connector URL is invalid", 422);
  }
  try {
    return assertSafeOutboundUrl(value, options).toString();
  } catch (error) {
    throw new EngineError("validation_failed", `Connector URL is not allowed: ${(error as Error).message}`, 422);
  }
}

function connectorAddress({ configuration }: { configuration: Record<string, unknown> }): unknown {
  const url = configuration["url"];
  return typeof url === "string" && URL.canParse(url) ? new URL(url).toString() : url;
}

export class WebhookMessagingAdapter implements MessagingConnectorAdapter {
  public readonly type = "webhook";

  public constructor(
    private readonly fetchImpl?: typeof globalThis.fetch,
    private readonly policy: SafeOutboundUrlOptions = {}
  ) {}

  public async deliver(input: {
    configuration: Record<string, unknown>;
    secret?: string;
    delivery: ConnectorDelivery;
    recheck?: () => Member;
  }): Promise<void> {
    const url = validateUrl(input.configuration["url"], this.policy);
    if (!input.secret) {
      throw new EngineError("invalid_state", "Webhook connector secret is not configured", 422);
    }
    const send = await checkedSender(url, AbortSignal.timeout(5_000), { ...this.policy, fetch: this.fetchImpl });
    input.recheck?.();
    const body = JSON.stringify(input.delivery);
    const occurredAt = timestamp();
    const signature = createHmac("sha256", input.secret)
      .update(`${occurredAt}.${body}`)
      .digest("hex");
    const response = await send({
      headers: {
        "content-type": "application/json",
        "x-lip-message-id": input.delivery.message_id,
        "x-lip-message-timestamp": occurredAt,
        "x-lip-message-signature": `v1=${signature}`
      },
      body
    });
    if (!response.ok) {
      throw new Error(`Connector returned HTTP ${response.status}`);
    }
  }
}

export class EngagementService {
  private readonly store: AsyncStateStore<EngagementState>;
  private readonly engine: LoyaltyEngine;
  private readonly campaigns: CampaignService;
  private readonly adapters = new Map<string, MessagingConnectorAdapter>();
  private readonly scheduler: NodeJS.Timeout | undefined;
  private readonly policy: SafeOutboundUrlOptions;
  private state: EngagementState;
  private revision: number;
  private running = false;
  /** The state last written to the store, which may still hold what a newer state removed. */
  private saved: EngagementState | undefined;
  /** The state a save in progress is carrying. */
  private saving: EngagementState | undefined;
  /** A save reported failure, so the store may hold a state other than `saved`. */
  private unconfirmed = false;
  private writes: Promise<void> = Promise.resolve();
  /**
   * Members whose erasure is saved. Only forgetMembers adds to it: the member
   * record already looks erased while the erase can still fail to save.
   */
  private forgotten: ReadonlySet<string> = new Set();
  /** Deliveries handed to the connector that it has not answered yet. */
  private readonly sending = new Set<string>();
  /** The run in progress for each job. Two runs of one job would overwrite each other's outcomes. */
  private readonly runs = new Map<string, Promise<MessageJob>>();
  private readonly isForgotten = (memberId: string): boolean => this.forgotten.has(memberId);
  private readonly isSending = (deliveryId: string): boolean => this.sending.has(deliveryId);

  private constructor(
    options: EngagementServiceOptions,
    state: EngagementState,
    revision: number
  ) {
    this.store = options.store;
    this.engine = options.engine;
    this.campaigns = options.campaigns;
    this.policy = { allowPrivateNetworks: options.allowPrivateNetworks === true };
    for (const adapter of [new WebhookMessagingAdapter(undefined, this.policy), ...(options.adapters ?? [])]) {
      this.adapters.set(adapter.type, adapter);
    }
    this.state = state;
    this.revision = revision;
    if (options.schedulerIntervalMs !== false) {
      this.scheduler = setInterval(() => {
        this.runDueJobs().catch((error: unknown) => {
          console.error(
            `[lip] engagement scheduler failed: ${error instanceof Error ? error.message : String(error)}`
          );
        });
      }, options.schedulerIntervalMs ?? 30_000);
      this.scheduler.unref();
    }
  }

  public static async create(options: EngagementServiceOptions): Promise<EngagementService> {
    if (options.reset) await options.store.clear();
    const loaded = await options.store.load();
    const state = loaded?.state ?? { version: 1 as const, connectors: [], jobs: [] };
    if (state.version !== 1) {
      await options.store.close();
      throw new EngineError("invalid_state", "Stored engagement state is incompatible", 500);
    }
    const service = new EngagementService(options, state, loaded?.revision ?? 0);
    if (loaded) service.saved = state;
    // Saves a new store, and removes what earlier versions kept about erased guests.
    await service.forgetMembers(options.engine.erasedMemberIds());
    return service;
  }

  public snapshot(): EngagementSnapshot {
    return {
      connectors: this.state.connectors.map(({ secret, ...connector }) => ({
        ...structuredClone(connector),
        secret_configured: Boolean(secret)
      })),
      jobs: structuredClone(this.state.jobs)
    };
  }

  public async upsertConnector(input: {
    connector_id?: string;
    name: string;
    type: string;
    active?: boolean;
    configuration: Record<string, unknown>;
    secret?: string;
  }): Promise<MessagingConnector> {
    if (!input.name.trim()) {
      throw new EngineError("validation_failed", "Connector name is required", 422);
    }
    if (!this.adapters.has(input.type)) {
      throw new EngineError("validation_failed", `Connector type ${input.type} is not registered`, 422);
    }
    if (input.secret !== undefined && input.secret.length < 16) {
      throw new EngineError("validation_failed", "Connector secret must contain at least 16 characters", 422);
    }
    const existing = input.connector_id
      ? this.state.connectors.find(({ connector_id }) => connector_id === input.connector_id)
      : undefined;
    const active = input.active ?? existing?.active ?? true;
    const moved = existing !== undefined && connectorAddress(existing) !== connectorAddress(input);
    // A connector can always be switched off as it is, also when its URL is no longer allowed.
    if (input.type === "webhook" && (active || moved || existing?.type !== input.type)) {
      validateUrl(input.configuration["url"], this.policy);
    }
    const keptSecret = moved ? undefined : existing?.secret;
    if (!input.secret && !keptSecret && this.adapters.get(input.type)?.requiresSecret !== false) {
      throw new EngineError("validation_failed", existing?.secret
        ? "A new secret is required when a connector's URL changes"
        : "A secret is required for this type of connector", 422);
    }
    const now = timestamp();
    const connector: StoredMessagingConnector = {
      connector_id: existing?.connector_id ?? input.connector_id ?? `connector_${randomUUID()}`,
      name: input.name.trim(),
      type: input.type,
      active,
      configuration: structuredClone(input.configuration),
      ...(input.secret ? { secret: input.secret } : keptSecret ? { secret: keptSecret } : {}),
      created_at: existing?.created_at ?? now,
      updated_at: now
    };
    this.state = {
      ...this.state,
      connectors: existing
        ? this.state.connectors.map((candidate) =>
            candidate.connector_id === connector.connector_id ? connector : candidate
          )
        : [...this.state.connectors, connector]
    };
    await this.save();
    return {
      connector_id: connector.connector_id,
      name: connector.name,
      type: connector.type,
      active: connector.active,
      created_at: connector.created_at,
      updated_at: connector.updated_at
    };
  }

  public async removeConnector(connectorId: string): Promise<boolean> {
    if (this.state.jobs.some((job) =>
      job.connector_id === connectorId && ["queued", "running", "partial"].includes(job.status)
    )) {
      throw new EngineError("conflict", "Connector has unfinished message jobs", 409);
    }
    const connectors = this.state.connectors.filter(
      ({ connector_id }) => connector_id !== connectorId
    );
    if (connectors.length === this.state.connectors.length) return false;
    this.state = { ...this.state, connectors };
    await this.save();
    return true;
  }

  public async enqueue(input: {
    idempotency_key: string;
    connector_id: string;
    segment_id: string;
    template_id: string;
    content: Record<string, unknown>;
    purpose?: MessageJob["purpose"];
  }): Promise<MessageJob> {
    if (!input.idempotency_key.trim() || !input.template_id.trim()) {
      throw new EngineError("validation_failed", "Idempotency key and template id are required", 422);
    }
    const prior = this.state.jobs.find(({ idempotency_key }) =>
      idempotency_key === input.idempotency_key
    );
    if (prior) {
      // Words removed with the guests they were for cannot be compared any more.
      const wordless = onlyErasedGuests(prior, this.isForgotten);
      const priorFacts = {
        connector_id: prior.connector_id,
        segment_id: prior.segment_id,
        template_id: prior.template_id,
        content: wordless ? {} : prior.content,
        purpose: prior.purpose
      };
      const nextFacts = {
        connector_id: input.connector_id,
        segment_id: input.segment_id,
        template_id: input.template_id,
        content: wordless ? {} : input.content,
        purpose: input.purpose ?? "marketing"
      };
      if (fingerprint(priorFacts) !== fingerprint(nextFacts)) {
        throw new EngineError("conflict", "Message idempotency key has different facts", 409);
      }
      return structuredClone(prior);
    }
    const connector = this.state.connectors.find(
      ({ connector_id }) => connector_id === input.connector_id
    );
    if (!connector?.active) {
      throw new EngineError("not_found", "Active connector was not found", 404);
    }
    const purpose = input.purpose ?? "marketing";
    const members = this.campaigns.membersForSegment(input.segment_id);
    const deliveries: MessageDelivery[] = members.map((memberId) => {
      const consented = agreedToMarketing(this.engine.member(memberId));
      return {
        delivery_id: `message_${randomUUID()}`,
        member_id: memberId,
        status: purpose === "marketing" && !consented ? "skipped" : "pending",
        attempts: 0,
        ...(purpose === "marketing" && !consented ? { error: "marketing_consent_required" } : {})
      };
    });
    const job: MessageJob = withoutErasedGuests({
      job_id: `message_job_${randomUUID()}`,
      idempotency_key: input.idempotency_key,
      connector_id: input.connector_id,
      segment_id: input.segment_id,
      template_id: input.template_id,
      content: structuredClone(input.content),
      purpose,
      status: deliveries.every(({ status }) => status === "skipped") ? "completed" : "queued",
      created_at: timestamp(),
      ...(deliveries.every(({ status }) => status === "skipped")
        ? { completed_at: timestamp() }
        : {}),
      deliveries
    }, this.isForgotten);
    this.state = {
      ...this.state,
      jobs: [job, ...this.state.jobs].slice(0, 200)
    };
    await this.save();
    return structuredClone(job);
  }

  /** Runs a job. While it runs, another call for the same job gets this run's result. */
  public runJob(jobId: string): Promise<MessageJob> {
    const active = this.runs.get(jobId);
    if (active) return active;
    const run = this.runOnce(jobId).finally(() => {
      this.runs.delete(jobId);
    });
    this.runs.set(jobId, run);
    return run;
  }

  private async runOnce(jobId: string): Promise<MessageJob> {
    const job = this.state.jobs.find(({ job_id }) => job_id === jobId);
    if (!job) throw new EngineError("not_found", `Message job ${jobId} was not found`, 404);
    const connector = this.state.connectors.find(
      ({ connector_id }) => connector_id === job.connector_id
    );
    if (!connector?.active) {
      throw new EngineError("invalid_state", "Message connector is inactive", 409);
    }
    const adapter = this.adapters.get(connector.type);
    if (!adapter) throw new EngineError("invalid_state", "Message connector adapter is unavailable", 500);
    let workingJob: MessageJob = { ...structuredClone(job), status: "running" };
    await this.saveJob(workingJob);
    const now = Date.now();
    const deliveryIds = workingJob.deliveries.map(({ delivery_id }) => delivery_id);
    for (const deliveryId of deliveryIds) {
      // Re-read: an erasure may have changed the job while a message was out.
      workingJob = this.currentJob(jobId) ?? workingJob;
      const delivery = workingJob.deliveries.find(
        ({ delivery_id }) => delivery_id === deliveryId
      );
      if (
        !delivery ||
        delivery.status === "delivered" ||
        delivery.status === "skipped" ||
        delivery.attempts >= 5 ||
        (delivery.next_attempt_at && Date.parse(delivery.next_attempt_at) > now)
      ) continue;
      let outcome: MessageDelivery;
      this.sending.add(deliveryId);
      try {
        outcome = await this.attempt(workingJob, delivery, connector, adapter);
      } finally {
        this.sending.delete(deliveryId);
      }
      // Onto the job as it is now, with nothing awaited in between: it may have changed while the message was out.
      workingJob = withDelivery(this.currentJob(jobId) ?? workingJob, outcome);
      await this.saveJob(workingJob);
    }
    workingJob = this.currentJob(jobId) ?? workingJob;
    const status = settledStatus(workingJob.deliveries);
    workingJob = {
      ...workingJob,
      status,
      ...(status === "completed" || status === "failed" ? { completed_at: timestamp() } : {})
    };
    await this.saveJob(workingJob);
    return structuredClone(workingJob);
  }

  /** Hands one delivery to the adapter and says how it ended. */
  private async attempt(
    job: MessageJob,
    delivery: MessageDelivery,
    connector: StoredMessagingConnector,
    adapter: MessagingConnectorAdapter
  ): Promise<MessageDelivery> {
    const latest = (): MessageJob => this.currentJob(job.job_id) ?? job;
    // Reads the guest and the job each time it is called: either may have changed since the run began.
    const recheck = (): Member => currentRecipient({
      engine: this.engine, job: latest(), delivery, isForgotten: this.isForgotten,
      addressFor: adapter.addressFor?.bind(adapter)
    });
    const attempts = delivery.attempts + 1;
    try {
      const member = recheck();
      await adapter.deliver({
        connector,
        configuration: connector.configuration,
        ...(connector.secret ? { secret: connector.secret } : {}),
        delivery: {
          message_id: delivery.delivery_id,
          member: structuredClone(member),
          template_id: job.template_id,
          content: structuredClone(job.content),
          purpose: job.purpose,
          occurred_at: timestamp()
        },
        recipients: latest().deliveries.filter(({ status }) => status !== "skipped").length,
        queued_at: job.created_at,
        recheck
      });
      const { next_attempt_at: _nextAttemptAt, error: _error, ...delivered } = delivery;
      return { ...delivered, attempts, status: "delivered", delivered_at: timestamp() };
    } catch (error) {
      if (error instanceof DeliveryStopped) {
        // A guest who looks erased: the delivery waits untouched. forgetMembers settles it
        // once the erase is saved, and it is sent if the erase fails.
        if (error.reason === MEMBER_ERASED) return delivery;
        return { ...delivery, status: "skipped", error: error.reason };
      }
      return {
        ...delivery,
        attempts,
        status: "failed",
        error: error instanceof Error ? error.message.slice(0, 500) : "delivery_failed",
        next_attempt_at: new Date(
          Date.now() + Math.min(60_000, 1_000 * 2 ** (attempts - 1))
        ).toISOString()
      };
    }
  }

  public async runDueJobs(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const due = this.state.jobs.filter((job) =>
        ["queued", "partial"].includes(job.status) &&
        job.deliveries.some((delivery) =>
          ["pending", "failed"].includes(delivery.status) &&
          delivery.attempts < 5 &&
          (!delivery.next_attempt_at || Date.parse(delivery.next_attempt_at) <= Date.now()) &&
          !this.engine.isErased(delivery.member_id)
        )
      );
      let ran = 0;
      for (const job of due) {
        // Its messages wait until the connector is switched on again.
        if (!this.state.connectors.some(({ connector_id, active }) => connector_id === job.connector_id && active)) continue;
        await this.runJob(job.job_id);
        ran += 1;
      }
      return ran;
    } finally {
      this.running = false;
    }
  }

  /**
   * Removes what message jobs keep about erased members (see withoutErasedGuests).
   * Call it once the erase is saved. It resolves when the removal is saved too;
   * after a failed save, call it again.
   */
  public async forgetMembers(memberIds: ReadonlySet<string>): Promise<void> {
    this.forgotten = new Set([...this.forgotten, ...memberIds]);
    const jobs = this.state.jobs.map((job) => withoutErasedGuests(job, this.isForgotten, this.isSending));
    if (jobs.some((job, index) => job !== this.state.jobs[index])) this.state = { ...this.state, jobs };
    await this.save();
  }

  /**
   * True while details may still be stored, or a message to the member is still
   * going out. The store may hold the state last saved, one being saved, or,
   * after a save that reported failure, one this service cannot know.
   */
  public holdsDetails(memberId: string): boolean {
    const erased = (candidate: string): boolean => candidate === memberId || this.isForgotten(candidate);
    return this.unconfirmed || [this.state, this.saving, this.saved].some((state) =>
      state?.jobs.some((job) =>
        withoutErasedGuests(job, erased, this.isSending) !== job ||
        job.deliveries.some((delivery) => delivery.member_id === memberId && this.isSending(delivery.delivery_id))
      )
    );
  }

  public async close(): Promise<void> {
    if (this.scheduler) clearInterval(this.scheduler);
    await this.store.close();
  }

  private currentJob(jobId: string): MessageJob | undefined {
    return this.state.jobs.find(({ job_id }) => job_id === jobId);
  }

  private async saveJob(job: MessageJob): Promise<void> {
    // What a connector said about a guest erased meanwhile must not be stored.
    const next = withoutErasedGuests(structuredClone(job), this.isForgotten, this.isSending);
    this.state = {
      ...this.state,
      jobs: this.state.jobs.map((candidate) => candidate.job_id === job.job_id ? next : candidate)
    };
    await this.save();
  }

  private save(): Promise<void> {
    // One write at a time, always of the newest state, so nothing is reported saved before it is.
    const write = this.writes.then(async () => {
      const state = this.state;
      if (state === this.saved && !this.unconfirmed) return;
      this.saving = state;
      try {
        this.revision = await this.store.save(state, this.revision);
        this.saved = state;
        this.unconfirmed = false;
      } catch (error) {
        this.unconfirmed = true;
        throw error;
      } finally {
        this.saving = undefined;
      }
    });
    this.writes = write.catch(() => undefined);
    return write;
  }
}

export function engagementAnalytics(
  engine: LoyaltyEngine,
  campaigns: CampaignService
): EngagementAnalytics {
  const snapshot = engine.inspectAdmin();
  const campaignSnapshot = campaigns.snapshot();
  const balances = new Map<string, { outstanding: number; reserved: number }>();
  for (const member of snapshot.members) {
    for (const balance of member.balances ?? [member.balance]) {
      const aggregate = balances.get(balance.unit) ?? { outstanding: 0, reserved: 0 };
      aggregate.outstanding += balance.amount;
      aggregate.reserved += balance.reserved;
      balances.set(balance.unit, aggregate);
    }
  }
  const days = new Map<string, EngagementAnalytics["ledger_by_day"][number]>();
  for (const entry of snapshot.ledger) {
    const date = entry.occurred_at.slice(0, 10);
    const key = `${date}:${entry.unit}`;
    const aggregate = days.get(key) ?? {
      date,
      unit: entry.unit,
      earned: 0,
      redeemed: 0,
      expired: 0
    };
    if (["accrual", "manual", "adjustment"].includes(entry.operation) && entry.amount > 0) {
      aggregate.earned += entry.amount;
    }
    if (entry.operation === "redemption") aggregate.redeemed += Math.abs(entry.amount);
    if (entry.operation === "expiration") aggregate.expired += Math.abs(entry.amount);
    days.set(key, aggregate);
  }
  const reservationsByReward = snapshot.reservations.reduce(
    (groups, reservation) => new Map(groups).set(reservation.reward_id, [
      ...(groups.get(reservation.reward_id) ?? []),
      reservation
    ]),
    new Map<string, RedemptionReservation[]>()
  );
  const rewards = new Map<string, EngagementAnalytics["rewards"][number]>(
    [...reservationsByReward.entries()].map(([rewardId, group]) => [
      rewardId,
      { reward_id: rewardId, ...countReservationStatuses(group) }
    ])
  );
  return {
    generated_at: timestamp(),
    members: {
      total: snapshot.members.length,
      active: snapshot.members.filter(({ member }) => member.status === "active").length,
      marketing_consented: snapshot.members.filter(({ member }) => agreedToMarketing(member)).length
    },
    balances: [...balances.entries()].map(([unit, values]) => ({ unit, ...values })),
    ledger_by_day: [...days.values()].sort((left, right) =>
      right.date.localeCompare(left.date) || left.unit.localeCompare(right.unit)
    ),
    rewards: [...rewards.values()].sort((left, right) =>
      left.reward_id.localeCompare(right.reward_id)
    ),
    campaigns: {
      configured: campaignSnapshot.campaigns.length,
      runs: campaignSnapshot.runs.length,
      members_targeted: campaignSnapshot.runs.reduce(
        (sum, run) => sum + run.outcomes.length,
        0
      ),
      rewards_issued: campaignSnapshot.runs.reduce((sum, run) => sum + run.issued, 0)
    }
  };
}

function csvCell(value: unknown): string {
  let text = String(value ?? "");
  if (/^[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll("\"", "\"\"")}"`;
}

export function memberExport(
  engine: LoyaltyEngine,
  options: { marketingOnly?: boolean; format: "json" | "csv" }
): string | unknown[] {
  const rows = engine.inspectAdmin().members
    .filter(({ member }) => !options.marketingOnly || agreedToMarketing(member))
    .map(({ member, balances }) => ({
      member_id: member.member_id,
      status: member.status,
      joined_at: member.joined_at,
      tier_id: member.tier_id ?? "",
      email: typeof member.attributes?.["email"] === "string" ? member.attributes["email"] : "",
      phone: typeof member.attributes?.["phone"] === "string" ? member.attributes["phone"] : "",
      marketing_consent: member.attributes?.["marketing_consent"] === true,
      balances: Object.fromEntries(balances.map(({ unit, available }) => [unit, available]))
    }));
  if (options.format === "json") return rows;
  const columns = [
    "member_id",
    "status",
    "joined_at",
    "tier_id",
    "email",
    "phone",
    "marketing_consent",
    "balances"
  ] as const;
  return [
    columns.join(","),
    ...rows.map((row) => columns.map((column) =>
      csvCell(column === "balances" ? JSON.stringify(row[column]) : row[column])
    ).join(","))
  ].join("\n");
}
