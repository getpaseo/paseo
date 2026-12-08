import { reduceStreamUpdate } from "@/types/stream";
import { expect, test } from "vitest";
import { appendVoiceCaptionRows, updateVoiceCaptions, type VoiceCaption } from "./gpt-transcript";

function addEvents(events: unknown[]): readonly VoiceCaption[] {
  return events.reduce<readonly VoiceCaption[]>(
    (captions, event) => updateVoiceCaptions(captions, JSON.stringify(event)),
    [],
  );
}

test("routes interleaved streaming deltas and final text to the right captions", () => {
  expect(
    addEvents([
      { type: "turn.created", turn: { id: "reply", role: "assistant", transcript: "The" } },
      { type: "turn.created", turn: { id: "question", role: "user", transcript: "Wait" } },
      { type: "turn.delta", turn_id: "reply", delta: " answer" },
      { type: "turn.done", turn: { id: "question", role: "user", transcript: "Wait." } },
      { type: "turn.delta", turn_id: "reply", delta: " is…" },
    ]),
  ).toMatchObject([
    { id: "reply", speaker: "assistant", text: "The answer is…", final: false },
    { id: "question", speaker: "user", text: "Wait.", final: true },
  ]);
});

test("preserves identical speech in distinct turns and ignores a replay of the same turn", () => {
  const first = { type: "turn.done", turn: { id: "one", role: "user", transcript: "Yes." } };
  const second = { type: "turn.done", turn: { id: "two", role: "user", transcript: "Yes." } };
  const captions = addEvents([
    first,
    second,
    first,
    { type: "turn.delta", turn_id: "one", delta: "late" },
  ]);
  expect(captions.map(({ id, text }) => ({ id, text }))).toEqual([
    { id: "one", text: "Yes." },
    { id: "two", text: "Yes." },
  ]);
});

test("uses the finalized transcript instead of keeping draft words", () => {
  expect(
    addEvents([
      { type: "turn.created", turn: { id: "a", role: "assistant", transcript: "Maybe" } },
      { type: "turn.delta", turn_id: "a", delta: " it's done" },
      { type: "turn.done", turn: { id: "a", role: "assistant", transcript: "It's done." } },
    ]),
  ).toMatchObject([{ id: "a", speaker: "assistant", text: "It's done.", final: true }]);
});

test("preserves what was spoken when an interrupted turn has an empty final transcript", () => {
  expect(
    addEvents([
      { type: "turn.created", turn: { id: "a", role: "assistant" } },
      { type: "turn.delta", turn_id: "a", delta: "Let me check" },
      { type: "turn.done", turn: { id: "a", role: "assistant", transcript: "" } },
    ]),
  ).toMatchObject([{ id: "a", speaker: "assistant", text: "Let me check", final: true }]);
});

test("removes a completed turn from live captions while overlapping speech continues", () => {
  const captions = addEvents([
    { type: "turn.created", turn: { id: "one", role: "user", transcript: "Yes" } },
    { type: "turn.created", turn: { id: "two", role: "assistant", transcript: "Yes" } },
  ]);
  expect(appendVoiceCaptionRows([], new Set(), captions, true).map((row) => row.id)).toEqual([
    "voice-transcript:one",
    "voice-transcript:two",
  ]);
  const next = updateVoiceCaptions(
    captions,
    JSON.stringify({
      type: "turn.done",
      turn: { id: "one", role: "user", transcript: "Yes" },
    }),
  );
  const saved = reduceStreamUpdate(
    [],
    {
      type: "timeline",
      provider: "codex",
      item: {
        type: "notification",
        level: "info",
        message: "Yes",
        voiceTranscript: { speaker: "user", turnId: "one" },
      },
    },
    new Date(),
  );
  const savedIds = new Set(saved.map((row) => row.id));
  expect(saved[0].id).toBe("voice-transcript:one");
  expect(appendVoiceCaptionRows([], new Set(), next, true)).toHaveLength(2);
  expect(appendVoiceCaptionRows([], savedIds, next, true).map((row) => row.id)).toEqual([
    "voice-transcript:two",
  ]);
  expect(appendVoiceCaptionRows([], new Set(), next, false).map((row) => row.id)).toEqual([
    "voice-transcript:two",
  ]);
});
