import { expect, test } from "vitest";
import { updateVoiceCaptions, type VoiceCaption } from "./gpt-transcript";

test("shows chunks as they arrive and replaces a draft with the final turn", () => {
  let captions: readonly VoiceCaption[] = [];
  captions = updateVoiceCaptions(
    captions,
    JSON.stringify({
      type: "input_transcript.added",
      item: { text: "Check" },
    }),
  );
  expect(captions).toMatchObject([{ speaker: "user", text: "Check", final: false }]);
  captions = updateVoiceCaptions(
    captions,
    JSON.stringify({
      type: "input_transcript.added",
      item: { text: " the build" },
    }),
  );
  expect(captions[0]?.text).toBe("Check the build");
  captions = updateVoiceCaptions(
    captions,
    JSON.stringify({
      type: "turn.done",
      turn: { role: "user", transcript: "Check the build." },
    }),
  );
  expect(captions).toMatchObject([{ speaker: "user", text: "Check the build.", final: true }]);
  captions = updateVoiceCaptions(
    captions,
    JSON.stringify({
      type: "output_transcript.added",
      item: { text: "It passed." },
    }),
  );
  expect(captions[1]).toMatchObject({ speaker: "assistant", text: "It passed.", final: false });
  expect(updateVoiceCaptions(captions, '{"type":"delegation.created"}')).toBe(captions);
});
