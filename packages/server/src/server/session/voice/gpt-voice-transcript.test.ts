import { expect, test, vi } from "vitest";
import { captureGptVoiceTranscript } from "./gpt-voice-transcript.js";
import type { GptVoiceHistoryItem } from "./gpt-voice-context.js";

function turn(id: string, role: GptVoiceHistoryItem["role"], transcript: string) {
  return { type: "turn.done", turn: { id, role, transcript } };
}

test("persists finalized speech once, in order, without submitting a chat prompt", async () => {
  const append = vi.fn<(item: GptVoiceHistoryItem) => Promise<void>>().mockResolvedValue();
  const onError = vi.fn();
  const receive = captureGptVoiceTranscript(append, onError);
  receive({ type: "output_transcript.added", item: { text: "partial" } });
  receive(turn("a", "user", "Hello!"));
  receive(turn("a", "user", "Hello!"));
  receive(turn("b", "assistant", "Hi there."));
  receive(turn("c", "user", " "));
  await vi.waitFor(() => expect(append).toHaveBeenCalledTimes(2));
  expect(append.mock.calls).toEqual([
    [{ role: "user", text: "Hello!", turnId: "a" }],
    [{ role: "assistant", text: "Hi there.", turnId: "b" }],
  ]);
  expect(onError).not.toHaveBeenCalled();
});

test("continues saving later turns if a timeline write fails", async () => {
  const append = vi
    .fn()
    .mockRejectedValueOnce(new Error("storage busy"))
    .mockResolvedValue(undefined);
  const onError = vi.fn();
  const receive = captureGptVoiceTranscript(append, onError);
  receive(turn("a", "user", "First"));
  receive(turn("b", "user", "Second"));
  await vi.waitFor(() => expect(append).toHaveBeenCalledTimes(2));
  expect(onError).toHaveBeenCalledOnce();
});
