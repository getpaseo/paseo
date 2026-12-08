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
export const MAX_AGENT_NOTIFICATION_SCOPES_PER_PLUGIN = 512;

const PLUGIN_SCOPE = "plugin";
// After this long without a send, a scope's keys have expired and its bucket is full again, so
// forgetting it changes no result.
const SCOPE_IDLE_MS = Math.max(
  PLUGIN_NOTIFICATION_DEDUP_WINDOW_MS,
  PLUGIN_NOTIFICATION_BURST_CAPACITY * PLUGIN_NOTIFICATION_REFILL_INTERVAL_MS,
);

const ALLOWED_INPUT_KEYS = new Set(["title", "body", "key", "open", "data"]);

export interface NormalizedPluginNotificationInput {
  title: string;
  body: string;
  key?: string;
  open?: PluginNotificationOpenTarget;
  data?: Record<string, JsonValue>;
}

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

function validateOpenTarget(raw: unknown): PluginNotificationOpenTarget {
  if (!isPlainObject(raw) || typeof raw.type !== "string") {
    throw new Error("Invalid plugin notification open target");
  }
  let target: PluginNotificationOpenTarget;
  if (raw.type === "agent") {
    if (Object.keys(raw).some((key) => key !== "type" && key !== "agentId")) {
      throw new Error("Plugin notification open.agentId must be a non-empty string");
    }
    target = { type: "agent", agentId: validateOpenTargetId(raw.agentId, "open.agentId") };
  } else if (raw.type === "workspace") {
    if (Object.keys(raw).some((key) => key !== "type" && key !== "workspaceId")) {
      throw new Error("Plugin notification open.workspaceId must be a non-empty string");
    }
    target = {
      type: "workspace",
      workspaceId: validateOpenTargetId(raw.workspaceId, "open.workspaceId"),
    };
  } else if (raw.type === "screen") {
    if (Object.keys(raw).some((key) => key !== "type" && key !== "screenId" && key !== "params")) {
      throw new Error("Plugin notification open.screenId must be a non-empty string");
    }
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
    throw new Error(`Invalid plugin notification open target type: ${raw.type}`);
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
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_INPUT_KEYS.has(key)) {
      throw new Error(`Unknown plugin notification field: ${key}`);
    }
  }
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

/** The dedup window and token bucket shared by one agent's, or the plugin's own, notifications. */
interface NotificationScope {
  tokens: number;
  lastRefillMs: number;
  lastSentMs: number;
  /** Dedup key to expiry time. The token bucket bounds how many are live at once. */
  readonly keys: Map<string, number>;
}

function notificationScopeId(open: PluginNotificationOpenTarget | undefined): string {
  return open?.type === "agent" ? `agent:${open.agentId}` : PLUGIN_SCOPE;
}

function createScope(nowMs: number): NotificationScope {
  return {
    tokens: PLUGIN_NOTIFICATION_BURST_CAPACITY,
    lastRefillMs: nowMs,
    lastSentMs: nowMs,
    keys: new Map(),
  };
}

function evictExpiredKeys(keys: Map<string, number>, nowMs: number): void {
  for (const [key, expiresAt] of keys) {
    if (expiresAt <= nowMs) {
      keys.delete(key);
    }
  }
}

function tryConsumeToken(scope: NotificationScope, nowMs: number): boolean {
  const elapsedMs = Math.max(0, nowMs - scope.lastRefillMs);
  const refilled = elapsedMs / PLUGIN_NOTIFICATION_REFILL_INTERVAL_MS;
  scope.tokens = Math.min(PLUGIN_NOTIFICATION_BURST_CAPACITY, scope.tokens + refilled);
  scope.lastRefillMs = nowMs;

  if (scope.tokens < 1) {
    return false;
  }
  scope.tokens -= 1;
  return true;
}

function forgetIdleScopes(scopes: Map<string, NotificationScope>, nowMs: number): void {
  for (const [scopeId, scope] of scopes) {
    if (nowMs - scope.lastSentMs >= SCOPE_IDLE_MS) {
      scopes.delete(scopeId);
    }
  }
}

/** `scopes` iterates from least to most recently sent. The plugin's own scope is never dropped. */
function forgetOverflowingAgentScope(scopes: Map<string, NotificationScope>): void {
  const agentScopeCount = scopes.size - (scopes.has(PLUGIN_SCOPE) ? 1 : 0);
  if (agentScopeCount <= MAX_AGENT_NOTIFICATION_SCOPES_PER_PLUGIN) {
    return;
  }
  for (const scopeId of scopes.keys()) {
    if (scopeId !== PLUGIN_SCOPE) {
      scopes.delete(scopeId);
      return;
    }
  }
}

export class PluginNotificationDispatcher {
  private readonly scopesByPlugin = new Map<string, Map<string, NotificationScope>>();
  private readonly now: () => number;
  private readonly createId: () => string;
  private readonly deliver: (notification: ValidatedPluginNotification) => void | Promise<void>;

  constructor(options: {
    deliver: (notification: ValidatedPluginNotification) => void | Promise<void>;
    now?: () => number;
    createId?: () => string;
  }) {
    this.deliver = options.deliver;
    this.now = options.now ?? Date.now;
    this.createId = options.createId ?? randomUUID;
  }

  async dispatch(pluginId: string, rawInput: unknown): Promise<PluginNotificationSendResult> {
    const input = validatePluginNotificationSendInput(rawInput);
    const refusal = this.admit(pluginId, input);
    if (refusal) {
      return { status: refusal };
    }

    const notificationId = this.createId();
    await this.deliver({
      pluginId,
      notificationId,
      title: input.title,
      body: input.body,
      ...(input.open ? { open: input.open } : {}),
      ...(input.data ? { data: input.data } : {}),
    });

    return { status: "sent", notificationId };
  }

  clearPlugin(pluginId: string): void {
    this.scopesByPlugin.delete(pluginId);
  }

  clearAll(): void {
    this.scopesByPlugin.clear();
  }

  /** How many scopes currently hold dedup or rate-limit state for a plugin. */
  trackedScopeCount(pluginId: string): number {
    return this.scopesByPlugin.get(pluginId)?.size ?? 0;
  }

  /** Records the send against its scope, or says why it must not be delivered. */
  private admit(
    pluginId: string,
    input: NormalizedPluginNotificationInput,
  ): "deduplicated" | "rate_limited" | null {
    const nowMs = this.now();
    const scopes = this.scopesByPlugin.get(pluginId) ?? new Map<string, NotificationScope>();
    forgetIdleScopes(scopes, nowMs);
    const scopeId = notificationScopeId(input.open);
    const scope = scopes.get(scopeId) ?? createScope(nowMs);

    if (input.key !== undefined) {
      evictExpiredKeys(scope.keys, nowMs);
      if (scope.keys.has(input.key)) {
        return "deduplicated";
      }
    }
    if (!tryConsumeToken(scope, nowMs)) {
      return "rate_limited";
    }
    if (input.key !== undefined) {
      scope.keys.set(input.key, nowMs + PLUGIN_NOTIFICATION_DEDUP_WINDOW_MS);
    }

    scope.lastSentMs = nowMs;
    scopes.delete(scopeId);
    scopes.set(scopeId, scope);
    forgetOverflowingAgentScope(scopes);
    this.scopesByPlugin.set(pluginId, scopes);
    return null;
  }
}
