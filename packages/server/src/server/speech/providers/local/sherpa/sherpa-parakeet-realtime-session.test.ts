import { describe, expect, it, vi } from "vitest";

import { SherpaParakeetRealtimeTranscriptionSession } from "./sherpa-parakeet-realtime-session.js";
import { SherpaOnnxParakeetSTT } from "./sherpa-parakeet-stt.js";
import pino from "pino";
import { SHERPA_ONNX_MODEL_CATALOG, type SttEngine } from "./model-catalog.js";
import { SherpaOfflineRecognizerEngine } from "./sherpa-offline-recognizer.js";

function pcm16(value: number): Buffer {
  const samples = new Int16Array([value]);
  return Buffer.from(samples.buffer);
}

function pcm16Repeated(sampleCount: number, value = 12000): Buffer {
  const samples = new Int16Array(sampleCount);
  samples.fill(value);
  return Buffer.from(samples.buffer);
}

function createEngine(
  onDecode: (stream: { samples: Float32Array }) => void = () => {},
  engine: SttEngine = SHERPA_ONNX_MODEL_CATALOG["parakeet-tdt-0.6b-v2-int8"].engine,
): SherpaOfflineRecognizerEngine {
  class OfflineRecognizer {
    createStream() {
      return {
        samples: new Float32Array(0) as Float32Array,
        acceptWaveform({ samples }: { samples: Float32Array }) {
          this.samples = samples;
        },
      };
    }
    decode = onDecode;
    getResult(stream: { samples: Float32Array }) {
      return {
        text: Math.abs(stream.samples[0] ?? 0) > 0.4 ? "second" : "first",
      };
    }
  }
  return new SherpaOfflineRecognizerEngine(
    {
      modelDir: "models",
      engine,
      fileExists: () => true,
      loadNative: () => ({ OfflineRecognizer }),
    },
    pino({ level: "silent" }),
  );
}

describe("SherpaParakeetRealtimeTranscriptionSession", () => {
  it("waits a full partial decode interval after a final decode", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      let decodes = 0;
      const session = new SherpaParakeetRealtimeTranscriptionSession({
        engine: createEngine(() => {
          decodes += 1;
        }),
        minDecodeIntervalMs: 350,
      });
      const partial = Promise.withResolvers<void>();
      const final = Promise.withResolvers<void>();
      session.on("transcript", ({ isFinal }) => (isFinal ? final : partial).resolve());
      await session.connect();
      session.appendPcm16(pcm16(24000));
      await partial.promise;
      vi.setSystemTime(Date.now() + 400);
      session.commit();
      await final.promise;
      session.appendPcm16(pcm16(24000));
      expect(decodes).toBe(2);
      vi.setSystemTime(Date.now() + 349);
      session.appendPcm16(pcm16(24000));
      expect(decodes).toBe(2);
      vi.setSystemTime(Date.now() + 1);
      session.appendPcm16(pcm16(24000));
      expect(decodes).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("discards a partial decode that finishes after commit", async () => {
    const session = new SherpaParakeetRealtimeTranscriptionSession({
      engine: createEngine(),
      minDecodeIntervalMs: 0,
    });
    const finals: boolean[] = [];
    session.on("transcript", ({ isFinal }) => finals.push(isFinal));
    await session.connect();
    session.appendPcm16(pcm16(24000));
    session.commit();
    await expect.poll(() => finals.includes(true), { timeout: 10_000 }).toBe(true);
    expect(finals).toEqual([true]);
  });

  it("keeps audio appended after commit for the next segment", async () => {
    const session = new SherpaParakeetRealtimeTranscriptionSession({
      engine: createEngine(),
      minDecodeIntervalMs: Number.MAX_SAFE_INTEGER,
    });
    const transcripts: Array<{ transcript: string; isFinal: boolean }> = [];
    const isFinalTranscript = (event: { isFinal: boolean }) => event.isFinal;
    session.on("transcript", ({ transcript, isFinal }) =>
      transcripts.push({ transcript, isFinal }),
    );

    await session.connect();
    session.appendPcm16(pcm16(0));
    session.commit();
    session.appendPcm16(pcm16(24000));

    await expect
      .poll(() => transcripts.filter(isFinalTranscript).length, { timeout: 10_000 })
      .toBe(1);

    session.commit();

    await expect
      .poll(() => transcripts.filter(isFinalTranscript).length, { timeout: 10_000 })
      .toBe(2);

    expect(transcripts).toEqual([
      { transcript: "first", isFinal: true },
      { transcript: "second", isFinal: true },
    ]);
  });

  it("buffers short Dolphin chunks until the buffer reaches a safe decode length", async () => {
    const decodedLengths: number[] = [];
    const dolphinEngine = createEngine((stream) => {
      if (stream.samples.length < 1040) {
        throw new Error(`Invalid input shape for ${stream.samples.length} samples`);
      }
      decodedLengths.push(stream.samples.length);
    }, SHERPA_ONNX_MODEL_CATALOG["dolphin-base-int8"].engine);

    const session = new SherpaParakeetRealtimeTranscriptionSession({
      engine: dolphinEngine,
      minDecodeIntervalMs: 350,
    });
    const errors: Error[] = [];
    const partials: string[] = [];
    session.on("error", (err) => errors.push(err));
    session.on("transcript", ({ transcript, isFinal }) => {
      if (!isFinal) partials.push(transcript);
    });

    await session.connect();
    // 30 ms (480 samples) and 60 ms (960 samples) at 16 kHz must stay buffered without decoding.
    session.appendPcm16(pcm16Repeated(480));
    session.appendPcm16(pcm16Repeated(480));
    await Promise.resolve();
    expect(errors).toEqual([]);
    expect(decodedLengths).toEqual([]);
    expect(partials).toEqual([]);

    // Adding a third 30 ms chunk reaches 90 ms (1440 samples) and decodes immediately.
    session.appendPcm16(pcm16Repeated(480));
    await expect.poll(() => partials.length, { timeout: 10_000 }).toBe(1);
    expect(errors).toEqual([]);
    expect(decodedLengths).toEqual([1440]);
  });

  it("pads a short final Dolphin clip on commit and offline transcription without crashing", async () => {
    const decodedLengths: number[] = [];
    const dolphinEngine = createEngine((stream) => {
      if (stream.samples.length < 1040) {
        throw new Error(`Invalid input shape for ${stream.samples.length} samples`);
      }
      decodedLengths.push(stream.samples.length);
    }, SHERPA_ONNX_MODEL_CATALOG["dolphin-base-int8"].engine);

    const session = new SherpaParakeetRealtimeTranscriptionSession({
      engine: dolphinEngine,
      minDecodeIntervalMs: 350,
    });
    const errors: Error[] = [];
    const finals: string[] = [];
    session.on("error", (err) => errors.push(err));
    session.on("transcript", ({ transcript, isFinal }) => {
      if (isFinal) finals.push(transcript);
    });

    await session.connect();
    session.appendPcm16(pcm16Repeated(480));
    session.commit();

    await expect.poll(() => finals.length, { timeout: 10_000 }).toBe(1);
    expect(errors).toEqual([]);
    expect(decodedLengths).toEqual([1280]);

    const stt = new SherpaOnnxParakeetSTT({ engine: dolphinEngine }, pino({ level: "silent" }));
    const result = await stt.transcribeAudio(pcm16Repeated(480), "audio/pcm;rate=16000");
    expect(result.text).toBe("second");
    expect(decodedLengths).toEqual([1280, 1280]);

    // Resampled input rates scale the minimum sample count proportionally (80 ms at 48 kHz = 3840).
    const resampled = await stt.transcribeAudio(pcm16Repeated(480), "audio/pcm;rate=48000");
    expect(resampled.text).toBe("second");
    expect(decodedLengths).toEqual([1280, 1280, 1280]);

    const directStream = dolphinEngine.createStream();
    dolphinEngine.acceptWaveform(directStream, 48000, new Float32Array(480));
    dolphinEngine.recognizer.decode(directStream);
    expect(decodedLengths).toEqual([1280, 1280, 1280, 3840]);
  });
});
