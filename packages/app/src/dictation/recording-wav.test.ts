import { Buffer } from "buffer";
import { describe, expect, it } from "vitest";

import { parsePcm16Wav } from "@/utils/pcm16-wav";
import { buildDictationRecordingWav, dictationRecordingFileName } from "./recording-wav";

function pcmSegment(samples: number[]): string {
  return Buffer.from(new Int16Array(samples).buffer).toString("base64");
}

describe("buildDictationRecordingWav", () => {
  it("joins the recorded segments in order into a 16 kHz mono PCM16 WAV", () => {
    const wav = buildDictationRecordingWav([pcmSegment([1, -2, 3]), pcmSegment([400, -500])]);

    const parsed = parsePcm16Wav(wav.buffer as ArrayBuffer);
    expect(parsed?.sampleRate).toBe(16000);
    expect(Array.from(parsed?.samples ?? [])).toEqual([1, -2, 3, 400, -500]);
    expect(wav.byteLength).toBe(44 + 5 * 2);
  });

  it("writes a valid empty WAV when nothing was recorded", () => {
    const wav = buildDictationRecordingWav([]);
    const view = new DataView(wav.buffer);

    expect(wav.byteLength).toBe(44);
    expect(String.fromCharCode(...wav.subarray(0, 4))).toBe("RIFF");
    expect(view.getUint32(40, true)).toBe(0);
  });
});

describe("dictationRecordingFileName", () => {
  it("names the file after the local time it was saved", () => {
    expect(dictationRecordingFileName(new Date(2026, 0, 5, 9, 4, 7))).toBe(
      "dictation-2026-01-05-090407.wav",
    );
  });
});
