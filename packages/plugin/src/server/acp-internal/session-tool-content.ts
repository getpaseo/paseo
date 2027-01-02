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
