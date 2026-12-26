import { EventEmitter } from "node:events";
import type pino from "pino";
import { APIConnectionError, APIError, type OpenAI } from "openai";
import type { TranscriptionCreateParamsNonStreaming } from "openai/resources/audio/transcriptions";
import { writeFile, unlink } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";
import { v4 } from "uuid";
import { inferAudioExtension } from "../../../agent/audio-utils.js";
import { normalizePcm16lePeakGain } from "../../audio.js";
import type {
  LogprobToken,
  SpeechToTextProvider,
  StreamingTranscriptionSession,
  TranscriptionResult,
} from "../../speech-provider.js";
import {
  createOpenAiClient,
  isGptTranscribeModel,
  resolveOpenAiClientTarget,
  resolveOpenAiSttModel,
} from "./config.js";

export type { LogprobToken, TranscriptionResult };

export interface STTConfig {
  apiKey?: string;
  baseUrl?: string;
  model?:
    | "gpt-transcribe"
    | "whisper-1"
    | "gpt-4o-transcribe"
    | "gpt-4o-mini-transcribe"
    | (string & {});
  confidenceThreshold?: number; // Default: -3.0
}

type TranscriptionCreateRequest = TranscriptionCreateParamsNonStreaming<"json"> & {
  languages?: string[];
};

function normalizeIso639Language(language: string | undefined): string | undefined {
  if (language === undefined) {
    return undefined;
  }
  const trimmed = language.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "auto") {
    return undefined;
  }
  const primarySubtag = trimmed.split(/[-_]/)[0]?.toLowerCase() ?? "";
  return primarySubtag === "" ? undefined : primarySubtag;
}

function isObject(value: unknown): value is { [key: string]: unknown } {
  return typeof value === "object" && value !== null;
}

function firstLanguageCode(response: unknown): string | undefined {
  if (!isObject(response)) {
    return undefined;
  }
  if (Array.isArray(response.languages) && response.languages.length > 0) {
    const first = response.languages[0];
    if (isObject(first) && typeof first.code === "string" && first.code.trim().length > 0) {
      return first.code;
    }
  }
  if (typeof response.language === "string" && response.language.trim().length > 0) {
    return response.language;
  }
  return undefined;
}

function isLogprobToken(value: unknown): value is LogprobToken {
  if (!isObject(value)) {
    return false;
  }
  if (typeof value.token !== "string") {
    return false;
  }
  if (typeof value.logprob !== "number") {
    return false;
  }
  if (value.bytes === undefined) {
    return true;
  }
  return Array.isArray(value.bytes) && value.bytes.every((entry) => typeof entry === "number");
}

function isLogprobTokenArray(value: unknown): value is LogprobToken[] {
  return Array.isArray(value) && value.every((entry) => isLogprobToken(entry));
}

function isAudioTooShortError(message: string): boolean {
  return /audio file is too short|minimum audio length/i.test(message);
}

const OPENAI_STT_SAMPLE_RATE = 16000;
// 10 min at 16 kHz mono PCM16 is ~19.2 MB (+44 B WAV header), safely under OpenAI's 25 MB limit.
const OPENAI_STT_AUTO_COMMIT_SECONDS = 600;

// The SDK default is a 10 minute timeout with two retries. A dictation or voice turn has long given up by
// then, while the request keeps the connection (and a self-hosted server's decode) busy. One request can
// carry minutes of audio, so it gets a minute plus the length of the recording.
function sttRequestOptions(wavBytes: number) {
  const audioMs = Math.ceil(wavBytes / ((OPENAI_STT_SAMPLE_RATE * 2) / 1000));
  return { timeout: 60_000 + audioMs, maxRetries: 0 };
}

// A speech server that restarts or crashes must not cost the user what was said, so keep asking while
// the audio is still in hand.
const STT_RETRY_WINDOW_MS = 150_000;
const STT_RETRY_FIRST_DELAY_MS = 1_000;
const STT_RETRY_MAX_DELAY_MS = 10_000;

// Unreachable, timed out, overloaded or broken server: worth asking again. A rejected request is not.
function isTransientError(error: unknown): boolean {
  if (error instanceof APIConnectionError) return true;
  if (!(error instanceof APIError)) return false;
  return error.status === 429 || (error.status ?? 0) >= 500;
}

async function retryWhileTransient<T>(request: () => Promise<T>, logger: pino.Logger): Promise<T> {
  const deadline = Date.now() + STT_RETRY_WINDOW_MS;
  let delay = STT_RETRY_FIRST_DELAY_MS;
  for (;;) {
    try {
      return await request();
    } catch (error) {
      if (!isTransientError(error) || Date.now() >= deadline) throw error;
      logger.warn({ err: error, retryInMs: delay }, "Transcription failed, asking again");
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, STT_RETRY_MAX_DELAY_MS);
    }
  }
}

export class OpenAISTT implements SpeechToTextProvider {
  private readonly openaiClient: OpenAI;
  private readonly config: STTConfig;
  private readonly resolvedModel: string;
  private readonly logger: pino.Logger;
  public readonly id = "openai" as const;

  constructor(sttConfig: STTConfig, parentLogger: pino.Logger) {
    this.config = sttConfig;
    this.logger = parentLogger.child({ module: "agent", provider: "openai", component: "stt" });
    const target = resolveOpenAiClientTarget(sttConfig);
    this.resolvedModel = resolveOpenAiSttModel(target.endpointKind, sttConfig.model);
    this.openaiClient = createOpenAiClient(target);
    this.logger.info({ model: this.resolvedModel }, "STT (OpenAI) initialized");
  }

  public createSession(params: {
    logger: pino.Logger;
    language?: string;
    prompt?: string;
  }): StreamingTranscriptionSession {
    const emitter = new EventEmitter();
    const logger = params.logger.child({ provider: "openai", component: "stt-session" });
    const requiredSampleRate = OPENAI_STT_SAMPLE_RATE;

    let connected = false;
    let segmentId = v4();
    let previousSegmentId: string | null = null;
    let pcmChunks: Buffer[] = [];
    const transcribeAudio = this.transcribeAudioInternal.bind(this);

    const convertPCMToWavBuffer = (pcmBuffer: Buffer): Buffer => {
      const headerSize = 44;
      const channels = 1;
      const bitsPerSample = 16;
      const sampleRate = requiredSampleRate;
      const wavBuffer = Buffer.alloc(headerSize + pcmBuffer.length);
      const byteRate = (sampleRate * channels * bitsPerSample) / 8;
      const blockAlign = (channels * bitsPerSample) / 8;

      wavBuffer.write("RIFF", 0);
      wavBuffer.writeUInt32LE(36 + pcmBuffer.length, 4);
      wavBuffer.write("WAVE", 8);
      wavBuffer.write("fmt ", 12);
      wavBuffer.writeUInt32LE(16, 16);
      wavBuffer.writeUInt16LE(1, 20);
      wavBuffer.writeUInt16LE(channels, 22);
      wavBuffer.writeUInt32LE(sampleRate, 24);
      wavBuffer.writeUInt32LE(byteRate, 28);
      wavBuffer.writeUInt16LE(blockAlign, 32);
      wavBuffer.writeUInt16LE(bitsPerSample, 34);
      wavBuffer.write("data", 36);
      wavBuffer.writeUInt32LE(pcmBuffer.length, 40);
      pcmBuffer.copy(wavBuffer, 44);

      return wavBuffer;
    };

    return {
      requiredSampleRate,
      preferredAutoCommitSeconds: OPENAI_STT_AUTO_COMMIT_SECONDS,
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
      commit() {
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
          committedPcm16 = pcmChunks[0]!;
        } else {
          committedPcm16 = Buffer.concat(pcmChunks);
        }
        previousSegmentId = committedId;
        segmentId = v4();
        pcmChunks = [];
        emitter.emit("committed", { segmentId: committedId, previousSegmentId: prev });

        void (async () => {
          try {
            if (committedPcm16.length === 0) {
              emitter.emit("transcript", {
                segmentId: committedId,
                transcript: "",
                isFinal: true,
                language: params.language,
                isLowConfidence: true,
              });
              return;
            }

            const normalizedPcm16 = normalizePcm16lePeakGain(committedPcm16);
            const wav = convertPCMToWavBuffer(normalizedPcm16);
            const result = await transcribeAudio(
              wav,
              "audio/wav",
              params.language,
              logger,
              params.prompt,
            );

            emitter.emit("transcript", {
              segmentId: committedId,
              transcript: result.text,
              isFinal: true,
              language: result.language,
              logprobs: result.logprobs,
              avgLogprob: result.avgLogprob,
              isLowConfidence: result.isLowConfidence,
            });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            if (isAudioTooShortError(message)) {
              logger.debug(
                { segmentId: committedId, bytes: committedPcm16.length, error: message },
                "Ignoring too-short OpenAI audio segment",
              );
              emitter.emit("transcript", {
                segmentId: committedId,
                transcript: "",
                isFinal: true,
                language: params.language,
                isLowConfidence: true,
              });
              return;
            }
            emitter.emit("error", err);
          }
        })();
      },
      clear() {
        pcmChunks = [];
        segmentId = v4();
      },
      close() {
        connected = false;
        pcmChunks = [];
      },
      on(event: string, handler: (...args: never[]) => void) {
        emitter.on(event, handler as (...args: unknown[]) => void);
        return undefined;
      },
    };
  }

  private async transcribeAudioInternal(
    audioBuffer: Buffer,
    format: string,
    language: string | undefined,
    logger: pino.Logger,
    prompt?: string,
  ): Promise<TranscriptionResult> {
    const startTime = Date.now();
    let tempFilePath: string | null = null;

    try {
      const ext = inferAudioExtension(format);
      tempFilePath = join(tmpdir(), `audio-${v4()}.${ext}`);
      await writeFile(tempFilePath, audioBuffer);

      logger.debug({ tempFilePath, bytes: audioBuffer.length }, "Transcribing audio file");

      const modelToUse = this.resolvedModel;
      const usesGptTranscribeProtocol = isGptTranscribeModel(modelToUse);
      const supportsLogprobs =
        usesGptTranscribeProtocol ||
        modelToUse === "gpt-4o-transcribe" ||
        modelToUse === "gpt-4o-mini-transcribe";
      const includeLogprobs: ["logprobs"] = ["logprobs"];
      const normalizedLanguage = normalizeIso639Language(language);

      const request: Omit<TranscriptionCreateRequest, "file"> = {
        model: modelToUse,
        ...(prompt ? { prompt } : {}),
        ...(supportsLogprobs ? { include: includeLogprobs } : {}),
        response_format: "json",
      };
      if (normalizedLanguage) {
        if (usesGptTranscribeProtocol) {
          request.languages = [normalizedLanguage];
        } else {
          request.language = normalizedLanguage;
        }
      }

      // A fresh stream each time: a failed request has already read the previous one.
      const send = async () =>
        this.openaiClient.audio.transcriptions.create(
          {
            ...request,
            file: await import("fs").then((fs) => fs.createReadStream(tempFilePath!)),
          },
          sttRequestOptions(audioBuffer.length),
        );
      const response = await retryWhileTransient(send, logger);

      const duration = Date.now() - startTime;
      const confidenceThreshold = this.config.confidenceThreshold ?? -3.0;

      let avgLogprob: number | undefined;
      let isLowConfidence = false;
      const logprobs =
        supportsLogprobs && isObject(response) && isLogprobTokenArray(response.logprobs)
          ? response.logprobs
          : undefined;

      if (logprobs && logprobs.length > 0) {
        const totalLogprob = logprobs.reduce((sum, token) => sum + token.logprob, 0);
        avgLogprob = totalLogprob / logprobs.length;
        isLowConfidence = avgLogprob < confidenceThreshold;

        if (isLowConfidence) {
          logger.debug(
            {
              avgLogprob,
              threshold: confidenceThreshold,
              text: response.text,
              tokenLogprobs: logprobs.map((t) => `${t.token}:${t.logprob.toFixed(2)}`).join(", "),
            },
            "Low confidence transcription detected",
          );
        }
      }

      logger.debug({ duration, text: response.text, avgLogprob }, "Transcription complete");

      return {
        text: response.text,
        duration: duration,
        logprobs: logprobs,
        avgLogprob: avgLogprob,
        isLowConfidence: isLowConfidence,
        language: firstLanguageCode(response),
      };
    } catch (error) {
      logger.error({ err: error }, "Transcription error");
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`STT transcription failed: ${message}`, { cause: error });
    } finally {
      if (tempFilePath) {
        try {
          await unlink(tempFilePath);
        } catch {
          logger.warn({ tempFilePath }, "Failed to clean up temp file");
        }
      }
    }
  }
}
