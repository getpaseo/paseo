import type { AgentTimelineItem } from "../../agent/agent-sdk-types.js";
import { expect, test, vi } from "vitest";
import {
  buildGptVoiceContext,
  getGptVoiceBriefingUpdate,
  watchGptVoiceBriefings,
  type GptVoiceBriefing,
} from "./gpt-voice-context.js";

function context(items: AgentTimelineItem[]) {
  return buildGptVoiceContext(items.map((item, index) => ({ item, seq: index + 1 })));
}

const emptyBriefing: GptVoiceBriefing = {
  epoch: "a",
  sequence: 0,
  retirementCount: 0,
  state: "idle",
  history: [],
};

test("seeds voice with recent messages and omits private intermediate rows", () => {
  const history = context([
    { type: "user_message", text: "Check the build." },
    { type: "reasoning", text: "Provider reasoning" },
    { type: "assistant_message", text: "The build passed." },
  ]);
  expect(history).toMatchObject([
    { role: "user", text: "Check the build." },
    { role: "assistant", text: "The build passed." },
  ]);
});

test("bounds the history and prefers the newest messages", () => {
  const history = context([
    { type: "user_message", text: "The oldest request." },
    ...Array.from({ length: 5 }, () => ({
      type: "assistant_message" as const,
      text: "a".repeat(2000),
    })),
    { type: "user_message", text: "The latest request." },
  ]);
  expect(history.map((item) => item.text).join("").length).toBeLessThanOrEqual(6000);
  expect(history.some((item) => item.text === "The oldest request.")).toBe(false);
  expect(history.at(-1)?.text).toBe("The latest request.");
});

test("includes saved voice turns in the next call and excludes unrelated notices", () => {
  expect(
    context([
      { type: "notification", level: "info", message: "Host restarted" },
      {
        type: "notification",
        level: "info",
        message: "A previous voice turn",
        voiceTranscript: { speaker: "assistant" },
      },
    ]),
  ).toMatchObject([{ role: "assistant", text: "A previous voice turn" }]);
});

test("coalesces changes and stops emitting after the call is aborted", async () => {
  vi.useFakeTimers();
  try {
    const controller = new AbortController();
    let change = () => {};
    const unsubscribe = vi.fn();
    const update = vi.fn();
    const read = vi
      .fn<() => Promise<GptVoiceBriefing>>()
      .mockResolvedValue({ ...emptyBriefing, state: "working" });
    watchGptVoiceBriefings({
      subscribe: (changed) => {
        change = changed;
        return unsubscribe;
      },
      read,
      update,
      onError: vi.fn(),
      signal: controller.signal,
    });
    change();
    change();
    await vi.advanceTimersByTimeAsync(250);
    expect(read).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({ ...emptyBriefing, state: "working" });
    change();
    controller.abort();
    await vi.advanceTimersByTimeAsync(250);
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

test("sends only new chat entries on refresh and replaces history after a rewind", () => {
  const history = context([
    { type: "user_message", text: "First prompt" },
    {
      type: "notification",
      level: "info",
      message: "Live reply",
      voiceTranscript: { speaker: "assistant" },
    },
    { type: "assistant_message", text: "Final agent result" },
  ]);
  const previous = { ...emptyBriefing, sequence: 1 };
  const latest = { ...emptyBriefing, history, sequence: 3 };
  expect(getGptVoiceBriefingUpdate(latest, latest)).toBeNull();
  expect(getGptVoiceBriefingUpdate(previous, latest)).toEqual({
    state: "idle",
    replaced: false,
    history: [{ role: "assistant", text: "Final agent result" }],
  });
  expect(
    getGptVoiceBriefingUpdate(latest, {
      ...previous,
      retirementCount: 1,
      history: history.slice(0, 1),
    }),
  ).toEqual({
    state: "idle",
    replaced: true,
    history: [{ role: "user", text: "First prompt" }],
  });
});
