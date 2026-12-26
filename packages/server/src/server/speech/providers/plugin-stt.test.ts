import pino from "pino";
import { expect, it } from "vitest";
import { createPluginSttProvider } from "./plugin-stt.js";
import type { StreamingTranscriptionEvent } from "../speech-provider.js";

const logger = pino({ level: "silent" });

it("keeps recording into the next segment while a plugin is transcribing", async () => {
  const first = Promise.withResolvers<void>();
  const selected = {
    language: "en",
    provider: {
      id: "asr",
      name: "ASR",
      sampleRate: 16000,
      async transcribe(pcm: Uint8Array, { language }: { language?: string }) {
        if (pcm[0] === 1) await first.promise;
        return language + ":" + pcm.join(",");
      },
    },
  };
  const provider = createPluginSttProvider("plugin:example/asr", () => selected);
  const session = provider.createSession({ logger, language: "en" });
  const committed: string[] = [];
  const transcripts = new Map<string, string>();
  session.on("committed", ({ segmentId }) => committed.push(segmentId));
  session.on("transcript", (event: StreamingTranscriptionEvent) => {
    if (event.isFinal) transcripts.set(event.segmentId, event.transcript);
  });
  await session.connect();
  expect(session.requiredSampleRate).toBe(16000);
  session.appendPcm16(Buffer.from([1, 0]));
  session.appendPcm16(Buffer.from([2, 0]));
  session.commit();
  session.appendPcm16(Buffer.from([3, 0]));
  first.resolve();
  await expect.poll(() => transcripts.size, { timeout: 10_000 }).toBe(1);
  session.commit();
  await expect
    .poll(() => committed.map((id) => transcripts.get(id)), { timeout: 10_000 })
    .toEqual(["en:1,0,2,0", "en:3,0"]);
  session.close();
});

it("aborts the plugin request and drops late text on close", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const pending = Promise.withResolvers<string>();
  const selected = {
    provider: {
      id: "asr",
      name: "ASR",
      sampleRate: 16000,
      transcribe(_pcm: Uint8Array, { signal }: { signal: AbortSignal }) {
        started.resolve(signal);
        return pending.promise;
      },
    },
  };
  const provider = createPluginSttProvider("plugin:example/asr", () => selected);
  const session = provider.createSession({ logger });
  const events: unknown[] = [];
  session.on("transcript", (event) => events.push(event));
  session.on("error", (error) => events.push(error));
  await session.connect();
  session.appendPcm16(Buffer.from([1, 0]));
  session.commit();
  const signal = await started.promise;
  session.close();
  expect(signal.aborted).toBe(true);
  pending.resolve("late");
  await new Promise((resolve) => setImmediate(resolve));
  expect(events).toEqual([]);
});
