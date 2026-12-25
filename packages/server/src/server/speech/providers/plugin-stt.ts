import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { PluginSttProvider } from "../../plugins/index.js";
import type { SpeechToTextProvider } from "../speech-provider.js";

export function createPluginSttProvider(
  id: string,
  resolve: () => { provider: PluginSttProvider; language?: string } | undefined,
): SpeechToTextProvider {
  return {
    id,
    createSession({ prompt }) {
      const selected = resolve();
      if (!selected) throw new Error(`STT provider unavailable: ${id}`);
      const { provider, language } = selected;
      const events = new EventEmitter();
      const controller = new AbortController();
      const { signal } = controller;
      let chunks: Buffer[] = [];
      let previousSegmentId: string | null = null;

      async function transcribe(segmentId: string, audio: Buffer) {
        try {
          // Check the selection here. The captured provider checks its own registration on send.
          if (!resolve()) throw new Error(`STT provider unavailable: ${id}`);
          const transcript = audio.length
            ? await provider.transcribe(audio, { language, prompt, signal })
            : "";
          if (!signal.aborted)
            events.emit("transcript", { segmentId, transcript, isFinal: true, language });
        } catch (error) {
          if (!signal.aborted) events.emit("error", error);
        }
      }

      return {
        requiredSampleRate: provider.sampleRate,
        async connect() {},
        appendPcm16(chunk) {
          chunks.push(chunk);
        },
        commit() {
          const segmentId = randomUUID();
          const audio = Buffer.concat(chunks);
          chunks = [];
          events.emit("committed", { segmentId, previousSegmentId });
          previousSegmentId = segmentId;
          void transcribe(segmentId, audio);
        },
        clear() {
          // The host can discard a silent tail while an earlier segment is still in flight.
          chunks = [];
        },
        close() {
          controller.abort();
          chunks = [];
        },
        on: events.on.bind(events),
      };
    },
  };
}
