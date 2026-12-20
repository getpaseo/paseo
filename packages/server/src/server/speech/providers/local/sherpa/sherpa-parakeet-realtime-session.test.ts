import { EventEmitter, once } from "node:events";
import { describe, expect, it, vi } from "vitest";

import { SherpaParakeetRealtimeTranscriptionSession } from "./sherpa-parakeet-realtime-session.js";
import pino from "pino";
import { getLocalSttEngine } from "./model-catalog.js";
import { SherpaOfflineRecognizerEngine } from "./sherpa-offline-recognizer.js";

function pcm16(value: number): Buffer {
  const samples = new Int16Array([value]);
  return Buffer.from(samples.buffer);
}

function createEngine(
  onDecode = () => {},
  setOption?: (key: string, value: string) => void,
): SherpaOfflineRecognizerEngine {
  class OfflineRecognizer {
    createStream() {
      return {
        samples: new Float32Array(0) as Float32Array,
        setOption,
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
      engine: getLocalSttEngine(setOption ? "cohere-transcribe-int8" : "parakeet-tdt-0.6b-v2-int8"),
      fileExists: () => true,
      loadNative: () => ({ OfflineRecognizer }),
    },
    pino({ level: "silent" }),
  );
}

describe("SherpaParakeetRealtimeTranscriptionSession", () => {
  it("only decodes Cohere segments containing speech and keeps the language for partials and finals", async () => {
    const decode = vi.fn();
    const setOption = vi.fn();
    const detector = Object.assign(new EventEmitter(), {
      requiredSampleRate: 16000,
      connect: async () => {},
      appendPcm16: vi.fn(),
      reset: vi.fn(),
      flush: vi.fn(),
      close: vi.fn(),
    });
    const session = new SherpaParakeetRealtimeTranscriptionSession({
      engine: createEngine(decode, setOption),
      language: "es",
      detector,
    });
    await session.connect();
    const partial = once(session, "transcript");
    detector.appendPcm16.mockImplementationOnce(() => detector.emit("speech_started"));
    session.appendPcm16(pcm16(240));
    expect(await partial).toMatchObject([{ isFinal: false }]);
    const final = once(session, "transcript");
    session.commit();
    expect(await final).toMatchObject([{ isFinal: true }]);
    expect(setOption.mock.calls).toEqual([
      ["language", "es"],
      ["language", "es"],
    ]);

    const silent = once(session, "transcript");
    session.appendPcm16(pcm16(1500));
    session.appendPcm16(Buffer.alloc(64000));
    session.commit();
    expect(await silent).toMatchObject([{ transcript: "", isFinal: true }]);
    expect(decode).toHaveBeenCalledTimes(2);
    expect(detector.reset).toHaveBeenCalledTimes(2);
    session.close();
    expect(detector.close).toHaveBeenCalledOnce();
  });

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
