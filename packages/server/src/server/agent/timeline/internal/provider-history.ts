import {
  limitAgentTimelineItemContent,
  limitAgentTimelineText,
} from "../../agent-timeline-content.js";
import {
  toTimelinePrompt,
  type PromptTimelineRow,
  type TimelineEntry,
  type TimelinePrompt,
} from "./backend.js";

export type ProviderHistoryPlan =
  | { kind: "unchanged" }
  | {
      kind: "check_reply";
      promptSeq: number;
      reply: TimelineEntry;
      continuation?: TimelineEntry[];
      previous?: { promptSeq: number; reply: TimelineEntry };
    }
  | { kind: "append"; entries: TimelineEntry[] }
  | { kind: "diverged"; reason: string };

interface Prompt {
  id: string | undefined;
  text: string;
}

interface OwnedPrompt extends Prompt {
  usesProviderPromptText: boolean;
  /** True when the stored provider ID is Paseo's own clientMessageId (e.g. ACP v1). */
  matchesClientMessageId: boolean;
}

interface ProviderPrompt extends Prompt {
  comparisonText: string;
  start: number;
  clientMessageId?: string;
}

/**
 * The provider's prompts must start with Paseo's acknowledged prompts
 * in order, with matching IDs and text. Live output and replay may represent the same turn
 * differently, so neither decides whether an existing turn matches.
 */
export function planProviderHistory(input: {
  /** The active user prompt rows, in display order; no other row is compared. */
  promptRows: readonly PromptTimelineRow[];
  /** Original (unbounded) provider entries with `providerMessageId` resolved. */
  provider: readonly TimelineEntry[];
  activeSegmentStartSeq?: number;
}): ProviderHistoryPlan {
  const segmentStart = input.activeSegmentStartSeq ?? 0;
  const segmentRows =
    segmentStart > 0
      ? input.promptRows.filter((row) => row.seqStart > segmentStart)
      : input.promptRows;
  const owned = ownedPrompts(segmentRows);
  const provider = providerPrompts(input.provider);
  if ([...owned.prompts, ...provider].some((prompt) => prompt.id === undefined)) {
    return { kind: "diverged", reason: "A prompt has no provider id" };
  }
  if (owned.prompts.length > provider.length) {
    return { kind: "diverged", reason: "The provider history is missing turns Paseo shows" };
  }
  // Adjacent prompts from one bundled batch share a provider ID across distinct `clientMessageId`s.
  if (
    provider.some(
      (prompt, index) =>
        index > 0 &&
        prompt.id === provider[index - 1].id &&
        prompt.clientMessageId === provider[index - 1].clientMessageId,
    )
  ) {
    return { kind: "diverged", reason: "The provider history has two prompts with one id" };
  }
  if (owned.prompts.some((prompt, index) => !matchesOwnedPrompt(prompt, provider[index]))) {
    return { kind: "diverged", reason: "The provider history has different prompts" };
  }

  const next = provider[owned.prompts.length];
  if (!next) {
    if (owned.trailingUndeliveredPrompt) return { kind: "unchanged" };
    return planMatchedTail(segmentRows, provider, input.provider);
  }
  if (owned.trailingUndeliveredPrompt) {
    return { kind: "diverged", reason: "A prompt the provider did not receive is last" };
  }
  const continuation = input.provider.slice(next.start);
  // A separate client may already have completed one more turn. Check the local
  // tail before appending it, while the missing answer is still append-only.
  if (
    next === provider.at(-1) &&
    continuation[0].provider === "codex" &&
    (continuation.length === 1 ||
      (continuation.length === 2 &&
        continuation[1].provider === "codex" &&
        continuation[1].item.type === "assistant_message"))
  ) {
    const prior = planFinalReply(segmentRows.at(-1), provider, input.provider, next);
    if (prior.kind === "check_reply" && !owned.prompts.some((prompt) => prompt.id === next.id)) {
      return { ...prior, continuation };
    }
  }
  return { kind: "append", entries: continuation };
}

function planMatchedTail(
  rows: readonly PromptTimelineRow[],
  prompts: readonly ProviderPrompt[],
  entries: readonly TimelineEntry[],
): ProviderHistoryPlan {
  const last = rows.at(-1);
  const plan = planFinalReply(last, prompts, entries);
  const prior = rows.at(-2);
  if (
    plan.kind !== "check_reply" ||
    !prior ||
    prior.provider !== "codex" ||
    last?.provider !== "codex" ||
    last.seqStart - prior.seqStart > 2 ||
    isUndeliveredPrompt(toTimelinePrompt(prior)) ||
    !prompts.at(-2)?.id?.trim() ||
    !prompts.at(-1)?.id?.trim() ||
    entries.slice(-4).some((entry) => entry.provider !== "codex" || entry.rejected)
  ) {
    return plan;
  }
  const previous = planFinalReply(prior, prompts, entries, prompts.at(-1));
  return previous.kind === "check_reply"
    ? { ...plan, previous: { promptSeq: previous.promptSeq, reply: previous.reply } }
    : plan;
}

// Only a single, unambiguous reply to the final prompt can be restored append-only.
function planFinalReply(
  row: PromptTimelineRow | undefined,
  prompts: readonly ProviderPrompt[],
  entries: readonly TimelineEntry[],
  next?: ProviderPrompt,
): ProviderHistoryPlan {
  const end = next?.start ?? entries.length;
  const last = prompts.at(next ? -2 : -1);
  const reply = entries[end - 1];
  if (
    row &&
    !row.rejected &&
    (row.provider === undefined || row.provider === "codex") &&
    last &&
    last.start === end - 2 &&
    (entries[last.start].provider === undefined || entries[last.start].provider === "codex") &&
    reply?.provider === "codex" &&
    reply.item.type === "assistant_message" &&
    (next || reply.item.messageId) &&
    reply.item.text.trim() &&
    !prompts.some((prompt) => prompt !== last && prompt.id === last.id)
  ) {
    return { kind: "check_reply", promptSeq: row.seqStart, reply };
  }
  return { kind: "unchanged" };
}

function isUndeliveredPrompt(prompt: TimelinePrompt): boolean {
  return prompt.submitted && !prompt.providerMessageId;
}

function ownedPrompts(promptRows: readonly PromptTimelineRow[]): {
  prompts: OwnedPrompt[];
  trailingUndeliveredPrompt: boolean;
} {
  const acknowledged: OwnedPrompt[] = [];
  let trailingUndeliveredPrompt = false;
  for (const row of promptRows) {
    const prompt = toTimelinePrompt(row);
    trailingUndeliveredPrompt = isUndeliveredPrompt(prompt);
    if (!trailingUndeliveredPrompt) {
      const id = prompt.providerMessageId ?? prompt.messageId;
      acknowledged.push({
        id,
        text: row.providerPromptText ?? row.item.text,
        usesProviderPromptText: row.providerPromptText !== undefined,
        matchesClientMessageId:
          row.item.clientMessageId !== undefined && id === row.item.clientMessageId,
      });
    }
  }
  return { prompts: acknowledged, trailingUndeliveredPrompt };
}

function providerPrompts(entries: readonly TimelineEntry[]): ProviderPrompt[] {
  const prompts: ProviderPrompt[] = [];
  entries.forEach((entry, start) => {
    const { item } = entry;
    if (item.type !== "user_message") return;
    // Derive both the item-bounded display text and standalone-bounded comparison text from the
    // same entry so callers cannot pass misaligned arrays.
    const boundedItem = limitAgentTimelineItemContent(item);
    const boundedText = boundedItem.type === "user_message" ? boundedItem.text : item.text;
    const prompt: ProviderPrompt = {
      id: entry.providerMessageId ?? item.messageId,
      text: boundedText,
      comparisonText: limitAgentTimelineText(entry.providerPromptText ?? item.text),
      start,
      clientMessageId: item.clientMessageId,
    };
    const previous = prompts.at(-1);
    // Some providers replay a prompt twice. Reusing an ID for different text (or a second
    // bundled row with its own clientMessageId) is kept distinct so validation can judge it.
    if (
      previous &&
      prompt.id !== undefined &&
      prompt.clientMessageId === previous.clientMessageId &&
      samePrompt(prompt, previous)
    ) {
      return;
    }
    prompts.push(prompt);
  });
  return prompts;
}

function matchesOwnedPrompt(owned: OwnedPrompt, provider: ProviderPrompt): boolean {
  const expectedText = owned.usesProviderPromptText ? provider.comparisonText : provider.text;
  if (owned.text !== expectedText) {
    return false;
  }
  if (owned.id === provider.id) {
    return true;
  }
  // ACP v1 PromptRequest has no messageId, so Paseo stores its own clientMessageId while
  // the harness assigns and replays its own message ID (#15574).
  return owned.matchesClientMessageId && provider.id !== undefined;
}

function samePrompt(a: Prompt, b: Prompt): boolean {
  return a.id === b.id && a.text === b.text;
}
