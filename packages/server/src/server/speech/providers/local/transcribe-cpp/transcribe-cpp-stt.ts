import { EventEmitter } from "node:events";
import { access } from "node:fs/promises";
import path from "node:path";
import { v4 as uuidv4 } from "uuid";
import type pino from "pino";
import type { LocalSpeechDevice } from "@getpaseo/protocol/speech/rpc-schemas";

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

export interface TranscribeCppSttConfig {
  modelPath: string;
  device?: LocalSpeechDevice;
  silencePeakThreshold?: number;
  language?: string;
  /** Replaces the native binding in tests. */
  loadBinding?: () => Promise<TranscribeCppBinding>;
}

export interface TranscribeCppBinding {
  getAvailableBackendsAsync(): Promise<{ deviceType: string }[]>;
  TranscribeModel: {
    load(path: string, options: Record<string, unknown>): Promise<TranscribeCppLoadedModel>;
  };
}

interface TranscribeCppLoadedModel {
  transcribe(
    pcm: Float32Array,
    options?: { language?: string },
  ): Promise<{ text: string; language?: string }>;
  dispose(): void;
}

const SAMPLE_RATE = 16000;

function normalizeLanguage(language: string | undefined): string | undefined {
  const trimmed = language?.trim();
  if (!trimmed || trimmed.toLowerCase() === "auto") {
    return undefined;
  }
  return trimmed.split(/[-_]/)[0]?.toLowerCase() || undefined;
}

async function loadTranscribeCppModel(
  modelPath: string,
  device: LocalSpeechDevice,
  logger: pino.Logger,
  loadBinding: () => Promise<TranscribeCppBinding>,
): Promise<TranscribeCppLoadedModel> {
  await access(modelPath).catch(() => {
    throw new Error(`Missing transcribe.cpp GGUF model file: ${path.basename(modelPath)}`);
  });
  const mod = await loadBinding();
  let loadOptions: Record<string, unknown> = {};

  if (device === "cpu") {
    loadOptions = { backend: "cpu" };
  } else if (device === "gpu") {
    const devices = await mod.getAvailableBackendsAsync();
    const gpu =
      devices.find((d) => d.deviceType === "gpu") ?? devices.find((d) => d.deviceType === "igpu");
    if (gpu) {
      loadOptions = { device: gpu };
    } else {
      logger.warn("No GPU backend reported by transcribe.cpp; falling back to auto");
      loadOptions = { backend: "auto" };
    }
  } else {
    loadOptions = { backend: "auto" };
  }

  const model = await mod.TranscribeModel.load(modelPath, loadOptions);
  logger.info(
    {
      modelPath: path.basename(modelPath),
      device,
      loadOptions: device === "gpu" ? "gpu" : loadOptions.backend,
    },
    "transcribe.cpp model initialized",
  );
  return model;
}

function joinChunks(chunks: Buffer[], length: number): Buffer {
  if (length === 0) return Buffer.alloc(0);
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, length);
}

export class TranscribeCppSTT implements SpeechToTextProvider {
  public readonly id = "local" as const;
  private readonly modelPath: string;
  private readonly device: LocalSpeechDevice;
  private readonly silencePeakThreshold: number;
  private readonly defaultLanguage?: string;
  private readonly logger: pino.Logger;
  private readonly loadBinding: () => Promise<TranscribeCppBinding>;
  private modelPromise: Promise<TranscribeCppLoadedModel> | null = null;
  private loadedModel: TranscribeCppLoadedModel | null = null;

  constructor(config: TranscribeCppSttConfig, logger: pino.Logger) {
    this.modelPath = config.modelPath;
    this.device = config.device ?? "auto";
    this.silencePeakThreshold = config.silencePeakThreshold ?? DEFAULT_SILENCE_PEAK_THRESHOLD;
    this.defaultLanguage = config.language;
    this.loadBinding =
      config.loadBinding ??
      (async () => (await import("transcribe-cpp")) as unknown as TranscribeCppBinding);
    this.logger = logger.child({
      module: "speech",
      provider: "local",
      component: "transcribe-cpp-stt",
    });
  }

  private getModel(): Promise<TranscribeCppLoadedModel> {
    if (!this.modelPromise) {
      this.modelPromise = loadTranscribeCppModel(
        this.modelPath,
        this.device,
        this.logger,
        this.loadBinding,
      )
        .then((model) => {
          this.loadedModel = model;
          return model;
        })
        .catch((err) => {
          this.modelPromise = null;
          throw err;
        });
    }
    return this.modelPromise;
  }

  public createSession(params: {
    logger: pino.Logger;
    language?: string;
    prompt?: string;
  }): StreamingTranscriptionSession {
    const emitter = new EventEmitter();
    const logger = params.logger.child({ provider: "local", component: "transcribe-cpp-session" });
    let connected = false;
    let segmentId = uuidv4();
    let previousSegmentId: string | null = null;
    const pcmChunks: Buffer[] = [];
    let pcmByteLength = 0;
    const sessionLanguage = params.language ?? this.defaultLanguage;

    const ensureModel = () => this.getModel();

    return {
      requiredSampleRate: SAMPLE_RATE,
      preferredAutoCommitSeconds: LOCAL_STT_AUTO_COMMIT_SECONDS,
      async connect() {
        await ensureModel();
        connected = true;
      },
      appendPcm16(chunk: Buffer) {
        if (!connected) {
          emitter.emit("error", new Error("STT session not connected"));
          return;
        }
        if (chunk.length > 0) {
          pcmChunks.push(chunk);
          pcmByteLength += chunk.length;
        }
      },
      commit: () => {
        if (!connected) {
          emitter.emit("error", new Error("STT session not connected"));
          return;
        }
        const committedId = segmentId;
        const prev = previousSegmentId;
        const committedPcm16 = joinChunks(pcmChunks, pcmByteLength);
        previousSegmentId = committedId;
        segmentId = uuidv4();
        pcmChunks.length = 0;
        pcmByteLength = 0;
        emitter.emit("committed", { segmentId: committedId, previousSegmentId: prev });

        void (async () => {
          try {
            const rt = await this.transcribeAudio(
              committedPcm16,
              `audio/pcm;rate=${SAMPLE_RATE}`,
              sessionLanguage,
            );
            if (!connected) return;
            emitter.emit("transcript", {
              segmentId: committedId,
              transcript: rt.text,
              isFinal: true,
              language: rt.language,
              isLowConfidence: rt.isLowConfidence,
            });
          } catch (err) {
            if (!connected) return;
            emitter.emit("error", err);
          } finally {
            logger.debug({ bytes: committedPcm16.length }, "transcribe.cpp session reset");
          }
        })();
      },
      clear() {
        pcmChunks.length = 0;
        pcmByteLength = 0;
        segmentId = uuidv4();
      },
      close() {
        connected = false;
        pcmChunks.length = 0;
        pcmByteLength = 0;
      },
      on(event: "committed" | "transcript" | "error", handler: (payload: never) => void) {
        emitter.on(event, handler as (...args: unknown[]) => void);
        return undefined;
      },
    } as StreamingTranscriptionSession;
  }

  public async transcribeAudio(
    audioBuffer: Buffer,
    format: string,
    language?: string,
  ): Promise<TranscriptionResult> {
    const start = Date.now();
    let { sampleRate: inputRate, pcm16 } = decodePcm16AudioInput(audioBuffer, format, SAMPLE_RATE);

    if (pcm16.length === 0) {
      return { text: "", duration: Date.now() - start, isLowConfidence: true };
    }

    const peak = pcm16lePeakAbs(pcm16);
    if (peak < this.silencePeakThreshold) {
      return { text: "", duration: Date.now() - start, isLowConfidence: true };
    }

    let pcmForModel = pcm16;
    if (inputRate !== SAMPLE_RATE) {
      const resampler = new Pcm16MonoResampler({ inputRate, outputRate: SAMPLE_RATE });
      pcmForModel = resampler.processChunk(pcm16);
    }

    const gain = computePeakGain(pcmForModel, {
      silencePeakThreshold: this.silencePeakThreshold,
    });
    const floatSamples = pcm16leToFloat32(pcmForModel, gain);

    const model = await this.getModel();
    const lang = normalizeLanguage(language ?? this.defaultLanguage);
    const result = await model.transcribe(floatSamples, lang ? { language: lang } : undefined);
    const text = (result.text ?? "").trim();
    const duration = Date.now() - start;
    this.logger.debug(
      { duration, textLength: text.length, language: result.language },
      "transcribe.cpp transcription complete",
    );
    return {
      text,
      duration,
      ...(result.language ? { language: result.language } : {}),
      ...(text.length === 0 ? { isLowConfidence: true } : {}),
    };
  }

  public free(): void {
    try {
      this.loadedModel?.dispose();
    } catch (err) {
      this.logger.warn({ err }, "Failed to dispose transcribe.cpp model");
    }
    this.loadedModel = null;
    this.modelPromise = null;
  }
}
