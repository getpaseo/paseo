import type { AgentTimelineItem } from "../../agent/agent-sdk-types.js";

const MAX_CONTEXT_CHARS = 6000;
const MAX_MESSAGE_CHARS = 1800;

export interface GptVoiceHistoryItem {
  role: "user" | "assistant";
  text: string;
}

export function buildGptVoiceContext(items: readonly AgentTimelineItem[]): GptVoiceHistoryItem[] {
  const recent: GptVoiceHistoryItem[] = [];
  let remaining = MAX_CONTEXT_CHARS;
  for (
    let index = items.length - 1;
    index >= 0 && remaining >= 128 && recent.length < 64;
    index--
  ) {
    const item = items[index];
    if (item.type !== "user_message" && item.type !== "assistant_message") continue;
    const text = item.text.trim();
    if (!text) continue;
    const role = item.type === "user_message" ? "user" : "assistant";
    const limit = Math.min(MAX_MESSAGE_CHARS, remaining);
    const excerpt =
      role === "assistant" ? "…" + text.slice(-(limit - 1)) : text.slice(0, limit - 1) + "…";
    recent.unshift({ role, text: text.length > limit ? excerpt : text });
    remaining -= Math.min(text.length, limit);
  }
  return recent;
}
