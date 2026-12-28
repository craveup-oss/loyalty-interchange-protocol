import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual
} from "node:crypto";
import { EngineError } from "@loyalty-interchange/reference";
import type { AsyncStateStore, VersionedState } from "@loyalty-interchange/storage";
import { assertLocationId } from "./location-ids.js";

export type TenantRole = "owner" | "admin" | "operator" | "developer" | "viewer" | "integration";
export type TenantPermission =
  | "admin:read"
  | "admin:write"
  | "program:publish"
  | "access:manage"
  | "platform:read"
  | "platform:write"
  | "protocol:read"
  | "protocol:write";

const rolePermissions: Record<TenantRole, TenantPermission[]> = {
  owner: [
    "admin:read", "admin:write", "program:publish", "access:manage",
    "platform:read", "platform:write",
    "protocol:read", "protocol:write"
  ],
  admin: [
    "admin:read", "admin:write", "program:publish", "access:manage",
    "platform:read", "platform:write",
    "protocol:read", "protocol:write"
  ],
  operator: [
    "admin:read", "admin:write", "platform:read", "platform:write",
    "protocol:read", "protocol:write"
  ],
  developer: [
    "admin:read", "platform:read", "platform:write", "protocol:read", "protocol:write"
  ],
  viewer: ["admin:read", "platform:read"],
  integration: ["platform:read", "platform:write", "protocol:read", "protocol:write"]
};

export interface Tenant {
  tenant_id: string;
  name: string;
  created_at: string;
}

export interface TenantUser {
  user_id: string;
  tenant_id: string;
  email: string;
  name?: string;
  role: TenantRole;
  active: boolean;
  created_at: string;
  updated_at: string;
  /** Locations this user may see in scoped Admin views. Absent = all locations. */
  allowed_location_ids?: string[];
}

export interface TenantApiKey {
  key_id: string;
  tenant_id: string;
  name: string;
  prefix: string;
  role: TenantRole;
  active: boolean;
  created_at: string;
  expires_at?: string;
  last_used_at?: string;
  revoked_at?: string;
  /** Locations this key may see in scoped Admin views. Absent = all locations. */
  allowed_location_ids?: string[];
  secret_hash: string;
}

export interface TenantPrincipal {
  tenant_id: string;
  actor_id: string;
  actor_type: "root" | "api_key" | "user";
  role: TenantRole;
  permissions: TenantPermission[];
  /** Location scope resolved from the user or API key. Absent = all locations. */
  allowed_location_ids?: string[];
}

export interface TenantAuditEntry {
  audit_id: string;
  tenant_id: string;
  actor_id: string;
  actor_type: TenantPrincipal["actor_type"];
  action: string;
  resource_type: string;
  resource_id?: string;
  request_id?: string;
  metadata?: Record<string, unknown>;
  occurred_at: string;
}

export interface AccessControlState {
  version: 1;
  tenant: Tenant;
  users: TenantUser[];
  api_keys: TenantApiKey[];
  audit: TenantAuditEntry[];
}

export interface AccessControlSnapshot {
  tenant: Tenant;
  users: TenantUser[];
  api_keys: Array<Omit<TenantApiKey, "secret_hash">>;
  audit: TenantAuditEntry[];
  role_permissions: Record<TenantRole, TenantPermission[]>;
}

export interface AccessControlServiceOptions {
  store: AsyncStateStore<AccessControlState>;
  tenantId: string;
  tenantName: string;
  reset?: boolean;
}

/** Default validity overlap for a replaced key after rotation. */
export const DEFAULT_ROTATION_OVERLAP_SECONDS = 86_400;
/** Upper bound on the rotation overlap window (7 days). */
export const MAX_ROTATION_OVERLAP_SECONDS = 604_800;

/** How old the in-memory copy may be before a credential check reads the store again. */
const REFRESH_INTERVAL_MS = 2_000;
/** How long keys keep working on the last known state while the store cannot be read. */
const UNREADABLE_GRACE_MS = 30_000;
const STORE_TIMEOUT_MS = 5_000;
/** How long a list of users and keys waits for the newest state before it shows what is known. */
const LIST_WAIT_MS = 1_000;
/** A key's last-used time is saved at most this often. */
const LAST_USED_INTERVAL_MS = 60_000;
const SAVE_ATTEMPTS = 10;
const SAVE_RETRY_WAIT_MS = 25;

/** Whether a key is still valid cannot be told right now. It says nothing about the key itself. */
export class AccessUnavailableError extends Error {
  public readonly status = 503;
  public readonly code: string = "access_unavailable";

  public constructor(message = "Users and keys cannot be read right now. Try again shortly.") {
    super(message);
    this.name = "AccessUnavailableError";
  }
}

/** The store did not answer in time, so the change may or may not have been saved. */
export class AccessChangeUnconfirmedError extends AccessUnavailableError {
  public override readonly code = "access_change_unconfirmed";

  public constructor() {
    super("The database took too long, so this change may not have been saved. Check the list of users and keys, then try again.");
    this.name = "AccessChangeUnconfirmedError";
  }
}

/** Stops waiting after `ms`. The work itself is not cancelled. */
async function within<T>(ms: number, work: Promise<T>, late: () => Error): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(late()), ms); })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function hashSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

/** Mints a fresh API-key secret with its stored prefix and hash. */
function mintApiKeySecret(): { secret: string; prefix: string; secret_hash: string } {
  const secret = `lip_sk_${randomBytes(32).toString("base64url")}`;
  return { secret, prefix: secret.slice(0, 15), secret_hash: hashSecret(secret) };
}

function secretsEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, "hex");
  const rightBytes = Buffer.from(right, "hex");
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

function now(): string {
  return new Date().toISOString();
}

/**
 * Normalizes an optional allowed-location list: trims entries, removes
 * duplicates, validates each id against the protocol id constraints, and
 * rejects lists that resolve to nothing (an empty scope would silently lock
 * the principal out of every scoped view).
 */
function normalizeAllowedLocationIds(input: string[] | undefined): string[] | undefined {
  if (input === undefined) return undefined;
  const normalized = [...new Set(input.map((value) => value.trim()).filter((value) => value.length > 0))];
  if (normalized.length === 0) {
    throw new EngineError(
      "validation_failed",
      "allowed_location_ids must contain at least one non-empty location id",
      422
    );
  }
  for (const locationId of normalized) {
    assertLocationId(locationId, "allowed_location_ids entries");
  }
  return normalized;
}

function isUsable(key: TenantApiKey): boolean {
  return key.active && (!key.expires_at || Date.parse(key.expires_at) > Date.now());
}

function withAudit(state: AccessControlState, entries: TenantAuditEntry[]): AccessControlState {
  return { ...state, audit: [...entries, ...state.audit].slice(0, 1_000) };
}

export class AccessControlService {
  private readonly store: AsyncStateStore<AccessControlState>;
  private state: AccessControlState;
  private revision: number;
  private queue: Promise<unknown> = Promise.resolve();
  private refreshing: Promise<void> | undefined;
  // These ages use performance.now(), which does not change when the computer's clock is set.
  private loadStartedAt = performance.now();
  /** When the in-memory copy was last known to match the store. */
  private confirmedAt = performance.now();
  private saveUnconfirmed = false;
  private readonly lastUsedSavedAt = new Map<string, number>();

  private constructor(
    options: AccessControlServiceOptions,
    state: AccessControlState,
    revision: number
  ) {
    this.store = options.store;
    this.state = state;
    this.revision = revision;
  }

  public static async create(options: AccessControlServiceOptions): Promise<AccessControlService> {
    if (options.reset) await options.store.clear();
    const loaded = await options.store.load();
    const state = loaded?.state ?? {
      version: 1 as const,
      tenant: {
        tenant_id: options.tenantId,
        name: options.tenantName,
        created_at: now()
      },
      users: [],
      api_keys: [],
      audit: []
    };
    if (state.version !== 1 || state.tenant.tenant_id !== options.tenantId) {
      await options.store.close();
      throw new Error("Access-control state is incompatible with this tenant");
    }
    const service = new AccessControlService(options, state, loaded?.revision ?? 0);
    if (!loaded) await service.commit((current) => ({ state: { ...current }, result: undefined }));
    return service;
  }

  public rootPrincipal(): TenantPrincipal {
    return {
      tenant_id: this.state.tenant.tenant_id,
      actor_id: "root",
      actor_type: "root",
      role: "owner",
      permissions: [...rolePermissions.owner]
    };
  }

  public async authenticate(secret: string): Promise<TenantPrincipal | undefined> {
    await this.requireCurrentState();
    const candidateHash = hashSecret(secret);
    const key = this.state.api_keys.find((candidate) =>
      isUsable(candidate) && secretsEqual(candidate.secret_hash, candidateHash)
    );
    if (!key) return undefined;
    this.noteLastUsed(key.key_id);
    return this.keyPrincipal(key);
  }

  /** What a key may do right now, or undefined once it is revoked or expired. */
  public async principalForApiKey(keyId: string): Promise<TenantPrincipal | undefined> {
    await this.requireCurrentState();
    const key = this.state.api_keys.find((candidate) => candidate.key_id === keyId);
    return key && isUsable(key) ? this.keyPrincipal(key) : undefined;
  }

  private keyPrincipal(key: TenantApiKey): TenantPrincipal {
    return {
      tenant_id: key.tenant_id,
      actor_id: key.key_id,
      actor_type: "api_key",
      role: key.role,
      permissions: [...rolePermissions[key.role]],
      ...(key.allowed_location_ids
        ? { allowed_location_ids: [...key.allowed_location_ids] }
        : {})
    };
  }

  public hasPermission(
    principal: TenantPrincipal,
    permission: TenantPermission
  ): boolean {
    return principal.tenant_id === this.state.tenant.tenant_id &&
      principal.permissions.includes(permission);
  }

  /** The snapshot with what other servers saved, as far as the store answers in time. */
  public async latestSnapshot(): Promise<AccessControlSnapshot> {
    await within(LIST_WAIT_MS, this.refresh(), () => new AccessUnavailableError()).catch(() => undefined);
    return this.snapshot();
  }

  public snapshot(): AccessControlSnapshot {
    return structuredClone({
      tenant: this.state.tenant,
      users: this.state.users,
      api_keys: this.state.api_keys.map(({ secret_hash: _secretHash, ...key }) => key),
      audit: this.state.audit,
      role_permissions: rolePermissions
    });
  }

  public principalForUser(userId: string): TenantPrincipal | undefined {
    const user = this.state.users.find((candidate) => candidate.user_id === userId);
    return user?.active ? this.userPrincipal(user) : undefined;
  }

  private userPrincipal(user: TenantUser): TenantPrincipal {
    return {
      tenant_id: user.tenant_id,
      actor_id: user.user_id,
      actor_type: "user",
      role: user.role,
      permissions: [...rolePermissions[user.role]],
      ...(user.allowed_location_ids
        ? { allowed_location_ids: [...user.allowed_location_ids] }
        : {})
    };
  }

  /**
   * Location scope for Admin queries and reporting: undefined means the
   * principal may see every location; otherwise only the returned location
   * ids. Root principals and principals from another tenant are never scoped
   * down here — cross-tenant callers are rejected by permission checks.
   */
  public locationScopeFor(principal: TenantPrincipal): string[] | undefined {
    if (principal.actor_type === "root") return undefined;
    return principal.allowed_location_ids
      ? [...principal.allowed_location_ids]
      : undefined;
  }

  public async upsertUser(input: {
    user_id?: string;
    email: string;
    name?: string;
    role: TenantRole;
    active?: boolean;
    /** Omit to preserve the stored scope; null clears it explicitly. */
    allowed_location_ids?: string[] | null;
  }, principal: TenantPrincipal): Promise<TenantUser> {
    this.requirePermission(principal, "access:manage");
    const email = input.email.trim().toLowerCase();
    if (!email.includes("@")) {
      throw new EngineError("validation_failed", "A valid user email is required", 422);
    }
    this.assertRole(input.role);
    const userId = input.user_id ?? `user_${randomUUID()}`;
    return this.commit((state) => {
      const actor = this.currentAccessManager(state, principal);
      const timestamp = now();
      const existing = state.users.find((user) => user.user_id === userId);
      if (existing) this.assertWithinPrincipalScope(actor, existing.allowed_location_ids);
      const duplicate = state.users.find((user) =>
        user.user_id !== userId && user.email === email
      );
      if (duplicate) throw new EngineError("conflict", "User email already exists", 409);
      const allowedLocationIds = input.allowed_location_ids === undefined
        ? existing?.allowed_location_ids
        : input.allowed_location_ids === null
          ? undefined
          : normalizeAllowedLocationIds(input.allowed_location_ids);
      this.assertWithinPrincipalScope(actor, allowedLocationIds);
      const user: TenantUser = {
        user_id: userId,
        tenant_id: state.tenant.tenant_id,
        email,
        role: input.role,
        active: input.active ?? existing?.active ?? true,
        created_at: existing?.created_at ?? timestamp,
        updated_at: timestamp,
        ...(input.name?.trim() ? { name: input.name.trim() } : {}),
        ...(allowedLocationIds ? { allowed_location_ids: allowedLocationIds } : {})
      };
      const audit = this.makeAuditEntry(principal, "access.user.upserted", "user", userId, {
        role: user.role,
        active: user.active,
        ...(user.allowed_location_ids
          ? { allowed_location_ids: user.allowed_location_ids }
          : input.allowed_location_ids === null
            ? { allowed_location_ids: null }
            : {})
      });
      return {
        state: withAudit({
          ...state,
          users: existing
            ? state.users.map((candidate) => candidate.user_id === userId ? user : candidate)
            : [user, ...state.users]
        }, [audit]),
        result: structuredClone(user)
      };
    });
  }

  public async createApiKey(input: {
    name: string;
    role: TenantRole;
    expires_at?: string;
    allowed_location_ids?: string[];
  }, principal: TenantPrincipal): Promise<{
    api_key: Omit<TenantApiKey, "secret_hash">;
    secret: string;
  }> {
    this.requirePermission(principal, "access:manage");
    this.assertRole(input.role);
    if (!input.name.trim()) {
      throw new EngineError("validation_failed", "API key name is required", 422);
    }
    if (
      input.expires_at &&
      (!Number.isFinite(Date.parse(input.expires_at)) ||
        Date.parse(input.expires_at) <= Date.now())
    ) {
      throw new EngineError("validation_failed", "API key expiration must be in the future", 422);
    }
    const allowedLocationIds = normalizeAllowedLocationIds(input.allowed_location_ids);
    const { secret, prefix, secret_hash } = mintApiKeySecret();
    const timestamp = now();
    const key: TenantApiKey = {
      key_id: `key_${randomUUID()}`,
      tenant_id: this.state.tenant.tenant_id,
      name: input.name.trim(),
      prefix,
      role: input.role,
      active: true,
      created_at: timestamp,
      ...(input.expires_at
        ? { expires_at: new Date(input.expires_at).toISOString() }
        : {}),
      ...(allowedLocationIds ? { allowed_location_ids: allowedLocationIds } : {}),
      secret_hash
    };
    const audit = this.makeAuditEntry(principal, "access.api_key.created", "api_key", key.key_id, {
      role: key.role,
      prefix: key.prefix,
      ...(key.allowed_location_ids
        ? { allowed_location_ids: key.allowed_location_ids }
        : {})
    });
    await this.commit((state) => {
      this.assertWithinPrincipalScope(this.currentAccessManager(state, principal), allowedLocationIds);
      return {
        state: withAudit({ ...state, api_keys: [key, ...state.api_keys] }, [audit]),
        result: undefined
      };
    });
    const { secret_hash: _secretHash, ...publicKey } = key;
    return { api_key: structuredClone(publicKey), secret };
  }

  /**
   * Mints a replacement for an active API key (same name, role, and location
   * scope; fresh secret) and bounds the old key's remaining validity to an
   * overlap window so consumers can swap credentials without a flag-day
   * cutover. `overlap_seconds: 0` expires the old key immediately; an
   * existing sooner expiry is never widened. The replacement inherits the
   * rotated key's expiry unless an explicit earlier `expires_at` shortens
   * it — rotation can never extend a key's lifetime. Both keys are audited.
   */
  public async rotateApiKey(input: {
    key_id: string;
    /** Old-key validity after rotation, 0..604800 s. Defaults to 24 h. */
    overlap_seconds?: number;
    /** Optional replacement expiry; must not be later than the existing one. */
    expires_at?: string;
  }, principal: TenantPrincipal): Promise<{
    api_key: Omit<TenantApiKey, "secret_hash">;
    secret: string;
    replaced_api_key: Omit<TenantApiKey, "secret_hash">;
  }> {
    this.requirePermission(principal, "access:manage");
    const overlapSeconds = input.overlap_seconds ?? DEFAULT_ROTATION_OVERLAP_SECONDS;
    if (
      !Number.isInteger(overlapSeconds) ||
      overlapSeconds < 0 ||
      overlapSeconds > MAX_ROTATION_OVERLAP_SECONDS
    ) {
      throw new EngineError(
        "validation_failed",
        `overlap_seconds must be an integer between 0 and ${MAX_ROTATION_OVERLAP_SECONDS}`,
        422
      );
    }
    if (
      input.expires_at &&
      (!Number.isFinite(Date.parse(input.expires_at)) ||
        Date.parse(input.expires_at) <= Date.now())
    ) {
      throw new EngineError("validation_failed", "API key expiration must be in the future", 422);
    }
    return this.commit((state) => {
      const actor = this.currentAccessManager(state, principal);
      const existing = state.api_keys.find((candidate) => candidate.key_id === input.key_id);
      if (!existing) throw new EngineError("not_found", "API key was not found", 404);
      if (!isUsable(existing)) {
        throw new EngineError("conflict", "API key is not active", 409);
      }
      this.assertWithinPrincipalScope(actor, existing.allowed_location_ids);
      if (
        input.expires_at &&
        existing.expires_at &&
        Date.parse(input.expires_at) > Date.parse(existing.expires_at)
      ) {
        throw new EngineError(
          "validation_failed",
          "Rotation may shorten an API key's expiration but never extend it",
          422
        );
      }
      // Inherit the rotated key's expiry: rotating a time-boxed key must never
      // mint an immortal replacement.
      const replacementExpiresAt = input.expires_at
        ? new Date(input.expires_at).toISOString()
        : existing.expires_at;
      const { secret, prefix, secret_hash } = mintApiKeySecret();
      const timestamp = now();
      const replacement: TenantApiKey = {
        key_id: `key_${randomUUID()}`,
        tenant_id: this.state.tenant.tenant_id,
        name: existing.name,
        prefix,
        role: existing.role,
        active: true,
        created_at: timestamp,
        ...(replacementExpiresAt ? { expires_at: replacementExpiresAt } : {}),
        ...(existing.allowed_location_ids
          ? { allowed_location_ids: [...existing.allowed_location_ids] }
          : {}),
        secret_hash
      };
      const overlapExpiry = new Date(Date.now() + overlapSeconds * 1_000).toISOString();
      const replacedExpiresAt =
        existing.expires_at && Date.parse(existing.expires_at) < Date.parse(overlapExpiry)
          ? existing.expires_at
          : overlapExpiry;
      const replaced: TenantApiKey = { ...existing, expires_at: replacedExpiresAt };
      // Both rotation audit entries land in one state save: the pair is atomic
      // and a crash can never persist half the story.
      const audit = [
        this.makeAuditEntry(principal, "access.api_key.created", "api_key", replacement.key_id, {
          role: replacement.role,
          prefix: replacement.prefix,
          rotated_from: existing.key_id,
          ...(replacement.allowed_location_ids
            ? { allowed_location_ids: replacement.allowed_location_ids }
            : {})
        }),
        this.makeAuditEntry(principal, "access.api_key.rotated", "api_key", existing.key_id, {
          replacement_key_id: replacement.key_id,
          overlap_expires_at: replacedExpiresAt
        })
      ];
      const { secret_hash: _replacementHash, ...publicReplacement } = replacement;
      const { secret_hash: _replacedHash, ...publicReplaced } = replaced;
      return {
        state: withAudit({
          ...state,
          api_keys: [
            replacement,
            ...state.api_keys.map((candidate) =>
              candidate.key_id === existing.key_id ? replaced : candidate
            )
          ]
        }, audit),
        result: {
          api_key: structuredClone(publicReplacement),
          secret,
          replaced_api_key: structuredClone(publicReplaced)
        }
      };
    });
  }

  public async revokeApiKey(keyId: string, principal: TenantPrincipal): Promise<void> {
    this.requirePermission(principal, "access:manage");
    await this.commit((state) => {
      const actor = this.currentAccessManager(state, principal);
      const key = state.api_keys.find((candidate) => candidate.key_id === keyId);
      if (!key) throw new EngineError("not_found", "API key was not found", 404);
      this.assertWithinPrincipalScope(actor, key.allowed_location_ids);
      if (!key.active) return { state, result: undefined };
      const revoked: TenantApiKey = { ...key, active: false, revoked_at: now() };
      return {
        state: withAudit({
          ...state,
          api_keys: state.api_keys.map((candidate) =>
            candidate.key_id === keyId ? revoked : candidate
          )
        }, [this.makeAuditEntry(principal, "access.api_key.revoked", "api_key", keyId)]),
        result: undefined
      };
    });
  }

  public async recordAudit(
    principal: TenantPrincipal,
    action: string,
    resourceType: string,
    resourceId?: string,
    metadata?: Record<string, unknown>,
    requestId?: string
  ): Promise<void> {
    const entry = this.makeAuditEntry(principal, action, resourceType, resourceId, metadata, requestId);
    await this.commit((state) => ({ state: withAudit(state, [entry]), result: undefined }));
  }

  private makeAuditEntry(
    principal: TenantPrincipal,
    action: string,
    resourceType: string,
    resourceId?: string,
    metadata?: Record<string, unknown>,
    requestId?: string
  ): TenantAuditEntry {
    return {
      audit_id: `tenant-audit_${randomUUID()}`,
      tenant_id: this.state.tenant.tenant_id,
      actor_id: principal.actor_id,
      actor_type: principal.actor_type,
      action,
      resource_type: resourceType,
      occurred_at: now(),
      ...(resourceId ? { resource_id: resourceId } : {}),
      ...(metadata ? { metadata: structuredClone(metadata) } : {}),
      ...(requestId ? { request_id: requestId } : {})
    };
  }

  public async close(): Promise<void> {
    await this.queue;
    await this.store.close();
  }

  /**
   * A location-scoped principal may only grant or change access that stays
   * inside its own scope: the scope of any user or API key it creates, edits,
   * rotates or revokes must be a non-empty subset of its own. Unscoped
   * principals are unrestricted.
   */
  private assertWithinPrincipalScope(
    principal: TenantPrincipal,
    allowedLocationIds: string[] | undefined
  ): void {
    const creatorScope = this.locationScopeFor(principal);
    if (!creatorScope) return;
    if (!allowedLocationIds || allowedLocationIds.length === 0) {
      throw new EngineError(
        "forbidden",
        "A location-scoped principal can only manage users and keys limited to its own locations",
        403
      );
    }
    const escaped = allowedLocationIds.filter((locationId) =>
      !creatorScope.includes(locationId)
    );
    if (escaped.length > 0) {
      throw new EngineError(
        "forbidden",
        `Locations outside the caller's scope: ${escaped.join(", ")}`,
        403
      );
    }
  }

  private requirePermission(
    principal: TenantPrincipal,
    permission: TenantPermission
  ): void {
    if (!this.hasPermission(principal, permission)) {
      throw new EngineError("forbidden", `Permission ${permission} is required`, 403);
    }
  }

  /**
   * The principal as `state` knows it, refused unless it may still manage access.
   * Called inside every change, because a change can be made again on newer state.
   */
  private currentAccessManager(
    state: AccessControlState,
    principal: TenantPrincipal
  ): TenantPrincipal {
    if (principal.actor_type === "root") return principal;
    const key = principal.actor_type === "api_key"
      ? state.api_keys.find((candidate) => candidate.key_id === principal.actor_id)
      : undefined;
    const user = principal.actor_type === "user"
      ? state.users.find((candidate) => candidate.user_id === principal.actor_id)
      : undefined;
    const actor = key && isUsable(key)
      ? this.keyPrincipal(key)
      : user?.active ? this.userPrincipal(user) : undefined;
    if (!actor) {
      throw new EngineError("forbidden", "The key or user making this change is no longer active", 403);
    }
    this.requirePermission(actor, "access:manage");
    return actor;
  }

  private assertRole(role: string): asserts role is TenantRole {
    if (!(role in rolePermissions)) {
      throw new EngineError("validation_failed", `Unknown tenant role: ${role}`, 422);
    }
  }

  private isCurrent(): boolean {
    return performance.now() - this.confirmedAt <= UNREADABLE_GRACE_MS;
  }

  private async requireCurrentState(): Promise<void> {
    await this.refresh();
    if (!this.isCurrent()) throw new AccessUnavailableError();
  }

  /**
   * Picks up what another server saved. A failure leaves the last known state
   * in place. Once that is too old to rely on, every call tries again.
   */
  private async refresh(): Promise<void> {
    const due = performance.now() - this.loadStartedAt >= REFRESH_INTERVAL_MS || !this.isCurrent();
    if (!this.refreshing && due) {
      const startedAt = performance.now();
      this.loadStartedAt = startedAt;
      const revision = this.revision;
      this.refreshing = this.load().then((loaded) => {
        // A save that finished in the meantime is newer than what was read.
        if (this.revision === revision) this.adopt(loaded, startedAt);
      }).catch(() => undefined).finally(() => { this.refreshing = undefined; });
    }
    await this.refreshing;
  }

  private load(): Promise<VersionedState<AccessControlState> | null> {
    return within(STORE_TIMEOUT_MS, this.store.load(), () => new AccessUnavailableError());
  }

  /** Missing or unreadable state ends the grace period at once: waiting will not repair it. */
  private adopt(loaded: VersionedState<AccessControlState> | null, asOf: number): void {
    if (loaded?.state.version !== 1) {
      this.confirmedAt = -Infinity;
      throw new AccessUnavailableError();
    }
    this.state = loaded.state;
    this.revision = loaded.revision;
    this.confirmedAt = asOf;
  }

  /** Best effort: a request is never refused or held up because this could not be saved. */
  private noteLastUsed(keyId: string): void {
    const usedAt = performance.now();
    const lastUsedAt = now();
    if (usedAt - (this.lastUsedSavedAt.get(keyId) ?? -Infinity) < LAST_USED_INTERVAL_MS) return;
    this.lastUsedSavedAt.set(keyId, usedAt);
    void this.commit((state) => ({
      state: {
        ...state,
        api_keys: state.api_keys.map((candidate) => candidate.key_id === keyId
          ? { ...candidate, last_used_at: lastUsedAt }
          : candidate)
      },
      result: undefined
    })).catch(() => undefined);
  }

  /**
   * Applies one change at a time and keeps it only once the store accepted it.
   * When another server saved first, the change is made again on its state.
   * After a save with an unknown outcome, the next change starts from the store.
   */
  private commit<T>(
    change: (state: AccessControlState) => { state: AccessControlState; result: T }
  ): Promise<T> {
    const deadline = performance.now() + STORE_TIMEOUT_MS;
    const remaining = () => Math.max(0, deadline - performance.now());
    let expired = false;
    const run = this.queue.then(async () => {
      if (expired || remaining() <= 0) throw new AccessChangeUnconfirmedError();
      if (this.saveUnconfirmed) {
        const reloadedAt = performance.now();
        this.adopt(await within(remaining(), this.load(), () => new AccessChangeUnconfirmedError()), reloadedAt);
        this.saveUnconfirmed = false;
      }
      await within(remaining(), this.refresh(), () => new AccessChangeUnconfirmedError());
      for (let attempt = 1; ; attempt += 1) {
        if (expired || remaining() <= 0) throw new AccessChangeUnconfirmedError();
        const next = change(this.state);
        if (next.state === this.state) return next.result;
        const startedAt = performance.now();
        try {
          const revision = await within(
            remaining(),
            this.store.save(next.state, this.revision),
            () => new AccessChangeUnconfirmedError()
          );
          // A refresh may already have read this save, or a newer one.
          if (revision > this.revision) this.adopt({ state: next.state, revision }, startedAt);
          return next.result;
        } catch (error) {
          if (error instanceof AccessChangeUnconfirmedError) {
            this.saveUnconfirmed = true;
            this.loadStartedAt = -Infinity;
          }
          if (!(error instanceof Error) || error.name !== "StateRevisionConflictError") throw error;
          const reloadedAt = performance.now();
          this.adopt(await within(remaining(), this.load(), () => new AccessChangeUnconfirmedError()), reloadedAt);
          if (attempt === SAVE_ATTEMPTS) {
            throw new EngineError("conflict", "Users and keys were changed somewhere else. Try again.", 409);
          }
          const wait = Math.min(remaining(), Math.random() * SAVE_RETRY_WAIT_MS);
          if (wait <= 0) throw new AccessChangeUnconfirmedError();
          await new Promise((resolve) => setTimeout(resolve, wait));
        }
      }
    });
    const bounded = within(STORE_TIMEOUT_MS, run, () => {
      expired = true;
      return new AccessChangeUnconfirmedError();
    });
    this.queue = run.catch(() => undefined);
    return bounded;
  }
}
