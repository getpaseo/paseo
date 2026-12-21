import { resolveAgentAttentionTitle } from "@getpaseo/protocol/agent-attention-notification";
import type { NotificationKind } from "@getpaseo/protocol/notification-preferences";

import { terminalAttentionTitle } from "../terminal-attention.js";
import type { PushPayload } from "./push-service.js";

const REDACTED_PUSH_BODY = "Open Paseo to view.";

function readNonEmptyString(
  record: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  if (!record) return undefined;
  const value = record[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function pickStringFields(
  source: Record<string, unknown> | undefined,
  keys: readonly string[],
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of keys) {
    const value = readNonEmptyString(source, key);
    if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

function redactPluginOpenTarget(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const candidate = raw as Record<string, unknown>;
  switch (candidate.type) {
    case "agent": {
      const agentId = readNonEmptyString(candidate, "agentId");
      return agentId ? { type: "agent", agentId } : undefined;
    }
    case "workspace": {
      const workspaceId = readNonEmptyString(candidate, "workspaceId");
      return workspaceId ? { type: "workspace", workspaceId } : undefined;
    }
    case "screen": {
      const screenId = readNonEmptyString(candidate, "screenId");
      return screenId ? { type: "screen", screenId } : undefined;
    }
    default:
      return undefined;
  }
}

function withOptionalData(title: string, data: Record<string, unknown>): PushPayload {
  return Object.keys(data).length > 0
    ? { title, body: REDACTED_PUSH_BODY, data }
    : { title, body: REDACTED_PUSH_BODY };
}

/**
 * Strips previews, paths, and arbitrary payload data before a push leaves the daemon.
 * Uses a strict per-kind allowlist on `data` so future emitter fields cannot leak.
 */
export function redactPushPayload(payload: PushPayload, kind?: NotificationKind): PushPayload {
  if (!kind) {
    return withOptionalData("New notification", pickStringFields(payload.data, ["serverId"]));
  }

  switch (kind.kind) {
    case "agent":
      return withOptionalData(
        resolveAgentAttentionTitle(kind.reason),
        pickStringFields(payload.data, ["serverId", "agentId"]),
      );
    case "terminal":
      return withOptionalData(
        terminalAttentionTitle(kind.reason),
        pickStringFields(payload.data, ["serverId", "workspaceId", "terminalId"]),
      );
    case "plugin": {
      const open = redactPluginOpenTarget(payload.data?.open);
      const data: Record<string, unknown> = {
        kind: "plugin",
        ...pickStringFields(payload.data, ["serverId", "pluginId", "notificationId"]),
        ...(open ? { open } : {}),
      };
      return {
        title: "Plugin notification",
        body: REDACTED_PUSH_BODY,
        data,
      };
    }
  }
}
