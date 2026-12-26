import { describe, expect, it } from "vitest";

import { parsePcm16Wav } from "@/utils/pcm16-wav";
import { LocalAudioRecording } from "./local-audio-recording";
import { buildDictationRecordingWav, dictationRecordingFileName } from "./recording-wav";

function pcmChunk(samples: number[]): Uint8Array {
  return new Uint8Array(new Int16Array(samples).buffer);
}

describe("buildDictationRecordingWav", () => {
  it("joins the recorded chunks in order into a 16 kHz mono PCM16 WAV", () => {
    const recording = new LocalAudioRecording();
    recording.start();
    recording.append(pcmChunk([1, -2, 3]));
    recording.append(pcmChunk([400, -500]));
    recording.stopAndSeal();

    const wav = buildDictationRecordingWav(recording.getChunks());

    const parsed = parsePcm16Wav(wav.buffer as ArrayBuffer);
    expect(parsed?.sampleRate).toBe(16000);
    expect(Array.from(parsed?.samples ?? [])).toEqual([1, -2, 3, 400, -500]);
    expect(wav.byteLength).toBe(44 + 5 * 2);
    // Retry still has the whole recording.
    expect(recording.getChunks()).toEqual([pcmChunk([1, -2, 3]), pcmChunk([400, -500])]);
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
