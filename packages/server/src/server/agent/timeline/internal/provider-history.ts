import type { ProjectedTimelineRow } from "../../timeline-projection.js";
import type { TimelineEntry } from "./backend.js";

export type ProviderHistoryPlan =
  | { kind: "unchanged" }
  | { kind: "append"; entries: TimelineEntry[] }
  | { kind: "diverged"; reason: string };

interface Prompt {
  id: string | undefined;
  text: string;
}

interface ProviderPrompt extends Prompt {
  start: number;
  clientMessageId?: string;
}

/**
 * Sync only whole new turns. The provider's prompts must start with Paseo's acknowledged prompts
 * in order, with matching IDs and text. Live output and replay may represent the same turn
 * differently, so neither decides whether an existing turn matches.
 */
export function planProviderHistory(input: {
  promptRows: readonly ProjectedTimelineRow[];
  provider: readonly TimelineEntry[];
  activeSegmentStartSeq?: number;
}): ProviderHistoryPlan {
  const segmentStart = input.activeSegmentStartSeq ?? 0;
  const owned = ownedPrompts(input.promptRows, segmentStart);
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
  if (owned.prompts.some((prompt, index) => !samePrompt(prompt, provider[index]))) {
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
  segmentStart: number,
): { prompts: Prompt[]; trailingUndeliveredPrompt: boolean } {
  const acknowledged: Prompt[] = [];
  let trailingUndeliveredPrompt = false;
  for (const row of rows) {
    if (row.seqStart <= segmentStart || row.item.type !== "user_message") continue;
    trailingUndeliveredPrompt = row.item.clientMessageId !== undefined && !row.providerMessageId;
    if (!trailingUndeliveredPrompt) {
      acknowledged.push({
        id: row.providerMessageId ?? row.item.messageId,
        text: row.providerPromptText ?? row.item.text,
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
    const prompt: ProviderPrompt = {
      id: entry.providerMessageId ?? item.messageId,
      text: item.text,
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

function samePrompt(a: Prompt, b: Prompt): boolean {
  return a.id === b.id && a.text === b.text;
}
