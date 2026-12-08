import type { AgentTimelineItem } from "../../agent/agent-sdk-types.js";
import type { AgentTimelineRow } from "../../agent/agent-timeline-store-types.js";

const MAX_CONTEXT_CHARS = 6000;
const MAX_MESSAGE_CHARS = 1800;

export interface GptVoiceHistoryItem {
  role: "user" | "assistant";
  text: string;
}

interface GptVoiceChatEntry extends GptVoiceHistoryItem {
  sequence: number;
  fromCall: boolean;
}

export interface GptVoiceBriefing {
  history: readonly GptVoiceChatEntry[];
  state: "working" | "awaiting approval" | "idle";
  epoch: string;
  sequence: number;
  retirementCount: number;
}

export function buildGptVoiceContext(
  rows: readonly Pick<AgentTimelineRow, "item" | "seq">[],
): GptVoiceChatEntry[] {
  const recent: GptVoiceChatEntry[] = [];
  let remaining = MAX_CONTEXT_CHARS;
  for (let index = rows.length - 1; index >= 0 && remaining >= 128 && recent.length < 64; index--) {
    const { item, seq } = rows[index];
    const message = contextItem(item);
    if (!message?.text) continue;
    const { role, text } = message;
    const fromCall = item.type === "notification";
    const last = recent[0];
    if (last?.role === role && last.text === text && last.fromCall !== fromCall) {
      if (fromCall) continue;
      recent.shift();
      remaining += last.text.length;
    }
    const limit = Math.min(MAX_MESSAGE_CHARS, remaining);
    const excerpt =
      role === "assistant" ? "…" + text.slice(-(limit - 1)) : text.slice(0, limit - 1) + "…";
    recent.unshift({ role, text: text.length > limit ? excerpt : text, sequence: seq, fromCall });
    remaining -= Math.min(text.length, limit);
  }
  return recent;
}

export function getGptVoiceBriefingUpdate(previous: GptVoiceBriefing, next: GptVoiceBriefing) {
  const replaced =
    previous.epoch !== next.epoch || previous.retirementCount !== next.retirementCount;
  const history = next.history.flatMap(({ role, text, sequence, fromCall }) =>
    !fromCall && (replaced || sequence > previous.sequence) ? [{ role, text }] : [],
  );
  if (!replaced && history.length === 0 && previous.state === next.state) return null;
  return { state: next.state, replaced, history };
}

function contextItem(item: AgentTimelineItem): GptVoiceHistoryItem | undefined {
  if (item.type === "user_message") return { role: "user", text: item.text.trim() };
  if (item.type === "assistant_message") return { role: "assistant", text: item.text.trim() };
  if (item.type === "notification" && item.voiceTranscript)
    return { role: item.voiceTranscript.speaker, text: item.message.trim() };
  return undefined;
}

/** Coalesce provider timeline updates and publish only while the call owns the chat. */
export function watchGptVoiceBriefings(options: {
  subscribe: (changed: () => void) => () => void;
  read: () => Promise<GptVoiceBriefing>;
  update: (briefing: GptVoiceBriefing) => void;
  onError: (error: unknown) => void;
  signal: AbortSignal;
}): void {
  const { subscribe, read, update, onError, signal } = options;
  if (signal.aborted) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reading = false;
  let dirty = false;

  const refresh = async () => {
    timer = undefined;
    reading = true;
    dirty = false;
    try {
      const briefing = await read();
      if (!signal.aborted) update(briefing);
    } catch (error) {
      if (!signal.aborted) onError(error);
    } finally {
      reading = false;
      if (dirty) schedule();
    }
  };

  function schedule() {
    if (signal.aborted) return;
    dirty = true;
    if (timer || reading) return;
    timer = setTimeout(() => void refresh(), 250);
  }

  const unsubscribe = subscribe(schedule);
  signal.addEventListener(
    "abort",
    () => {
      clearTimeout(timer);
      unsubscribe();
    },
    { once: true },
  );
  schedule();
}
