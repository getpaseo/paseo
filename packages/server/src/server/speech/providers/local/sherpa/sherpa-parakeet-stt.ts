import { EventEmitter } from "node:events";
import { v4 as uuidv4 } from "uuid";
import type pino from "pino";

import type {
  SpeechToTextProvider,
  StreamingTranscriptionSession,
  TranscriptionResult,
} from "../../../speech-provider.js";
import { Pcm16MonoResampler } from "../../../../agent/pcm16-resampler.js";
import {
  DEFAULT_SILENCE_PEAK_THRESHOLD,
  computePeakGain,
  decodePcm16AudioInput,
  pcm16lePeakAbs,
  pcm16leToFloat32,
} from "../../../audio.js";
import { LOCAL_STT_AUTO_COMMIT_SECONDS } from "../config.js";
import { SherpaOfflineRecognizerEngine } from "./sherpa-offline-recognizer.js";

export type SherpaParakeetEngine = Pick<
  SherpaOfflineRecognizerEngine,
  "sampleRate" | "createStream" | "acceptWaveform" | "recognizer"
>;

export interface SherpaParakeetSttConfig {
  engine: SherpaParakeetEngine;
  silencePeakThreshold?: number;
}

export class SherpaOnnxParakeetSTT implements SpeechToTextProvider {
  private readonly engine: SherpaParakeetEngine;
  private readonly silencePeakThreshold: number;
  private readonly logger: pino.Logger;
  public readonly id = "local" as const;

  constructor(config: SherpaParakeetSttConfig, logger: pino.Logger) {
    this.engine = config.engine;
    this.silencePeakThreshold = config.silencePeakThreshold ?? DEFAULT_SILENCE_PEAK_THRESHOLD;
    this.logger = logger.child({ module: "speech", provider: "local", component: "parakeet-stt" });
  }

  public createSession(params: {
    logger: pino.Logger;
    language?: string;
    prompt?: string;
  }): StreamingTranscriptionSession {
    const emitter = new EventEmitter();
    const logger = params.logger.child({ provider: "local", component: "parakeet-stt-session" });
    const requiredSampleRate = this.engine.sampleRate;
    let connected = false;
    let segmentId = uuidv4();
    let previousSegmentId: string | null = null;
    let pcmChunks: Buffer[] = [];

    return {
      requiredSampleRate,
      preferredAutoCommitSeconds: LOCAL_STT_AUTO_COMMIT_SECONDS,
      async connect() {
        connected = true;
      },
      appendPcm16(chunk: Buffer) {
        if (!connected) {
          emitter.emit("error", new Error("STT session not connected"));
          return;
        }
        if (chunk.length > 0) {
          pcmChunks.push(chunk);
        }
      },
      commit: () => {
        if (!connected) {
          emitter.emit("error", new Error("STT session not connected"));
          return;
        }

        const committedId = segmentId;
        const prev = previousSegmentId;
        let committedPcm16: Buffer;
        if (pcmChunks.length === 0) {
          committedPcm16 = Buffer.alloc(0);
        } else if (pcmChunks.length === 1) {
          committedPcm16 = pcmChunks[0];
        } else {
          committedPcm16 = Buffer.concat(pcmChunks);
        }
        previousSegmentId = committedId;
        segmentId = uuidv4();
        pcmChunks = [];
        emitter.emit("committed", { segmentId: committedId, previousSegmentId: prev });

        void (async () => {
          try {
            const rt = await this.transcribeAudio(
              committedPcm16,
              `audio/pcm;rate=${requiredSampleRate}`,
            );
            if (!connected) {
              return;
            }
            emitter.emit("transcript", {
              segmentId: committedId,
              transcript: rt.text,
              isFinal: true,
              language: rt.language,
              logprobs: rt.logprobs,
              avgLogprob: rt.avgLogprob,
              isLowConfidence: rt.isLowConfidence,
            });
          } catch (err) {
            if (!connected) {
              return;
            }
            emitter.emit("error", err);
          } finally {
            logger.debug({ bytes: committedPcm16.length }, "Parakeet session reset");
          }
        })();
      },
      clear() {
        pcmChunks = [];
        segmentId = uuidv4();
      },
      close() {
        connected = false;
        pcmChunks = [];
      },
      on(event: "committed" | "transcript" | "error", handler: (payload: never) => void) {
        emitter.on(event, handler as (...args: unknown[]) => void);
        return undefined;
      },
    };
  }

  public async transcribeAudio(audioBuffer: Buffer, format: string): Promise<TranscriptionResult> {
    const start = Date.now();
    let { sampleRate: inputRate, pcm16 } = decodePcm16AudioInput(
      audioBuffer,
      format,
      this.engine.sampleRate,
    );

    if (pcm16.length === 0) {
      return { text: "", duration: Date.now() - start, isLowConfidence: true };
    }

    const peak = pcm16lePeakAbs(pcm16);
    if (peak < this.silencePeakThreshold) {
      return { text: "", duration: Date.now() - start, isLowConfidence: true };
    }

    let pcmForModel = pcm16;
    if (inputRate !== this.engine.sampleRate) {
      const resampler = new Pcm16MonoResampler({ inputRate, outputRate: this.engine.sampleRate });
      pcmForModel = resampler.processChunk(pcm16);
      inputRate = this.engine.sampleRate;
    }

    const gain = computePeakGain(pcmForModel, {
      silencePeakThreshold: this.silencePeakThreshold,
    });

    const stream = this.engine.createStream();
    try {
      const floatSamples = pcm16leToFloat32(pcmForModel, gain);
      this.engine.acceptWaveform(stream, inputRate, floatSamples);
      this.engine.recognizer.decode(stream);
      const result = this.engine.recognizer.getResult(stream);
      const text = String(
        (typeof result === "object" && result && "text" in result ? result.text : undefined) ??
          result ??
          "",
      ).trim();
      const duration = Date.now() - start;
      this.logger.debug({ duration, textLength: text.length }, "Parakeet transcription complete");
      return { text, duration, ...(text.length === 0 ? { isLowConfidence: true } : {}) };
    } finally {
      try {
        stream.free?.();
      } catch {
        // ignore
      }
    }
  }
}
