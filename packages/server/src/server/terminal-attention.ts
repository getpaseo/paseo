export type TerminalAttentionReason = "finished" | "needs_input";

/**
 * Resolves the generic attention title used by both daemon broadcasts and redacted pushes.
 */
export function terminalAttentionTitle(reason: TerminalAttentionReason): string {
  return reason === "needs_input" ? "Terminal needs input" : "Terminal finished";
}
