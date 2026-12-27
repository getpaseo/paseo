import type { CanUseTool } from "@anthropic-ai/claude-agent-sdk";

type PermissionOptions = Parameters<CanUseTool>[2];

// In bypassPermissions, Claude Code still forwards an ask when the user configured one
// (a permissions.ask rule, including managed policy, or a PreToolUse hook), when the tool
// needs an answer, or when one of its own checks fires. Bypass approves only Claude's own
// checks. A missing or unknown reason type stays with the user.
// `subcommandResults` is a container for compound or piped commands and is only approved
// when `decisionReasonCode` starts with `subcommands:` and every `+`-delimited part is
// either a passive no-rule miss or one of Claude's own checks (with at least one own check).
// `sandboxOverride` is left out: in Bypass, Claude Code forwards it only when the user's
// read block or hook raised it.
const CLAUDE_OWN_CHECK_TYPES: ReadonlySet<string> = new Set([
  "safetyCheck",
  "workingDir",
  "mode",
  "classifier",
  "asyncAgent",
]);

const SUBCOMMAND_REASON_PREFIX = "subcommands:";

// Subcommand segments that did not match any user ask rule on their own.
const PASSIVE_SUBCOMMAND_REASONS: ReadonlySet<string> = new Set(["bashMiss:no-rule-match"]);

// Settings the user or organization chose, which Claude Code reports under its own types:
// permissions.blockReadsOutsideWorkingDirectories, and an organization's ask limit.
const CONFIGURED_ASK_CODES: ReadonlySet<string> = new Set([
  "outside_reads_blocked",
  "org_ask_ceiling",
]);

const QUESTION_TOOLS: ReadonlySet<string> = new Set(["AskUserQuestion", "ExitPlanMode"]);

function isClaudeOwnSubcommandReasonCode(reasonCode: unknown): boolean {
  if (typeof reasonCode !== "string" || !reasonCode.startsWith(SUBCOMMAND_REASON_PREFIX)) {
    return false;
  }
  const rest = reasonCode.slice(SUBCOMMAND_REASON_PREFIX.length);
  if (!rest) {
    return false;
  }
  let hasOwnCheck = false;
  for (const part of rest.split("+")) {
    if (CLAUDE_OWN_CHECK_TYPES.has(part)) {
      hasOwnCheck = true;
      continue;
    }
    if (PASSIVE_SUBCOMMAND_REASONS.has(part)) {
      continue;
    }
    return false;
  }
  return hasOwnCheck;
}

export function bypassApprovesAsk(toolName: string, options: PermissionOptions): boolean {
  if (QUESTION_TOOLS.has(toolName) || options.matchedAskRule) {
    return false;
  }
  // The SDK forwards these from Claude Code without declaring them on CanUseTool.
  if ("requiresUserInteraction" in options && options.requiresUserInteraction === true) {
    return false;
  }
  const reasonCode = "decisionReasonCode" in options ? options.decisionReasonCode : undefined;
  if (typeof reasonCode === "string" && CONFIGURED_ASK_CODES.has(reasonCode)) {
    return false;
  }
  const reasonType = "decisionReasonType" in options ? options.decisionReasonType : undefined;
  if (typeof reasonType !== "string") {
    return false;
  }
  if (CLAUDE_OWN_CHECK_TYPES.has(reasonType)) {
    return true;
  }
  if (reasonType === "subcommandResults") {
    return isClaudeOwnSubcommandReasonCode(reasonCode);
  }
  return false;
}
