import {
  CHAT_OUTLINE_MAX_TICKS,
  isLongChatOutline,
  resolveChatOutlineTickRange,
  resolveTickRepresentativePromptIndex,
  type ChatOutlinePrompt,
} from "../model";

/** One mark on the rail, standing for the prompts in `[start, end)`. */
export interface OutlineTick {
  index: number;
  start: number;
  end: number;
  label: string;
  testID: string;
  /** The prompt a press on the tick jumps to. */
  jumpSeq: number;
  /** The text of the preview card, or `null` when the prompt list takes its place. */
  preview: string | null;
}

export interface Outline {
  prompts: readonly ChatOutlinePrompt[];
  ticks: readonly OutlineTick[];
  /** There are more prompts than ticks, so ticks stand for ranges and open the prompt list. */
  opensList: boolean;
  /** The position of a prompt, or -1 when it is not in the outline. */
  indexOfSeq(seq: number | null): number;
}

function describePrompts(
  prompts: readonly ChatOutlinePrompt[],
  { start, end }: { start: number; end: number },
): string {
  const preview = prompts[start]?.preview ?? "";
  return end - start === 1
    ? `Prompt ${start + 1} of ${prompts.length}: ${preview}`
    : `Prompts ${start + 1}–${end} of ${prompts.length}: ${preview}`;
}

function buildPromptTicks(prompts: readonly ChatOutlinePrompt[]): OutlineTick[] {
  return prompts.map((prompt, index) => ({
    index,
    start: index,
    end: index + 1,
    label: `${index + 1} of ${prompts.length}: ${prompt.preview}`,
    testID: `chat-outline-tick-${prompt.seq}`,
    jumpSeq: prompt.seq,
    preview: prompt.preview,
  }));
}

function buildRangeTicks(prompts: readonly ChatOutlinePrompt[]): OutlineTick[] {
  const ticks: OutlineTick[] = [];
  for (let index = 0; index < CHAT_OUTLINE_MAX_TICKS; index += 1) {
    const range = resolveChatOutlineTickRange(index, prompts.length);
    const target = prompts[resolveTickRepresentativePromptIndex(index, prompts.length) ?? -1];
    if (!target) continue;
    ticks.push({
      index,
      start: range.start,
      end: range.end,
      label: describePrompts(prompts, range),
      testID: `chat-outline-range-tick-${index}`,
      jumpSeq: target.seq,
      preview: null,
    });
  }
  return ticks;
}

export function buildOutline(prompts: readonly ChatOutlinePrompt[]): Outline {
  const opensList = isLongChatOutline(prompts.length);
  const indexBySeq = new Map(prompts.map((prompt, index) => [prompt.seq, index]));
  return {
    prompts,
    ticks: opensList ? buildRangeTicks(prompts) : buildPromptTicks(prompts),
    opensList,
    indexOfSeq: (seq) => (seq === null ? -1 : (indexBySeq.get(seq) ?? -1)),
  };
}
