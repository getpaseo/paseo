import type { StreamItem } from "@/types/stream";

const ASSISTANT_CHARS_PER_DP = 4;
const ASSISTANT_MIN_HEIGHT = 80;
const ASSISTANT_MAX_HEIGHT = 480;
const USER_MIN_HEIGHT = 64;
const USER_MAX_HEIGHT = 240;
const PLUGIN_MIN_HEIGHT = 240;
const PLUGIN_MAX_HEIGHT = 480;
const COMPACT_ROW_HEIGHT = 32;

function estimateTextHeight(length: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.ceil(length / ASSISTANT_CHARS_PER_DP)));
}

/**
 * Provides a content-aware initial height estimate for unmeasured stream rows before LegendList
 * lays them out. Without this, LegendList defaults every row to 100dp and over-mounts 10+ tall
 * turns (dozens of off-screen Markdown/image views) in a single initial commit.
 */
export function estimateInitialStreamItemHeight(item: StreamItem): number | undefined {
  switch (item.kind) {
    case "assistant_message":
      return estimateTextHeight(item.text.length, ASSISTANT_MIN_HEIGHT, ASSISTANT_MAX_HEIGHT);
    case "user_message":
      return estimateTextHeight(item.text.length, USER_MIN_HEIGHT, USER_MAX_HEIGHT);
    case "turn_summary":
    case "tool_call":
    case "thought":
      return COMPACT_ROW_HEIGHT;
    case "plugin": {
      const sourceTextLength =
        item.source?.kind === "assistant_message" || item.source?.kind === "user_message"
          ? item.source.text.length
          : 0;
      return estimateTextHeight(sourceTextLength, PLUGIN_MIN_HEIGHT, PLUGIN_MAX_HEIGHT);
    }
    default:
      return undefined;
  }
}
