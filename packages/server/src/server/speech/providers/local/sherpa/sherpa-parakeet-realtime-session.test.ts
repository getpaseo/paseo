import pino from "pino";
import { SHERPA_ONNX_MODEL_CATALOG } from "./model-catalog.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { pcm16lePeakAbs, pcm16leToFloat32 } from "../../../audio.js";
import { SherpaOfflineRecognizerEngine } from "./sherpa-offline-recognizer.js";
import { SherpaParakeetRealtimeTranscriptionSession } from "./sherpa-parakeet-realtime-session.js";

function computeExpectedSamples(pcm: Buffer): Float32Array {
  const peak = pcm16lePeakAbs(pcm);
  const peakFloat = peak / 32768.0;
  const targetPeak = 0.6;
  const maxGain = 50;
  const gain =
    peakFloat > 0 && peakFloat < targetPeak ? Math.min(maxGain, targetPeak / peakFloat) : 1;
  return pcm16leToFloat32(pcm, gain);
}

function expectFloat32Equal(actual: Float32Array, expected: Float32Array): void {
  expect(actual.length).toBe(expected.length);
  const actualBytes = Buffer.from(actual.buffer, actual.byteOffset, actual.byteLength);
  const expectedBytes = Buffer.from(expected.buffer, expected.byteOffset, expected.byteLength);
  expect(actualBytes.equals(expectedBytes)).toBe(true);
}

function createFakeEngine() {
  const waveforms: Float32Array[] = [];
  let decodeCount = 0;

  const engine = {
    sampleRate: 16000,
    createStream: () => ({ free: vi.fn() }),
    acceptWaveform: (_stream: unknown, _sampleRate: number, samples: Float32Array) => {
      waveforms.push(new Float32Array(samples));
    },
    recognizer: {
      decode: () => {
        decodeCount += 1;
      },
      getResult: () => ({ text: `decode-${decodeCount}` }),
    },
  } as unknown as SherpaOfflineRecognizerEngine;

  return { engine, waveforms, getDecodeCount: () => decodeCount };
}

function makeChunk(index: number, bytes = 640): Buffer {
  const buf = Buffer.allocUnsafe(bytes);
  for (let offset = 0; offset < bytes; offset += 2) {
    const sample = (((index * 131 + offset * 17) % 20000) - 10000) | 0;
    buf.writeInt16LE(sample, offset);
  }
  return buf;
}

describe("SherpaParakeetRealtimeTranscriptionSession", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("coalesces chunks across throttled decodes and commit with identical waveform samples across 4,000 chunks", async () => {
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    const { engine, waveforms } = createFakeEngine();
    const session = new SherpaParakeetRealtimeTranscriptionSession({
      engine,
      minDecodeIntervalMs: 350,
    });

    const transcripts: Array<{ transcript: string; isFinal: boolean }> = [];
    session.on("transcript", (event) => transcripts.push(event));

    await session.connect();

    const allChunks: Buffer[] = [];
    // First chunk triggers initial decode (lastDecodeAt starts at 0)
    const first = makeChunk(0);
    allChunks.push(first);
    session.appendPcm16(first);
    await Promise.resolve();
    expect(waveforms).toHaveLength(1);
    expect(waveforms[0]).toEqual(computeExpectedSamples(first));

    // Append 1,999 chunks within throttle window (with empty chunks interleaved): no decode yet
    for (let i = 1; i < 2000; i++) {
      if (i % 50 === 0) {
        session.appendPcm16(Buffer.alloc(0));
      }
      const chunk = makeChunk(i);
      allChunks.push(chunk);
      session.appendPcm16(chunk);
    }
    expect(waveforms).toHaveLength(1);

    // Advance past minDecodeIntervalMs -> throttled decode coalesces [first, ...1999 chunks] and retains [coalesced]
    now += 400;
    const mid = makeChunk(2000);
    allChunks.push(mid);
    session.appendPcm16(mid);
    await Promise.resolve();
    expect(waveforms).toHaveLength(2);
    expectFloat32Equal(waveforms[1], computeExpectedSamples(Buffer.concat(allChunks)));

    // Append remaining 1,999 chunks (total 4,000 non-empty chunks) within throttle window
    for (let i = 2001; i < 4000; i++) {
      const chunk = makeChunk(i);
      allChunks.push(chunk);
      session.appendPcm16(chunk);
    }
    expect(waveforms).toHaveLength(2);

    // Commit forces final decode of all 4,000 chunks and resets buffers
    const committed = new Promise<void>((resolve) => {
      session.once("committed", () => resolve());
    });
    session.commit();
    await committed;

    expect(waveforms).toHaveLength(3);
    expectFloat32Equal(waveforms[2], computeExpectedSamples(Buffer.concat(allChunks)));
    expect(transcripts.at(-1)).toEqual(
      expect.objectContaining({ transcript: "decode-3", isFinal: true }),
    );

    // Next segment starts clean
    const nextChunk = makeChunk(9999);
    now += 400;
    session.appendPcm16(nextChunk);
    await Promise.resolve();
    expect(waveforms).toHaveLength(4);
    expect(waveforms[3]).toEqual(computeExpectedSamples(nextChunk));
  });

  it("handles empty chunks, clear, close, and disconnected errors", async () => {
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    const { engine, waveforms } = createFakeEngine();
    const session = new SherpaParakeetRealtimeTranscriptionSession({
      engine,
      minDecodeIntervalMs: 350,
    });

    const errors: Error[] = [];
    session.on("error", (err) => errors.push(err));

    session.appendPcm16(makeChunk(0));
    session.commit();
    expect(errors).toHaveLength(2);

    await session.connect();

    // Empty-only chunks do not invoke recognizer
    session.appendPcm16(Buffer.alloc(0));
    await Promise.resolve();
    expect(waveforms).toHaveLength(0);

    // clear() drops buffered chunks before commit
    now += 400;
    session.appendPcm16(makeChunk(1));
    await Promise.resolve();
    expect(waveforms).toHaveLength(1);

    session.clear();
    const committed = new Promise<void>((resolve) => {
      session.once("committed", () => resolve());
    });
    session.commit();
    await committed;
    // Empty commit does not decode any waveform
    expect(waveforms).toHaveLength(1);

    // close() clears state and subsequent calls emit error
    now += 400;
    session.appendPcm16(makeChunk(2));
    session.close();
    session.appendPcm16(makeChunk(3));
    session.commit();
    expect(errors).toHaveLength(4);
  });
});

function pcm16(value: number): Buffer {
  const samples = new Int16Array([value]);
  return Buffer.from(samples.buffer);
}

function createEngine(onDecode = () => {}): SherpaOfflineRecognizerEngine {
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
      engine: SHERPA_ONNX_MODEL_CATALOG["parakeet-tdt-0.6b-v2-int8"].engine,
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
});
