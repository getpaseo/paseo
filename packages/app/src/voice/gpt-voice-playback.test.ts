import { expect, test, vi } from "vitest";
import { createVoicePlaybackGate } from "./gpt-voice-playback";

test("interrupts audible output and restores it at the next reply", () => {
  const output = vi.fn();
  const playback = createVoicePlaybackGate(output);
  expect(playback.isOutputEnabled()).toBe(true);
  playback.receive({ type: "turn.created", turn: { role: "assistant" } });
  playback.receive({ type: "input_transcript.added" });
  expect(playback.isOutputEnabled()).toBe(true);
  playback.receive({ type: "turn.created", turn: { role: "user" } });
  playback.interrupt();
  expect(output.mock.calls).toEqual([[false]]);
  expect(playback.isOutputEnabled()).toBe(false);
  playback.receive({ type: "turn.done", turn: { role: "assistant" } });
  expect(playback.isOutputEnabled()).toBe(false);
  playback.receive({ type: "turn.created", turn: { role: "assistant" } });
  expect(output.mock.calls).toEqual([[false], [true]]);
});
