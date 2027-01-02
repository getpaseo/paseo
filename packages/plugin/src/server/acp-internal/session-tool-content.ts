import type { ProviderToolCallDetail } from "../provider.js";
import { contentBlockToText } from "./session-message-assembler.js";

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Extracts unique `{ type: "session", sessionId }` IDs from ACP tool call content. */
export function extractSessionContentIds(content: readonly unknown[] | null | undefined): string[] {
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of content) {
    if (!isObjectRecord(item)) continue;
    if (item.type !== "session") continue;
    if (typeof item.sessionId !== "string" || item.sessionId.length === 0) continue;
    if (seen.has(item.sessionId)) continue;
    seen.add(item.sessionId);
    ids.push(item.sessionId);
  }
  return ids;
}

function hasRichNonSessionOutput(content: readonly unknown[] | null | undefined): boolean {
  if (!Array.isArray(content)) return false;
  for (const item of content) {
    if (!isObjectRecord(item)) continue;
    if (item.type === "session") continue;
    if (item.type === "diff" || item.type === "terminal") return true;
    if (item.type === "content" && contentBlockToText(item.content).length > 0) return true;
  }
  return false;
}

/**
 * Collapses a tool call to `detail.type = "sub_agent"` only when it references
 * a single session and has no rich non-session text, diff, or terminal output.
 */
export function shouldCollapseToSubAgentDetail(
  sessionIds: readonly string[],
  content: readonly unknown[] | null | undefined,
): boolean {
  return sessionIds.length === 1 && !hasRichNonSessionOutput(content);
}

export type SubAgentToolCallDetail = Extract<ProviderToolCallDetail, { type: "sub_agent" }>;

/**
 * Builds a `sub_agent` tool call detail when tool call content collapses to a single
 * session reference, or returns `undefined` when standard tool detail should apply.
 */
export function resolveSubAgentToolCallDetail(input: {
  content: readonly unknown[] | null | undefined;
  fallbackTitle: string;
  lookupChild: (
    sessionId: string,
  ) => { title?: string | null; description?: string | null } | undefined;
}): SubAgentToolCallDetail | undefined {
  const referencedSessionIds = extractSessionContentIds(input.content);
  if (!shouldCollapseToSubAgentDetail(referencedSessionIds, input.content)) return undefined;
  const childSessionId = referencedSessionIds[0]!;
  const child = input.lookupChild(childSessionId);
  return {
    type: "sub_agent",
    childSessionId,
    description: child?.title ?? input.fallbackTitle,
    ...(child?.description ? { subAgentType: child.description } : {}),
    // COMPAT(subagent-log): required by older app clients before v0.14.1
    log: "",
  };
}
