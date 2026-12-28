import { randomUUID } from "node:crypto";
import type {
  PluginNotificationOpenTarget,
  PluginNotificationSendResult,
} from "@getpaseo/plugin/server";
import type { JsonValue } from "@getpaseo/protocol/agent-types";

export const MAX_PLUGIN_NOTIFICATION_TITLE_CHARS = 160;
export const MAX_PLUGIN_NOTIFICATION_BODY_CHARS = 500;
export const MAX_PLUGIN_NOTIFICATION_KEY_CHARS = 128;
export const MAX_PLUGIN_NOTIFICATION_OPEN_ID_CHARS = 256;
export const MAX_PLUGIN_NOTIFICATION_OPEN_BYTES = 1024;
export const MAX_PLUGIN_NOTIFICATION_DATA_BYTES = 1024;
export const PLUGIN_NOTIFICATION_DEDUP_WINDOW_MS = 60_000;
export const PLUGIN_NOTIFICATION_BURST_CAPACITY = 10;
export const PLUGIN_NOTIFICATION_REFILL_INTERVAL_MS = 6_000;
export const PLUGIN_NOTIFICATION_CEILING_BURST_CAPACITY = 60;
export const PLUGIN_NOTIFICATION_CEILING_REFILL_INTERVAL_MS = 1_000;

const PLUGIN_SCOPE = "plugin";
const SCOPE_LIMIT: TokenBucketLimit = {
  capacity: PLUGIN_NOTIFICATION_BURST_CAPACITY,
  refillIntervalMs: PLUGIN_NOTIFICATION_REFILL_INTERVAL_MS,
};
// Shared by all of a plugin's agent scopes, so that varying `agentId` cannot evade the rate limit.
const AGENT_CEILING_LIMIT: TokenBucketLimit = {
  capacity: PLUGIN_NOTIFICATION_CEILING_BURST_CAPACITY,
  refillIntervalMs: PLUGIN_NOTIFICATION_CEILING_REFILL_INTERVAL_MS,
};
// After this long without an admitted send, a scope's keys have expired and its bucket is full again, so
// forgetting it changes no result.
const SCOPE_IDLE_MS = Math.max(
  PLUGIN_NOTIFICATION_DEDUP_WINDOW_MS,
  PLUGIN_NOTIFICATION_BURST_CAPACITY * PLUGIN_NOTIFICATION_REFILL_INTERVAL_MS,
);

const ALLOWED_INPUT_KEYS = new Set(["title", "body", "key", "open", "data"]);
const ALLOWED_AGENT_OPEN_KEYS = new Set(["type", "agentId"]);
const ALLOWED_WORKSPACE_OPEN_KEYS = new Set(["type", "workspaceId"]);
const ALLOWED_SCREEN_OPEN_KEYS = new Set(["type", "screenId", "params"]);

function warnUnknownFields(
  label: string,
  value: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
): void {
  const unknown = Object.keys(value).filter((key) => !allowedKeys.has(key));
  if (unknown.length > 0) {
    console.warn(`[Plugins] ${label} ignored unknown fields: ${unknown.join(", ")}`);
  }
}

export interface NormalizedPluginNotificationInput {
  title: string;
  body: string;
  key?: string;
  open?: PluginNotificationOpenTarget;
  data?: Record<string, JsonValue>;
}

/** What the host did with a notification the dispatcher handed it. */
export type PluginNotificationDelivery =
  | { status: "delivered" }
  | Extract<PluginNotificationSendResult, { status: "suppressed" }>;

export interface ValidatedPluginNotification {
  pluginId: string;
  notificationId: string;
  title: string;
  body: string;
  open?: PluginNotificationOpenTarget;
  data?: Record<string, JsonValue>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isJsonValue(value: unknown, seen = new Set<object>()): value is JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return true;
  }
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  if (typeof value !== "object") {
    return false;
  }
  if (seen.has(value)) {
    return false;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.every((item) => isJsonValue(item, seen));
    }
    if (!isPlainObject(value)) {
      return false;
    }
    return Object.values(value).every((item) => isJsonValue(item, seen));
  } finally {
    seen.delete(value);
  }
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  const trimmed = text.slice(0, Math.max(0, maxChars - 3)).trimEnd();
  return trimmed.length > 0 ? `${trimmed}...` : text.slice(0, maxChars);
}

function validateOpenTargetId(raw: unknown, field: string): string {
  if (typeof raw !== "string") {
    throw new Error(`Plugin notification ${field} must be a non-empty string`);
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_PLUGIN_NOTIFICATION_OPEN_ID_CHARS) {
    throw new Error(
      `Plugin notification ${field} must be 1 to ${MAX_PLUGIN_NOTIFICATION_OPEN_ID_CHARS} characters`,
    );
  }
  return trimmed;
}

function validateOpenTarget(raw: unknown): PluginNotificationOpenTarget | undefined {
  if (!isPlainObject(raw) || typeof raw.type !== "string") {
    throw new Error("Invalid plugin notification open target");
  }
  let target: PluginNotificationOpenTarget;
  if (raw.type === "agent") {
    warnUnknownFields("Plugin notification open (agent)", raw, ALLOWED_AGENT_OPEN_KEYS);
    target = { type: "agent", agentId: validateOpenTargetId(raw.agentId, "open.agentId") };
  } else if (raw.type === "workspace") {
    warnUnknownFields("Plugin notification open (workspace)", raw, ALLOWED_WORKSPACE_OPEN_KEYS);
    target = {
      type: "workspace",
      workspaceId: validateOpenTargetId(raw.workspaceId, "open.workspaceId"),
    };
  } else if (raw.type === "screen") {
    warnUnknownFields("Plugin notification open (screen)", raw, ALLOWED_SCREEN_OPEN_KEYS);
    const screenId = validateOpenTargetId(raw.screenId, "open.screenId");
    if (raw.params === undefined) {
      target = { type: "screen", screenId };
    } else {
      if (!isPlainObject(raw.params)) {
        throw new Error("Plugin notification open.params must be an object of strings");
      }
      const params: Record<string, string> = {};
      for (const [key, value] of Object.entries(raw.params)) {
        if (!key.trim() || typeof value !== "string") {
          throw new Error("Plugin notification open.params must be an object of strings");
        }
        params[key] = value;
      }
      target = { type: "screen", screenId, params };
    }
  } else {
    console.warn(
      `[Plugins] Plugin notification open ignored unsupported target type "${raw.type}"`,
    );
    return undefined;
  }
  if (Buffer.byteLength(JSON.stringify(target), "utf8") > MAX_PLUGIN_NOTIFICATION_OPEN_BYTES) {
    throw new Error(
      `Plugin notification open must not exceed ${MAX_PLUGIN_NOTIFICATION_OPEN_BYTES} UTF-8 bytes`,
    );
  }
  return target;
}

function validateNotificationKey(raw: unknown): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== "string") {
    throw new Error("Plugin notification key must be a string");
  }
  const trimmedKey = raw.trim();
  if (!trimmedKey || trimmedKey.length > MAX_PLUGIN_NOTIFICATION_KEY_CHARS) {
    throw new Error(
      `Plugin notification key must be 1 to ${MAX_PLUGIN_NOTIFICATION_KEY_CHARS} characters`,
    );
  }
  return trimmedKey;
}

function validateNotificationData(raw: unknown): Record<string, JsonValue> | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isPlainObject(raw) || !isJsonValue(raw)) {
    throw new Error("Plugin notification data must be a plain JSON object");
  }
  const serialized = JSON.stringify(raw);
  if (Buffer.byteLength(serialized, "utf8") > MAX_PLUGIN_NOTIFICATION_DATA_BYTES) {
    throw new Error(
      `Plugin notification data must not exceed ${MAX_PLUGIN_NOTIFICATION_DATA_BYTES} UTF-8 bytes`,
    );
  }
  return JSON.parse(serialized) as Record<string, JsonValue>;
}

export function validatePluginNotificationSendInput(
  raw: unknown,
): NormalizedPluginNotificationInput {
  if (!isPlainObject(raw)) {
    throw new Error("Plugin notification input must be an object");
  }
  warnUnknownFields("Plugin notification input", raw, ALLOWED_INPUT_KEYS);
  if (typeof raw.title !== "string" || !raw.title.trim()) {
    throw new Error("Plugin notification title is required");
  }
  const title = truncateText(raw.title.trim(), MAX_PLUGIN_NOTIFICATION_TITLE_CHARS);

  if (typeof raw.body !== "string") {
    throw new Error("Plugin notification body must be a string");
  }
  const body = truncateText(raw.body.trim(), MAX_PLUGIN_NOTIFICATION_BODY_CHARS);

  const key = validateNotificationKey(raw.key);
  const open = raw.open !== undefined ? validateOpenTarget(raw.open) : undefined;
  const data = validateNotificationData(raw.data);

  return {
    title,
    body,
    ...(key !== undefined ? { key } : {}),
    ...(open !== undefined ? { open } : {}),
    ...(data !== undefined ? { data } : {}),
  };
}

interface TokenBucketLimit {
  capacity: number;
  refillIntervalMs: number;
}

interface TokenBucket {
  readonly limit: TokenBucketLimit;
  tokens: number;
  lastRefillMs: number;
}

/** The dedup window and token bucket shared by one agent's, or the plugin's own, notifications. */
interface NotificationScope {
  readonly bucket: TokenBucket;
  lastAdmittedMs: number;
  /** Dedup key to expiry time. The token bucket bounds how many are live at once. */
  readonly keys: Map<string, number>;
}

interface PluginNotificationState {
  /** Bounded: only admitted sends add a scope, and the buckets limit how many of those occur. */
  readonly scopes: Map<string, NotificationScope>;
  readonly agentCeiling: TokenBucket;
  /** The latest send under way for each key. */
  readonly lastSends: Map<string, Promise<PluginNotificationSendResult>>;
}

type Admission =
  | { status: "admitted"; recordKey: () => void }
  | Extract<PluginNotificationSendResult, { status: "deduplicated" | "rate_limited" }>;

function notificationScopeId(open: PluginNotificationOpenTarget | undefined): string {
  return open?.type === "agent" ? `agent:${open.agentId}` : PLUGIN_SCOPE;
}

function createBucket(limit: TokenBucketLimit, nowMs: number): TokenBucket {
  return { limit, tokens: limit.capacity, lastRefillMs: nowMs };
}

function createScope(nowMs: number): NotificationScope {
  return { bucket: createBucket(SCOPE_LIMIT, nowMs), lastAdmittedMs: nowMs, keys: new Map() };
}

function createPluginState(nowMs: number): PluginNotificationState {
  return {
    scopes: new Map(),
    agentCeiling: createBucket(AGENT_CEILING_LIMIT, nowMs),
    lastSends: new Map(),
  };
}

function evictExpiredKeys(keys: Map<string, number>, nowMs: number): void {
  for (const [key, expiresAt] of keys) {
    if (expiresAt <= nowMs) {
      keys.delete(key);
    }
  }
}

function refill(bucket: TokenBucket, nowMs: number): void {
  const elapsedMs = Math.max(0, nowMs - bucket.lastRefillMs);
  const refilled = elapsedMs / bucket.limit.refillIntervalMs;
  bucket.tokens = Math.min(bucket.limit.capacity, bucket.tokens + refilled);
  bucket.lastRefillMs = nowMs;
}

/** Takes one token from every bucket, or none when any of them is empty. */
function tryConsumeToken(buckets: TokenBucket[], nowMs: number): boolean {
  for (const bucket of buckets) {
    refill(bucket, nowMs);
  }
  if (buckets.some((bucket) => bucket.tokens < 1)) {
    return false;
  }
  for (const bucket of buckets) {
    bucket.tokens -= 1;
  }
  return true;
}

function forgetIdleScopes(scopes: Map<string, NotificationScope>, nowMs: number): void {
  for (const [scopeId, scope] of scopes) {
    if (nowMs - scope.lastAdmittedMs >= SCOPE_IDLE_MS) {
      scopes.delete(scopeId);
    }
  }
}

export class PluginNotificationDispatcher {
  private readonly stateByPlugin = new Map<string, PluginNotificationState>();
  private readonly now: () => number;
  private readonly createId: () => string;
  private readonly deliver: (
    notification: ValidatedPluginNotification,
  ) => Promise<PluginNotificationDelivery>;

  constructor(options: {
    deliver: (notification: ValidatedPluginNotification) => Promise<PluginNotificationDelivery>;
    now?: () => number;
    createId?: () => string;
  }) {
    this.deliver = options.deliver;
    this.now = options.now ?? Date.now;
    this.createId = options.createId ?? randomUUID;
  }

  async dispatch(pluginId: string, rawInput: unknown): Promise<PluginNotificationSendResult> {
    const input = validatePluginNotificationSendInput(rawInput);
    // Held from here on: a send that waits belongs to the plugin as it was loaded when it was made.
    const state = this.stateOf(pluginId);
    const send = () => this.send(pluginId, state, input);
    if (input.key === undefined) return send();

    // One at a time per key: whether a send is a duplicate depends on what became of the last one.
    const queue = JSON.stringify([notificationScopeId(input.open), input.key]);
    const sending = state.lastSends.get(queue)?.then(send, send) ?? send();
    state.lastSends.set(queue, sending);
    try {
      return await sending;
    } finally {
      if (state.lastSends.get(queue) === sending) state.lastSends.delete(queue);
    }
  }

  private async send(
    pluginId: string,
    state: PluginNotificationState,
    input: NormalizedPluginNotificationInput,
  ): Promise<PluginNotificationSendResult> {
    const admission = this.admit(state, input);
    if (admission.status !== "admitted") {
      return admission;
    }

    const notificationId = this.createId();
    const delivery = await this.deliver({
      pluginId,
      notificationId,
      title: input.title,
      body: input.body,
      ...(input.open ? { open: input.open } : {}),
      ...(input.data ? { data: input.data } : {}),
    });
    if (delivery.status === "suppressed") {
      return delivery;
    }

    admission.recordKey();
    return { status: "sent", notificationId };
  }

  clearPlugin(pluginId: string): void {
    this.stateByPlugin.delete(pluginId);
  }

  clearAll(): void {
    this.stateByPlugin.clear();
  }

  /** How many scopes currently hold dedup or rate-limit state for a plugin. */
  trackedScopeCount(pluginId: string): number {
    return this.stateByPlugin.get(pluginId)?.scopes.size ?? 0;
  }

  private stateOf(pluginId: string): PluginNotificationState {
    const existing = this.stateByPlugin.get(pluginId);
    if (existing) return existing;
    const created = createPluginState(this.now());
    this.stateByPlugin.set(pluginId, created);
    return created;
  }

  /** Charges the send to its scope's rate limit, or says why it must not be delivered. */
  private admit(
    state: PluginNotificationState,
    input: NormalizedPluginNotificationInput,
  ): Admission {
    const nowMs = this.now();
    forgetIdleScopes(state.scopes, nowMs);
    const scopeId = notificationScopeId(input.open);
    const scope = state.scopes.get(scopeId) ?? createScope(nowMs);

    const { key } = input;
    if (key !== undefined) {
      evictExpiredKeys(scope.keys, nowMs);
      if (scope.keys.has(key)) {
        return { status: "deduplicated" };
      }
    }
    const buckets = scopeId === PLUGIN_SCOPE ? [scope.bucket] : [scope.bucket, state.agentCeiling];
    if (!tryConsumeToken(buckets, nowMs)) {
      return { status: "rate_limited" };
    }

    scope.lastAdmittedMs = nowMs;
    state.scopes.set(scopeId, scope);
    return {
      status: "admitted",
      recordKey: () => {
        if (key !== undefined) {
          scope.keys.set(key, nowMs + PLUGIN_NOTIFICATION_DEDUP_WINDOW_MS);
        }
      },
    };
  }
}
