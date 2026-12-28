import type { AgentAttachment } from "@getpaseo/protocol/messages";
import type {
  AgentPromptInput,
  AgentProvider,
  AgentUsageSession,
  AgentTimelineItem,
  ProviderSwitchContextSummary,
} from "../agent-sdk-types.js";
import type { ProjectedTimelineRow } from "../timeline-projection.js";
import {
  curateProjectedActivityEntries,
  MAX_FORK_CONTEXT_CHARS,
  type ActivityEntry,
} from "../activity-curator.js";

import { CodexAsyncQuestions } from "../providers/codex/async-questions.js";
import { isQuestionTool, questionDecisionsSchema } from "../providers/question-decisions.js";

type HandoffEntry = ActivityEntry & { atomic?: boolean };

export const HANDOFF_TAIL_LIMIT = 80;
export const MAX_HANDOFF_CONTEXT_CHARS = MAX_FORK_CONTEXT_CHARS;
const MAX_HANDOFF_METADATA_CHARS = 1_000;
const HANDOFF_OMITTED_MARKER = "[Earlier chat history omitted]\n";
const HANDOFF_CONTEXT_KINDS: readonly AgentTimelineItem["type"][] = [
  "user_message",
  "assistant_message",
  "tool_call",
  "provider_switch",
];

function hasLegacySecretQuestion(item: AgentTimelineItem): boolean {
  if (item.type !== "tool_call" || item.mcp || !isQuestionTool(item.name)) return false;
  const questions = item.metadata?.questions;
  return (
    Array.isArray(questions) &&
    questions.some(
      (question: unknown) =>
        typeof question === "object" &&
        question !== null &&
        "isSecret" in question &&
        question.isSecret === true,
    )
  );
}

function encodeDecision(decision: object): string {
  return JSON.stringify(decision).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
}

// A provider brand does not establish where its prompts go. Keep custom instances,
// commands and gateways outside the implicit native route policy.
export function isNativeHandoffDestination(
  provider: AgentProvider,
  usage: AgentUsageSession | null | undefined,
): boolean {
  if (provider !== "claude" && provider !== "codex") return false;
  if (
    !usage?.launch ||
    usage.provider !== provider ||
    usage.launch.command !== provider ||
    usage.launch.args.length > 0
  )
    return false;
  const { env } = usage;
  return provider === "claude"
    ? !env.ANTHROPIC_BASE_URL &&
        !env.CLAUDE_CONFIG_DIR &&
        ![
          env.CLAUDE_CODE_USE_BEDROCK,
          env.CLAUDE_CODE_USE_VERTEX,
          env.CLAUDE_CODE_USE_FOUNDRY,
        ].some((flag) => flag && flag !== "0")
    : !env.OPENAI_BASE_URL && !env.CODEX_HOME;
}

type TextAgentAttachment = Extract<AgentAttachment, { type: "text" }>;

export interface ProviderSwitchHandoffResult {
  attachment: TextAgentAttachment | null;
  summary: ProviderSwitchContextSummary;
}

function trimMetadata(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, MAX_HANDOFF_METADATA_CHARS) : null;
}

function wrapHandoffContextText(input: {
  body: string;
  hasDecisions: boolean;
  fromProvider: AgentProvider;
  toProvider: AgentProvider;
  agentTitle?: string | null;
  cwd?: string | null;
}): string {
  const header = [
    `Chat history from this Paseo conversation before switching from ${input.fromProvider} to ${input.toProvider}.`,
  ];
  if (input.hasDecisions) {
    header.push(
      "Historical answers apply to their original questions. Obtain any required permission in this session.",
    );
  }
  const agentTitle = trimMetadata(input.agentTitle);
  const cwd = trimMetadata(input.cwd);
  if (agentTitle) header.push(`Conversation: ${agentTitle}`);
  if (cwd) header.push(`Directory: ${cwd}`);
  return `<chat-history-summary>\n${header.join("\n")}\n\n${input.body}\n</chat-history-summary>`;
}

function fitHandoffEntries(
  entries: readonly HandoffEntry[],
  budget: number,
  alreadyHasOlder: boolean,
): { body: string; includedItems: number; charBudgetTruncated: boolean } | null {
  const prefix = alreadyHasOlder ? HANDOFF_OMITTED_MARKER : "";
  const fullJoined = entries.map((entry) => entry.text).join("\n");
  if (prefix.length + fullJoined.length <= budget) {
    return {
      body: prefix + fullJoined,
      includedItems: entries.length,
      charBudgetTruncated: false,
    };
  }

  if (budget < HANDOFF_OMITTED_MARKER.length) return null;
  const selected: string[] = [];
  let remaining = Math.max(0, budget - HANDOFF_OMITTED_MARKER.length);
  for (let index = entries.length - 1; index >= 0; index--) {
    const { text, atomic } = entries[index]!;
    const size = text.length + (selected.length > 0 ? 1 : 0);
    if (size > remaining) {
      if (atomic) continue;
      if (selected.length === 0 && remaining > 0) {
        const marker = "\n[Message truncated]\n";
        if (remaining > marker.length + 2) {
          const available = remaining - marker.length;
          const head = Math.ceil(available / 2);
          selected.push(text.slice(0, head) + marker + text.slice(-(available - head)));
        } else {
          selected.push(text.slice(0, remaining));
        }
      }
      break;
    }
    selected.push(text);
    remaining -= size;
  }

  return {
    body: HANDOFF_OMITTED_MARKER + selected.toReversed().join("\n"),
    includedItems: selected.length,
    charBudgetTruncated: true,
  };
}

function formatHandoffEntries(
  boundedRows: readonly ProjectedTimelineRow[],
  fromProvider: AgentProvider,
  sourceAsyncQuestions: unknown,
): HandoffEntry[] | null {
  const latestSwitch = boundedRows.findLastIndex(({ item }) => item.type === "provider_switch");
  const asyncQuestions =
    fromProvider === "codex" && sourceAsyncQuestions !== undefined
      ? new CodexAsyncQuestions(sourceAsyncQuestions)
      : null;
  const batches = boundedRows.map(({ item, provider }, index) => {
    if (item.type !== "tool_call" || item.mcp || !isQuestionTool(item.name)) {
      return undefined;
    }
    const persisted = questionDecisionsSchema.safeParse(item.metadata?.questionDecisions).data;
    if (
      persisted ||
      !asyncQuestions ||
      index <= latestSwitch ||
      item.name !== "request_user_input_async" ||
      (provider && provider !== "codex")
    )
      return persisted;
    return questionDecisionsSchema.safeParse(
      asyncQuestions.timeline(item.callId)?.metadata?.questionDecisions,
    ).data;
  });
  // The value may also appear in native reply echoes or quoted conversation. Without the
  // protected value in exportable metadata, we cannot safely remove all its occurrences.
  if (batches.some((batch) => batch?.some((decision) => decision.state === "withheld"))) {
    return null;
  }
  // Old blocking Codex rows already carry secret flags, even though they have no decision metadata.
  if (boundedRows.some(({ item }) => hasLegacySecretQuestion(item))) {
    return null;
  }

  const replyIds = new Set(
    boundedRows.flatMap(({ item, provider }, index) => {
      if (
        !batches[index] ||
        item.type !== "tool_call" ||
        item.name !== "request_user_input_async" ||
        (provider && provider !== "codex")
      )
        return [];
      const id = item.metadata?.questionReplyClientMessageId;
      return typeof id === "string" ? [id] : [];
    }),
  );
  return boundedRows.flatMap((row, index): HandoffEntry[] => {
    if (
      row.item.type === "user_message" &&
      (!row.provider || row.provider === "codex") &&
      row.item.clientMessageId &&
      replyIds.has(row.item.clientMessageId)
    )
      return [];
    const batch = batches[index];
    if (batch) {
      return batch.map((decision) => ({
        atomic: true,
        text:
          "[Historical question decision] " +
          encodeDecision({
            provider: row.provider ?? fromProvider,
            call: row.seqStart,
            ...decision,
          }),
      }));
    }
    return curateProjectedActivityEntries([row.item], {
      maxItems: 0,
      labelAssistantMessages: true,
      includeKinds: HANDOFF_CONTEXT_KINDS,
      includeExternalToolInput: false,
    });
  });
}

export function buildProviderSwitchHandoff(input: {
  rows: readonly ProjectedTimelineRow[];
  hasOlder: boolean;
  fromProvider: AgentProvider;
  toProvider: AgentProvider;
  agentTitle?: string | null;
  cwd?: string | null;
  budgetChars?: number;
  sourceAsyncQuestions?: unknown;
  allowHistory?: boolean;
  allowContent?: (text: string) => boolean;
}): ProviderSwitchHandoffResult {
  const budgetChars = Math.min(
    input.budgetChars ?? MAX_HANDOFF_CONTEXT_CHARS,
    MAX_HANDOFF_CONTEXT_CHARS,
  );
  const tailWindowExceeded = input.rows.length > HANDOFF_TAIL_LIMIT;
  const boundedRows = tailWindowExceeded ? input.rows.slice(-HANDOFF_TAIL_LIMIT) : input.rows;
  const hasOlder = input.hasOlder || tailWindowExceeded;
  const empty = (omittedReasons: string[] = []): ProviderSwitchHandoffResult => ({
    attachment: null,
    summary: {
      includedItems: 0,
      truncated: omittedReasons.length > 0,
      charCount: 0,
      budgetChars,
      ...(omittedReasons.length > 0 ? { omittedReasons } : {}),
    },
  });
  if (boundedRows.length === 0 && !hasOlder) return empty();
  if (input.allowHistory === false) return empty(["destination_policy"]);

  const entries = formatHandoffEntries(boundedRows, input.fromProvider, input.sourceAsyncQuestions);
  if (!entries) return empty(["destination_policy"]);

  const hasConversation =
    entries.length > 0 && boundedRows.some((row) => row.item.type !== "provider_switch");
  if (!hasConversation && !hasOlder) return empty();

  const hasDecisions = entries.some((entry) => entry.atomic);
  const wrapperOverhead = wrapHandoffContextText({
    body: "",
    hasDecisions,
    fromProvider: input.fromProvider,
    toProvider: input.toProvider,
    agentTitle: input.agentTitle,
    cwd: input.cwd,
  }).length;
  const bodyBudget = budgetChars - wrapperOverhead;
  if (bodyBudget < 0) return empty([...(hasOlder ? ["tail_window_limit"] : []), "char_budget"]);

  const fitted = fitHandoffEntries(entries, bodyBudget, hasOlder);
  if (!fitted) return empty([...(hasOlder ? ["tail_window_limit"] : []), "char_budget"]);

  const omittedReasons: string[] = [];
  if (hasOlder) omittedReasons.push("tail_window_limit");
  if (fitted.charBudgetTruncated) omittedReasons.push("char_budget");

  const text = wrapHandoffContextText({
    body: fitted.body,
    hasDecisions,
    fromProvider: input.fromProvider,
    toProvider: input.toProvider,
    agentTitle: input.agentTitle,
    cwd: input.cwd,
  });

  if (input.allowContent?.(text) === false) return empty(["destination_policy"]);

  return {
    attachment: {
      type: "text",
      mimeType: "text/plain",
      contextKind: "chat_history",
      title: "Chat history",
      text,
    },
    summary: {
      includedItems: fitted.includedItems,
      truncated: omittedReasons.length > 0,
      charCount: text.length,
      budgetChars,
      ...(omittedReasons.length > 0 ? { omittedReasons } : {}),
    },
  };
}

export function promptHasChatHistoryAttachment(prompt: AgentPromptInput): boolean {
  if (!Array.isArray(prompt)) return false;
  return prompt.some(
    (block) =>
      block.type === "text" && "contextKind" in block && block.contextKind === "chat_history",
  );
}

export function prependHandoffAttachment(
  prompt: AgentPromptInput,
  attachment: TextAgentAttachment | null,
): AgentPromptInput {
  if (!attachment) return prompt;
  if (typeof prompt === "string") {
    return [attachment, { type: "text", text: prompt }];
  }
  if (!Array.isArray(prompt)) {
    return prompt;
  }
  return [attachment, ...prompt];
}

export function renderProviderPromptText(prompt: AgentPromptInput): string {
  if (typeof prompt === "string") return prompt;
  if (!Array.isArray(prompt)) return "";
  return prompt
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n\n")
    .trim();
}
