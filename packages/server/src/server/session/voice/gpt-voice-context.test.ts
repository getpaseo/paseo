import { expect, test, vi } from "vitest";
import {
  buildGptVoiceContext,
  watchGptVoiceBriefings,
  type GptVoiceBriefing,
} from "./gpt-voice-context.js";

test("seeds voice with recent messages and omits private intermediate rows", () => {
  const context = buildGptVoiceContext([
    { type: "user_message", text: "Check the build." },
    { type: "reasoning", text: "Provider reasoning" },
    { type: "assistant_message", text: "The build passed." },
  ]);
  expect(context).toEqual([
    { role: "user", text: "Check the build." },
    { role: "assistant", text: "The build passed." },
  ]);
});

test("bounds the history and prefers the newest messages", () => {
  const context = buildGptVoiceContext([
    { type: "user_message", text: "The oldest request." },
    ...Array.from({ length: 5 }, () => ({
      type: "assistant_message" as const,
      text: "a".repeat(2000),
    })),
    { type: "user_message", text: "The latest request." },
  ]);
  expect(context.map((item) => item.text).join("").length).toBeLessThanOrEqual(6000);
  expect(context.some((item) => item.text === "The oldest request.")).toBe(false);
  expect(context.at(-1)?.text).toBe("The latest request.");
});

test("includes saved voice turns in the next call and excludes unrelated notices", () => {
  expect(
    buildGptVoiceContext([
      { type: "notification", level: "info", message: "Host restarted" },
      {
        type: "notification",
        level: "info",
        message: "A previous voice turn",
        voiceTranscript: { speaker: "assistant" },
      },
    ]),
  ).toEqual([{ role: "assistant", text: "A previous voice turn" }]);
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
      .mockResolvedValue({ history: [], state: "working" });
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
    expect(update).toHaveBeenCalledWith({ history: [], state: "working" });
    change();
    controller.abort();
    await vi.advanceTimersByTimeAsync(250);
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
