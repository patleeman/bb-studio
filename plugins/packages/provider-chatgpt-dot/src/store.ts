import { createHash, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export const DEFAULT_BRIDGE_PORT = 8765;
export const DEFAULT_CLIENT_ID = "bb-chatgpt-dot";
export const DEFAULT_OWNER_USER_ID = "owner";
export const DEFAULT_SUBSCRIPTION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7d
export const MAX_SUBSCRIPTION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30d
export const DEFAULT_REPLY_TIMEOUT_MS = 10 * 60 * 1000; // 10m
export const OAUTH_SCOPES = [
  "events:read",
  "messages:reply",
  "events:write",
] as const;
export type OAuthScope = (typeof OAUTH_SCOPES)[number];

export class BridgeError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly rpcCode: number;

  constructor(
    code: string,
    message: string,
    httpStatus = 400,
    rpcCode = -32602,
  ) {
    super(message);
    this.name = "BridgeError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.rpcCode = rpcCode;
  }
}

export interface BridgeConfig {
  port: number;
  publicBaseUrl: string;
  ownerKey: string;
  apiKey: string;
  redirectUri?: string;
  ownerUserId: string;
  clientId: string;
  /** When true, loopback /mcp requests (e.g. from openai/tunnel-client) are trusted without an OAuth Bearer token. */
  tunnelNoAuth?: boolean;
}

export interface PendingConsentRecord {
  id: string;
  csrfToken: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
  scopes: string[];
  state?: string;
  resource?: string;
  expiresAt: number;
}

export interface AuthCodeRecord {
  codeDigest: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
  scopes: string[];
  resource?: string;
  expiresAt: number;
}

export interface TokenRecord {
  digest: string;
  clientId: string;
  scopes: string[];
  resource?: string;
  expiresAt: number;
  createdAt: number;
}

export interface SubscriptionRecord {
  id: string;
  owner: string;
  channel: string;
  url: string;
  secret: string;
  oldSecret?: string;
  oldSecretUntil?: number;
  expiresAt: number;
  verifiedAt: number;
}

export interface ProgressEntry {
  idempotency_key: string;
  text: string;
  received_at: string;
}

export type RequestStatus =
  | "queued"
  | "accepted"
  | "replied"
  | "cancelled"
  | "failed";

export interface RequestRecord {
  request_id: string;
  event_id: string;
  subscription_id: string;
  channel: string;
  text: string;
  metadata: Record<string, unknown>;
  status: RequestStatus;
  created_at: number;
  expires_at: number;
  delivery_status_code?: number;
  delivery_error?: string;
  reply?: string;
  replied_at?: string;
  superseded_by?: string;
  cancelled_at?: string;
  progress: ProgressEntry[];
}

export interface PushRecord {
  id: string;
  idempotency_key: string;
  fingerprint: string;
  channel: string;
  text: string;
  metadata: Record<string, unknown>;
  received_at: string;
}

interface PersistedState {
  authCodes: AuthCodeRecord[];
  accessTokens: TokenRecord[];
  refreshTokens: TokenRecord[];
  subscriptions: SubscriptionRecord[];
  requests: RequestRecord[];
  pushes: PushRecord[];
}

export type RequestStreamEvent =
  | { kind: "accepted"; request_id: string }
  | {
      kind: "progress";
      request_id: string;
      text: string;
      idempotency_key: string;
      received_at: string;
    }
  | {
      kind: "reply";
      request_id: string;
      text: string;
      replied_at: string;
    }
  | {
      kind: "cancelled";
      request_id: string;
      superseded_by?: string;
      cancelled_at: string;
    }
  | {
      kind: "failed";
      request_id: string;
      error: string;
    };

export function iso8601(ms: number = Date.now()): string {
  return new Date(ms).toISOString();
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function generateSecretToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

function writeJsonAtomic(filePath: string, data: unknown, mode = 0o600): void {
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: "utf8",
    mode,
  });
  try {
    chmodSync(tmpPath, mode);
  } catch {
    // Best-effort on platforms without POSIX chmod
  }
  renameSync(tmpPath, filePath);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`)
    .join(",")}}`;
}

export interface DotBridgeStoreOptions {
  dataDir: string;
  overrides?: Partial<BridgeConfig>;
  env?: NodeJS.ProcessEnv;
}

export class DotBridgeStore {
  readonly dataDir: string;
  readonly configPath: string;
  readonly statePath: string;
  readonly events = new EventEmitter();
  private config: BridgeConfig;
  private state: PersistedState;
  private readonly pendingConsents = new Map<string, PendingConsentRecord>();

  constructor(options: DotBridgeStoreOptions) {
    this.dataDir = options.dataDir;
    this.configPath = join(this.dataDir, "config.json");
    this.statePath = join(this.dataDir, "state.json");
    this.events.setMaxListeners(100);

    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(this.dataDir, 0o700);
    } catch {
      // Best-effort
    }

    this.config = this.loadOrInitConfig(
      options.env ?? process.env,
      options.overrides,
    );
    this.state = this.loadState();
  }

  private loadOrInitConfig(
    env: NodeJS.ProcessEnv,
    overrides?: Partial<BridgeConfig>,
  ): BridgeConfig {
    let persisted: Partial<BridgeConfig> = {};
    let shouldWrite = false;
    if (existsSync(this.configPath)) {
      try {
        const raw = readFileSync(this.configPath, "utf8");
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          persisted = parsed as Partial<BridgeConfig>;
        }
      } catch {
        shouldWrite = true;
      }
    } else {
      shouldWrite = true;
    }

    const envPortRaw = env.BB_DOT_BRIDGE_PORT;
    const envPort =
      envPortRaw !== undefined && envPortRaw.trim() !== ""
        ? Number.parseInt(envPortRaw, 10)
        : undefined;
    const port =
      overrides?.port ??
      (Number.isInteger(envPort) && (envPort as number) >= 0
        ? (envPort as number)
        : undefined) ??
      (typeof persisted.port === "number" && Number.isInteger(persisted.port)
        ? persisted.port
        : DEFAULT_BRIDGE_PORT);

    const ownerKey =
      overrides?.ownerKey ??
      (env.BB_DOT_BRIDGE_OWNER_KEY?.trim() || undefined) ??
      (typeof persisted.ownerKey === "string" && persisted.ownerKey.length >= 32
        ? persisted.ownerKey
        : generateSecretToken(32));
    if (persisted.ownerKey !== ownerKey) {
      shouldWrite = true;
    }

    const apiKey =
      overrides?.apiKey ??
      (env.BB_DOT_BRIDGE_API_KEY?.trim() || undefined) ??
      (typeof persisted.apiKey === "string" && persisted.apiKey.length >= 16
        ? persisted.apiKey
        : generateSecretToken(32));
    if (persisted.apiKey !== apiKey) {
      shouldWrite = true;
    }

    const rawPublicUrl =
      overrides?.publicBaseUrl ??
      (env.BB_DOT_BRIDGE_PUBLIC_URL?.trim() || undefined) ??
      (typeof persisted.publicBaseUrl === "string" &&
      persisted.publicBaseUrl.trim() !== ""
        ? persisted.publicBaseUrl.trim()
        : `http://127.0.0.1:${port}`);
    const publicBaseUrl = rawPublicUrl.replace(/\/+$/u, "");

    const redirectUri =
      overrides?.redirectUri ??
      (env.BB_DOT_BRIDGE_REDIRECT_URI?.trim() || undefined) ??
      (typeof persisted.redirectUri === "string" &&
      persisted.redirectUri.trim() !== ""
        ? persisted.redirectUri.trim()
        : undefined);

    const ownerUserId =
      overrides?.ownerUserId ??
      (typeof persisted.ownerUserId === "string" &&
      persisted.ownerUserId.trim() !== ""
        ? persisted.ownerUserId.trim()
        : DEFAULT_OWNER_USER_ID);

    const clientId =
      overrides?.clientId ??
      (typeof persisted.clientId === "string" && persisted.clientId.trim() !== ""
        ? persisted.clientId.trim()
        : DEFAULT_CLIENT_ID);

    const tunnelNoAuth =
      overrides?.tunnelNoAuth ??
      (typeof persisted.tunnelNoAuth === "boolean"
        ? persisted.tunnelNoAuth
        : undefined);

    const config: BridgeConfig = {
      port,
      publicBaseUrl,
      ownerKey,
      apiKey,
      ...(redirectUri !== undefined ? { redirectUri } : {}),
      ownerUserId,
      clientId,
      ...(tunnelNoAuth ? { tunnelNoAuth: true } : {}),
    };

    if (shouldWrite) {
      writeJsonAtomic(this.configPath, config, 0o600);
    }
    return config;
  }

  private loadState(): PersistedState {
    if (!existsSync(this.statePath)) {
      return {
        authCodes: [],
        accessTokens: [],
        refreshTokens: [],
        subscriptions: [],
        requests: [],
        pushes: [],
      };
    }
    try {
      const raw = readFileSync(this.statePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedState>;
      return {
        authCodes: Array.isArray(parsed.authCodes) ? parsed.authCodes : [],
        accessTokens: Array.isArray(parsed.accessTokens)
          ? parsed.accessTokens
          : [],
        refreshTokens: Array.isArray(parsed.refreshTokens)
          ? parsed.refreshTokens
          : [],
        subscriptions: Array.isArray(parsed.subscriptions)
          ? parsed.subscriptions
          : [],
        requests: Array.isArray(parsed.requests) ? parsed.requests : [],
        pushes: Array.isArray(parsed.pushes) ? parsed.pushes : [],
      };
    } catch {
      return {
        authCodes: [],
        accessTokens: [],
        refreshTokens: [],
        subscriptions: [],
        requests: [],
        pushes: [],
      };
    }
  }

  private persistState(): void {
    const now = Date.now();
    this.state.authCodes = this.state.authCodes.filter(
      (c) => c.expiresAt > now,
    );
    this.state.accessTokens = this.state.accessTokens.filter(
      (t) => t.expiresAt > now,
    );
    this.state.refreshTokens = this.state.refreshTokens.filter(
      (t) => t.expiresAt > now,
    );
    // Keep bounded history of recent requests & pushes
    if (this.state.requests.length > 500) {
      this.state.requests = this.state.requests.slice(-500);
    }
    if (this.state.pushes.length > 500) {
      this.state.pushes = this.state.pushes.slice(-500);
    }
    writeJsonAtomic(this.statePath, this.state, 0o600);
  }

  getConfig(): BridgeConfig {
    return { ...this.config };
  }

  updateConfig(patch: Partial<BridgeConfig>): BridgeConfig {
    this.config = {
      ...this.config,
      ...patch,
      publicBaseUrl: (
        patch.publicBaseUrl ?? this.config.publicBaseUrl
      ).replace(/\/+$/u, ""),
    };
    writeJsonAtomic(this.configPath, this.config, 0o600);
    return this.getConfig();
  }

  // --- OAuth pending consent (ephemeral in-memory) ---

  savePendingConsent(record: PendingConsentRecord): void {
    const now = Date.now();
    for (const [id, entry] of this.pendingConsents.entries()) {
      if (entry.expiresAt <= now) {
        this.pendingConsents.delete(id);
      }
    }
    if (this.pendingConsents.size >= 256) {
      const oldestKey = this.pendingConsents.keys().next().value;
      if (oldestKey !== undefined) {
        this.pendingConsents.delete(oldestKey);
      }
    }
    this.pendingConsents.set(record.id, record);
  }

  consumePendingConsent(id: string): PendingConsentRecord | null {
    const record = this.pendingConsents.get(id);
    if (!record) return null;
    this.pendingConsents.delete(id);
    if (record.expiresAt <= Date.now()) {
      return null;
    }
    return record;
  }

  // --- OAuth codes & tokens (persisted as SHA-256 digests) ---

  saveAuthCode(rawCode: string, record: Omit<AuthCodeRecord, "codeDigest">): void {
    this.state.authCodes.push({
      ...record,
      codeDigest: sha256Hex(rawCode),
    });
    this.persistState();
  }

  consumeAuthCode(rawCode: string): AuthCodeRecord | null {
    const digest = sha256Hex(rawCode);
    const idx = this.state.authCodes.findIndex((c) => c.codeDigest === digest);
    if (idx === -1) return null;
    const [record] = this.state.authCodes.splice(idx, 1);
    this.persistState();
    if (!record || record.expiresAt <= Date.now()) {
      return null;
    }
    return record;
  }

  saveTokenPair(args: {
    accessToken: string;
    refreshToken: string;
    clientId: string;
    scopes: string[];
    resource?: string;
    accessTtlSeconds: number;
    refreshTtlSeconds: number;
  }): void {
    const now = Date.now();
    this.state.accessTokens.push({
      digest: sha256Hex(args.accessToken),
      clientId: args.clientId,
      scopes: [...args.scopes],
      ...(args.resource !== undefined ? { resource: args.resource } : {}),
      expiresAt: now + args.accessTtlSeconds * 1000,
      createdAt: now,
    });
    this.state.refreshTokens.push({
      digest: sha256Hex(args.refreshToken),
      clientId: args.clientId,
      scopes: [...args.scopes],
      ...(args.resource !== undefined ? { resource: args.resource } : {}),
      expiresAt: now + args.refreshTtlSeconds * 1000,
      createdAt: now,
    });
    this.persistState();
  }

  findAccessToken(rawToken: string): TokenRecord | null {
    const digest = sha256Hex(rawToken);
    const now = Date.now();
    const token = this.state.accessTokens.find(
      (t) => t.digest === digest && t.expiresAt > now,
    );
    return token ? { ...token, scopes: [...token.scopes] } : null;
  }

  consumeRefreshToken(rawToken: string): TokenRecord | null {
    const digest = sha256Hex(rawToken);
    const idx = this.state.refreshTokens.findIndex((t) => t.digest === digest);
    if (idx === -1) return null;
    const [record] = this.state.refreshTokens.splice(idx, 1);
    this.persistState();
    if (!record || record.expiresAt <= Date.now()) {
      return null;
    }
    return { ...record, scopes: [...record.scopes] };
  }

  revokeToken(rawToken: string): boolean {
    const digest = sha256Hex(rawToken);
    const beforeAccess = this.state.accessTokens.length;
    const beforeRefresh = this.state.refreshTokens.length;
    this.state.accessTokens = this.state.accessTokens.filter(
      (t) => t.digest !== digest,
    );
    this.state.refreshTokens = this.state.refreshTokens.filter(
      (t) => t.digest !== digest,
    );
    const changed =
      this.state.accessTokens.length !== beforeAccess ||
      this.state.refreshTokens.length !== beforeRefresh;
    if (changed) {
      this.persistState();
    }
    return changed;
  }

  // --- Subscriptions ---

  getSubscription(id: string): SubscriptionRecord | null {
    const sub = this.state.subscriptions.find((s) => s.id === id);
    return sub ? { ...sub } : null;
  }

  saveSubscription(record: SubscriptionRecord): void {
    const idx = this.state.subscriptions.findIndex((s) => s.id === record.id);
    if (idx === -1) {
      this.state.subscriptions.push({ ...record });
    } else {
      this.state.subscriptions[idx] = { ...record };
    }
    this.persistState();
  }

  deleteSubscription(id: string, owner: string): boolean {
    const before = this.state.subscriptions.length;
    this.state.subscriptions = this.state.subscriptions.filter(
      (s) => !(s.id === id && s.owner === owner),
    );
    const changed = this.state.subscriptions.length !== before;
    if (changed) {
      this.persistState();
    }
    return changed;
  }

  listActiveSubscriptions(channel?: string): SubscriptionRecord[] {
    const now = Date.now();
    return this.state.subscriptions
      .filter(
        (s) =>
          s.expiresAt > now &&
          (channel === undefined || s.channel === channel),
      )
      .map((s) => ({ ...s }));
  }

  listSubscriptions(channel?: string): SubscriptionRecord[] {
    return this.state.subscriptions
      .filter((s) => channel === undefined || s.channel === channel)
      .map((s) => ({ ...s }));
  }

  // --- Requests ---

  createRequest(args: {
    subscriptionId: string;
    channel: string;
    text: string;
    metadata: Record<string, unknown>;
    replyTimeoutMs?: number;
  }): RequestRecord {
    const now = Date.now();
    const record: RequestRecord = {
      request_id: `req_${randomBytes(16).toString("hex")}`,
      event_id: `evt_${randomBytes(16).toString("hex")}`,
      subscription_id: args.subscriptionId,
      channel: args.channel,
      text: args.text,
      metadata: { ...args.metadata },
      status: "queued",
      created_at: now,
      expires_at: now + (args.replyTimeoutMs ?? DEFAULT_REPLY_TIMEOUT_MS),
      progress: [],
    };
    this.state.requests.push(record);
    this.persistState();
    return this.cloneRequest(record);
  }

  markRequestDelivery(
    requestId: string,
    result:
      | { ok: true; statusCode: number }
      | { ok: false; statusCode?: number; error: string },
  ): RequestRecord | null {
    const record = this.state.requests.find((r) => r.request_id === requestId);
    if (!record) return null;
    if (result.ok) {
      if (record.status === "queued") {
        record.status = "accepted";
      }
      record.delivery_status_code = result.statusCode;
      delete record.delivery_error;
      this.persistState();
      this.emitRequestEvent({ kind: "accepted", request_id: requestId });
    } else {
      if (record.status === "queued") {
        record.status = "failed";
      }
      if (result.statusCode !== undefined) {
        record.delivery_status_code = result.statusCode;
      }
      record.delivery_error = result.error;
      this.persistState();
      this.emitRequestEvent({
        kind: "failed",
        request_id: requestId,
        error: result.error,
      });
    }
    return this.cloneRequest(record);
  }

  getRequest(requestId: string): RequestRecord | null {
    const record = this.state.requests.find((r) => r.request_id === requestId);
    return record ? this.cloneRequest(record) : null;
  }

  /**
   * Resolves a BB Studio threadId from a specific request_id, or falls back to
   * the most recent active request with a threadId, then the most recent request
   * overall with a threadId.
   */
  resolveThreadId(requestId?: string): string | null {
    const extract = (record: RequestRecord | undefined): string | null => {
      const raw = record?.metadata?.threadId;
      return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
    };

    if (requestId !== undefined) {
      const record = this.state.requests.find((r) => r.request_id === requestId);
      return extract(record);
    }

    const now = Date.now();
    for (let i = this.state.requests.length - 1; i >= 0; i--) {
      const record = this.state.requests[i]!;
      const isActive =
        (record.status === "queued" || record.status === "accepted") &&
        record.expires_at > now;
      if (!isActive) continue;
      const found = extract(record);
      if (found) return found;
    }

    for (let i = this.state.requests.length - 1; i >= 0; i--) {
      const found = extract(this.state.requests[i]);
      if (found) return found;
    }

    return null;
  }

  saveProgress(
    requestId: string,
    text: string,
    idempotencyKey: string,
  ): {
    request_id: string;
    idempotency_key: string;
    text: string;
    received_at: string;
  } {
    const record = this.state.requests.find((r) => r.request_id === requestId);
    if (!record) {
      throw new BridgeError(
        "request_not_found",
        `Request "${requestId}" was not found.`,
        404,
      );
    }
    const existing = record.progress.find(
      (entry) => entry.idempotency_key === idempotencyKey,
    );
    if (existing) {
      if (existing.text !== text) {
        throw new BridgeError(
          "idempotency_conflict",
          "This idempotency_key was already used with different progress text.",
          409,
        );
      }
      return {
        request_id: record.request_id,
        idempotency_key: existing.idempotency_key,
        text: existing.text,
        received_at: existing.received_at,
      };
    }
    if (
      record.status === "replied" ||
      record.status === "cancelled" ||
      record.status === "failed"
    ) {
      throw new BridgeError(
        "request_closed",
        `Request "${requestId}" is already ${record.status}.`,
        409,
      );
    }
    if (record.expires_at <= Date.now()) {
      throw new BridgeError(
        "request_expired",
        `Request "${requestId}" has expired.`,
        410,
      );
    }
    const entry: ProgressEntry = {
      idempotency_key: idempotencyKey,
      text,
      received_at: iso8601(),
    };
    record.progress.push(entry);
    this.persistState();
    this.emitRequestEvent({
      kind: "progress",
      request_id: record.request_id,
      text: entry.text,
      idempotency_key: entry.idempotency_key,
      received_at: entry.received_at,
    });
    return {
      request_id: record.request_id,
      ...entry,
    };
  }

  saveReply(
    requestId: string,
    text: string,
  ): { request_id: string; reply: string; replied_at: string } {
    const record = this.state.requests.find((r) => r.request_id === requestId);
    if (!record) {
      throw new BridgeError(
        "request_not_found",
        `Request "${requestId}" was not found.`,
        404,
      );
    }
    if (record.status === "replied") {
      if (record.reply === text && record.replied_at) {
        return {
          request_id: record.request_id,
          reply: record.reply,
          replied_at: record.replied_at,
        };
      }
      throw new BridgeError(
        "already_replied",
        `Request "${requestId}" already has a different final reply.`,
        409,
      );
    }
    if (record.status === "cancelled") {
      throw new BridgeError(
        "request_cancelled",
        `Request "${requestId}" has been cancelled.`,
        409,
      );
    }
    if (record.expires_at <= Date.now()) {
      throw new BridgeError(
        "request_expired",
        `Request "${requestId}" has expired.`,
        410,
      );
    }
    const repliedAt = iso8601();
    record.status = "replied";
    record.reply = text;
    record.replied_at = repliedAt;
    this.persistState();
    this.emitRequestEvent({
      kind: "reply",
      request_id: record.request_id,
      text,
      replied_at: repliedAt,
    });
    return {
      request_id: record.request_id,
      reply: text,
      replied_at: repliedAt,
    };
  }

  cancelRequest(
    requestId: string,
    supersededBy?: string,
  ): {
    request_id: string;
    status: "cancelled";
    superseded_by?: string;
    cancelled_at: string;
  } {
    const record = this.state.requests.find((r) => r.request_id === requestId);
    if (!record) {
      throw new BridgeError(
        "request_not_found",
        `Request "${requestId}" was not found.`,
        404,
      );
    }
    if (supersededBy !== undefined) {
      const newer = this.state.requests.find(
        (r) => r.request_id === supersededBy,
      );
      if (
        !newer ||
        newer.request_id === record.request_id ||
        newer.channel !== record.channel ||
        newer.subscription_id !== record.subscription_id ||
        newer.created_at < record.created_at
      ) {
        throw new BridgeError(
          "invalid_superseded_by",
          "superseded_by must reference a newer request on the same channel and subscription.",
          422,
        );
      }
    }
    if (record.status === "cancelled" && record.cancelled_at) {
      if (record.superseded_by === supersededBy) {
        return {
          request_id: record.request_id,
          status: "cancelled",
          ...(record.superseded_by !== undefined
            ? { superseded_by: record.superseded_by }
            : {}),
          cancelled_at: record.cancelled_at,
        };
      }
      throw new BridgeError(
        "cancel_conflict",
        `Request "${requestId}" was already cancelled with a different superseded_by value.`,
        409,
      );
    }
    if (record.status === "replied") {
      throw new BridgeError(
        "already_replied",
        `Request "${requestId}" has already been replied to.`,
        409,
      );
    }
    if (record.expires_at <= Date.now()) {
      throw new BridgeError(
        "request_expired",
        `Request "${requestId}" has expired.`,
        410,
      );
    }
    const cancelledAt = iso8601();
    record.status = "cancelled";
    record.cancelled_at = cancelledAt;
    if (supersededBy !== undefined) {
      record.superseded_by = supersededBy;
    }
    this.persistState();
    this.emitRequestEvent({
      kind: "cancelled",
      request_id: record.request_id,
      ...(supersededBy !== undefined ? { superseded_by: supersededBy } : {}),
      cancelled_at: cancelledAt,
    });
    return {
      request_id: record.request_id,
      status: "cancelled",
      ...(supersededBy !== undefined ? { superseded_by: supersededBy } : {}),
      cancelled_at: cancelledAt,
    };
  }

  // --- Proactive pushes (send_to_app) ---

  hasPush(idempotencyKey: string): boolean {
    return this.state.pushes.some((p) => p.idempotency_key === idempotencyKey);
  }

  savePush(args: {
    text: string;
    channel: string;
    metadata: Record<string, unknown>;
    idempotencyKey: string;
  }): PushRecord {
    const fingerprint = sha256Hex(
      canonicalJson({
        text: args.text,
        channel: args.channel,
        metadata: args.metadata,
      }),
    );
    const existing = this.state.pushes.find(
      (p) => p.idempotency_key === args.idempotencyKey,
    );
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new BridgeError(
          "idempotency_conflict",
          "This idempotency_key was already used with different message content.",
          409,
        );
      }
      return { ...existing, metadata: { ...existing.metadata } };
    }
    const push: PushRecord = {
      id: `push_${randomBytes(16).toString("hex")}`,
      idempotency_key: args.idempotencyKey,
      fingerprint,
      channel: args.channel,
      text: args.text,
      metadata: { ...args.metadata },
      received_at: iso8601(),
    };
    this.state.pushes.push(push);
    this.persistState();
    this.events.emit("push", { ...push, metadata: { ...push.metadata } });
    return { ...push, metadata: { ...push.metadata } };
  }

  listPushes(): PushRecord[] {
    return this.state.pushes.map((p) => ({
      ...p,
      metadata: { ...p.metadata },
    }));
  }

  onRequestEvent(
    requestId: string,
    listener: (event: RequestStreamEvent) => void,
  ): () => void {
    const channel = `request:${requestId}`;
    this.events.on(channel, listener);
    return () => {
      this.events.off(channel, listener);
    };
  }

  onPush(listener: (push: PushRecord) => void): () => void {
    this.events.on("push", listener);
    return () => {
      this.events.off("push", listener);
    };
  }

  private emitRequestEvent(event: RequestStreamEvent): void {
    this.events.emit(`request:${event.request_id}`, event);
  }

  private cloneRequest(record: RequestRecord): RequestRecord {
    return {
      ...record,
      metadata: { ...record.metadata },
      progress: record.progress.map((p) => ({ ...p })),
    };
  }
}
