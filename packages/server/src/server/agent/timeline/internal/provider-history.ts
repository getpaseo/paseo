import type { ProjectedTimelineRow } from "../../timeline-projection.js";
import type { TimelineEntry, TimelinePrompt } from "./backend.js";

export type ProviderHistoryPlan =
  | { kind: "unchanged" }
  | { kind: "append"; entries: TimelineEntry[] }
  | { kind: "diverged"; reason: string };

interface Prompt {
  id: string | undefined;
  text: string;
}

interface OwnedPrompt extends Prompt {
  usesProviderPromptText: boolean;
}

interface ProviderPrompt extends Prompt {
  comparisonText: string;
  start: number;
  clientMessageId?: string;
}

/**
 * Sync only whole new turns. The provider's prompts must start with Paseo's acknowledged prompts
 * in order, with matching IDs and text. Live output and replay may represent the same turn
 * differently, so neither decides whether an existing turn matches.
 */
export function planProviderHistory(input: {
  rows: readonly ProjectedTimelineRow[];
  prompts: readonly TimelinePrompt[];
  provider: readonly TimelineEntry[];
  /** Provider prompt text bounded identically to `row.providerPromptText`, keyed by `provider` index. */
  providerPromptTexts?: ReadonlyMap<number, string>;
  activeSegmentStartSeq?: number;
}): ProviderHistoryPlan {
  const segmentStart = input.activeSegmentStartSeq ?? 0;
  const segmentRows =
    segmentStart > 0 ? input.rows.filter((row) => row.seqStart > segmentStart) : input.rows;
  const segmentPrompts =
    segmentStart > 0
      ? input.prompts.filter((prompt) => prompt.seqStart > segmentStart)
      : input.prompts;
  const owned = ownedPrompts(segmentRows, segmentPrompts);
  const provider = providerPrompts(input.provider, input.providerPromptTexts);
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
  if (!next) return { kind: "unchanged" };
  if (owned.trailingUndeliveredPrompt) {
    return { kind: "diverged", reason: "A prompt the provider did not receive is last" };
  }
  return { kind: "append", entries: input.provider.slice(next.start) };
}

function ownedPrompts(
  rows: readonly ProjectedTimelineRow[],
  prompts: readonly TimelinePrompt[],
): { prompts: OwnedPrompt[]; trailingUndeliveredPrompt: boolean } {
  const promptsBySeq = new Map(prompts.map((prompt) => [prompt.seqStart, prompt]));
  const acknowledged: OwnedPrompt[] = [];
  let trailingUndeliveredPrompt = false;
  for (const row of rows) {
    if (row.item.type !== "user_message") continue;
    const prompt = promptsBySeq.get(row.seqStart);
    if (!prompt) continue;
    trailingUndeliveredPrompt = prompt.submitted && !prompt.providerMessageId;
    if (!trailingUndeliveredPrompt) {
      acknowledged.push({
        id: prompt.providerMessageId ?? prompt.messageId,
        text: row.providerPromptText ?? row.item.text,
        usesProviderPromptText: row.providerPromptText !== undefined,
      });
    }
  }
  return { prompts: acknowledged, trailingUndeliveredPrompt };
}

function providerPrompts(
  entries: readonly TimelineEntry[],
  providerPromptTexts?: ReadonlyMap<number, string>,
): ProviderPrompt[] {
  const prompts: ProviderPrompt[] = [];
  entries.forEach((entry, start) => {
    const { item } = entry;
    if (item.type !== "user_message") return;
    const prompt: ProviderPrompt = {
      id: entry.providerMessageId ?? item.messageId,
      text: item.text,
      comparisonText: providerPromptTexts?.get(start) ?? item.text,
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
  return (
    owned.id === provider.id &&
    owned.text === (owned.usesProviderPromptText ? provider.comparisonText : provider.text)
  );
}

function samePrompt(a: Prompt, b: Prompt): boolean {
  return a.id === b.id && a.text === b.text;
}
