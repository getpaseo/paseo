import { describe, expect, it } from "vitest";

import {
  buildDictationRecordingWav,
  buildDictationRecordingWavParts,
  buildPcm16WavHeader,
  dictationRecordingFileName,
  LocalAudioRecording,
  parseDictationPcmSampleRate,
} from "@/dictation";
import { parsePcm16Wav } from "@/utils/pcm16-wav";

function pcmChunk(samples: number[]): Uint8Array {
  return new Uint8Array(new Int16Array(samples).buffer);
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

describe("parseDictationPcmSampleRate", () => {
  it("extracts sample rate from PCM format strings and falls back to 16000 Hz", () => {
    expect(parseDictationPcmSampleRate("audio/pcm;rate=16000;bits=16")).toBe(16000);
    expect(parseDictationPcmSampleRate("audio/pcm;rate=24000;bits=16")).toBe(24000);
    expect(parseDictationPcmSampleRate("audio/pcm; bits=16; rate=48000")).toBe(48000);
    expect(parseDictationPcmSampleRate("audio/pcm;bits=16")).toBe(16000);
    expect(parseDictationPcmSampleRate("audio/pcm;rate=0")).toBe(16000);
    expect(parseDictationPcmSampleRate(undefined)).toBe(16000);
  });
});

describe("buildDictationRecordingWavParts", () => {
  it("prepends a 44-byte RIFF/WAVE header without copying the recorded PCM chunks", () => {
    const recording = new LocalAudioRecording();
    recording.start();
    recording.append(pcmChunk([1, -2, 3]));
    recording.append(pcmChunk([400, -500]));
    recording.stopAndSeal();

    const chunks = recording.getChunks();
    const parts = buildDictationRecordingWavParts(chunks, recording.format);

    expect(parts).toHaveLength(3);
    expect(parts[0].byteLength).toBe(44);
    // Zero-copy: the original chunk references are reused directly.
    expect(parts[1]).toBe(chunks[0]);
    expect(parts[2]).toBe(chunks[1]);

    const assembled = concatBytes(parts);
    const parsed = parsePcm16Wav(assembled.buffer as ArrayBuffer);
    expect(parsed?.sampleRate).toBe(16000);
    expect(Array.from(parsed?.samples ?? [])).toEqual([1, -2, 3, 400, -500]);
    expect(assembled.byteLength).toBe(44 + 5 * 2);

    // Retry still has the exact same recording chunks intact.
    expect(recording.getChunks()).toEqual([pcmChunk([1, -2, 3]), pcmChunk([400, -500])]);
  });

  it("derives the WAV sample rate from the recording format", () => {
    const recording = new LocalAudioRecording({ format: "audio/pcm;rate=24000;bits=16" });
    recording.start();
    recording.append(pcmChunk([10, -20]));
    recording.stopAndSeal();

    const wav = buildDictationRecordingWav(recording.getChunks(), recording.format);
    const parsed = parsePcm16Wav(wav.buffer as ArrayBuffer);
    expect(parsed?.sampleRate).toBe(24000);
    expect(Array.from(parsed?.samples ?? [])).toEqual([10, -20]);
  });

  it("writes a valid empty 44-byte WAV header when nothing was recorded", () => {
    const header = buildPcm16WavHeader(0);
    const wav = buildDictationRecordingWav([]);
    const view = new DataView(wav.buffer);

    expect(header).toEqual(wav);
    expect(wav.byteLength).toBe(44);
    expect(String.fromCharCode(...wav.subarray(0, 4))).toBe("RIFF");
    expect(String.fromCharCode(...wav.subarray(8, 12))).toBe("WAVE");
    expect(view.getUint32(4, true)).toBe(36);
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint32(28, true)).toBe(32000);
    expect(view.getUint16(32, true)).toBe(2);
    expect(view.getUint16(34, true)).toBe(16);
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
