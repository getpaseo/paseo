import type pino from "pino";
import { v4 as uuidv4 } from "uuid";
import {
  createDictationDebugChunkWriter,
  maybePersistDictationDebugAudio,
  type DictationDebugChunkWriter,
} from "../agent/dictation-debug.js";
import { isPaseoDictationDebugEnabled } from "../agent/recordings-debug.js";
import { Pcm16MonoResampler } from "../agent/pcm16-resampler.js";
import type {
  SpeechToTextProvider,
  StreamingTranscriptionSession,
} from "../speech/speech-provider.js";
import { toResolver, type Resolvable } from "../speech/provider-resolver.js";
import { DEFAULT_SILENCE_PEAK_THRESHOLD, pcm16lePeakAbs } from "../speech/audio.js";
import { readTranscriptionPromptOverride } from "./transcription-prompt.js";

const PCM_CHANNELS = 1;
const PCM_BITS_PER_SAMPLE = 16;
const DEFAULT_DICTATION_FINAL_TIMEOUT_MS = 10000;
const DEFAULT_DICTATION_AUTO_COMMIT_SECONDS = 15;
// Once the auto-commit time is reached the segment ends at the next pause rather than in the middle of a
// word. Speech without any pause is still committed at HARD_FACTOR times the auto-commit time.
const DICTATION_PAUSE_SECONDS = 0.35;
const DICTATION_AUTO_COMMIT_HARD_FACTOR = 4;
const DEFAULT_DICTATION_FINAL_IDLE_TIMEOUT_MS = 90 * 1000;
const DEFAULT_DICTATION_FINAL_HARD_CEILING_MS = 30 * 60 * 1000;
const DICTATION_FINAL_TIMEOUT_PER_PENDING_SEGMENT_MS = 15 * 1000;
const DICTATION_FINAL_TIMEOUT_PER_PENDING_AUDIO_SECOND_MS = 1500;
const DICTATION_FINAL_TIMEOUT_PER_MISSING_SEQ_MS = 250;
const DICTATION_SILENCE_PEAK_THRESHOLD = Number.parseInt(
  process.env.PASEO_DICTATION_SILENCE_PEAK_THRESHOLD ?? String(DEFAULT_SILENCE_PEAK_THRESHOLD),
  10,
);

function parseNonNegativeNumber(value: string | undefined): number | null {
  if (value === undefined) {
    return null;
  }
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return null;
  }
  return parsed;
}

function parseDictationInputRate(format: string): number | null {
  const match = /(?:^|[;,\s])rate\s*=\s*([^;,\s]*)/i.exec(format);
  if (!match) {
    return 16000;
  }
  const raw = match[1];
  if (raw.length === 0) {
    return null;
  }
  const rate = Number(raw);
  if (!Number.isInteger(rate) || rate <= 0) {
    return null;
  }
  return rate;
}

function convertPCMToWavBuffer(
  pcmBuffer: Buffer,
  sampleRate: number,
  channels: number,
  bitsPerSample: number,
): Buffer {
  const headerSize = 44;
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
}

interface DictationStreamState {
  dictationId: string;
  sessionId: string;
  inputFormat: string;
  stt: StreamingTranscriptionSession;
  inputRate: number;
  outputRate: number;
  resampler: Pcm16MonoResampler | null;
  debugAudioChunks: Buffer[];
  debugRecordingPath: string | null;
  debugChunkWriter: DictationDebugChunkWriter | null;
  receivedChunks: Map<number, Buffer>;
  nextSeqToForward: number;
  ackSeq: number;
  sttReady: boolean;
  connectSettled: Promise<void>;
  resolveConnectSettled: () => void;
  failed: boolean;
  autoCommitBytes: number;
  quietBytes: number;
  bytesSinceCommit: number;
  peakSinceCommit: number;
  committedSegmentIds: string[];
  transcriptsBySegmentId: Map<string, string>;
  finalTranscriptSegmentIds: Set<string>;
  pendingCommitByteQueue: number[];
  committedBytesBySegmentId: Map<string, number>;
  awaitingFinalCommit: boolean;
  finishRequested: boolean;
  finishSealed: boolean;
  finalSeq: number | null;
  finalTimeout: ReturnType<typeof setTimeout> | null;
  finalHardCeilingTimeout: ReturnType<typeof setTimeout> | null;
  finalWatchdogIdleMs: number | null;
}

export type DictationStreamOutboundMessage =
  | { type: "dictation_stream_ack"; payload: { dictationId: string; ackSeq: number } }
  | {
      type: "dictation_stream_finish_accepted";
      payload: { dictationId: string; timeoutMs: number };
    }
  | { type: "dictation_stream_partial"; payload: { dictationId: string; text: string } }
  | {
      type: "dictation_stream_final";
      payload: { dictationId: string; text: string; debugRecordingPath?: string };
    }
  | {
      type: "dictation_stream_error";
      payload: {
        dictationId: string;
        error: string;
        retryable: boolean;
        debugRecordingPath?: string;
      };
    }
  | {
      type: "activity_log";
      payload: {
        id: string;
        timestamp: Date;
        type: "system";
        content: string;
        metadata: Record<string, unknown>;
      };
    };

// Length of the run of samples below `peak` at the end of the buffer, so a pause inside a chunk counts.
function pcm16leTrailingQuietBytes(pcm16: Buffer, peak: number): number {
  let start = pcm16.length - (pcm16.length % 2);
  while (start >= 2 && Math.abs(pcm16.readInt16LE(start - 2)) < peak) {
    start -= 2;
  }
  return pcm16.length - start;
}

export class DictationStreamManager {
  private readonly logger: pino.Logger;
  private readonly emit: (msg: DictationStreamOutboundMessage) => void;
  private readonly sessionId: string;
  private readonly resolveStt: () => SpeechToTextProvider | null;
  private readonly language: string | undefined;
  private readonly finalTimeoutMs: number;
  private readonly finalIdleTimeoutMs: number;
  private readonly finalHardCeilingMs: number;
  private readonly autoCommitSecondsOverride: number | null;
  private readonly onIdle: (() => void) | undefined;
  private readonly streams = new Map<string, DictationStreamState>();

  constructor(params: {
    logger: pino.Logger;
    emit: (msg: DictationStreamOutboundMessage) => void;
    sessionId: string;
    stt: Resolvable<SpeechToTextProvider | null>;
    language?: string;
    finalTimeoutMs?: number;
    finalIdleTimeoutMs?: number;
    finalHardCeilingMs?: number;
    autoCommitSeconds?: number;
    onIdle?: () => void;
  }) {
    this.onIdle = params.onIdle;
    this.logger = params.logger.child({ component: "dictation-stream-manager" });
    this.emit = params.emit;
    this.sessionId = params.sessionId;
    this.resolveStt = toResolver(params.stt);
    this.language = params.language;
    this.finalTimeoutMs = params.finalTimeoutMs ?? DEFAULT_DICTATION_FINAL_TIMEOUT_MS;
    this.finalIdleTimeoutMs = params.finalIdleTimeoutMs ?? DEFAULT_DICTATION_FINAL_IDLE_TIMEOUT_MS;
    this.finalHardCeilingMs = params.finalHardCeilingMs ?? DEFAULT_DICTATION_FINAL_HARD_CEILING_MS;
    this.autoCommitSecondsOverride =
      params.autoCommitSeconds ??
      parseNonNegativeNumber(process.env.PASEO_DICTATION_AUTO_COMMIT_SECONDS);
  }

  get hasDemand(): boolean {
    return this.streams.size > 0;
  }

  public cleanupAll(): void {
    const failures: unknown[] = [];
    for (const dictationId of this.streams.keys()) {
      try {
        this.cleanupDictationStream(dictationId);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, "Dictation cleanup failed");
  }

  public async handleStart(dictationId: string, format: string): Promise<void> {
    this.cleanupDictationStream(dictationId);

    const sttProvider = this.resolveStt();
    if (!sttProvider) {
      this.failDictationStream(dictationId, "Dictation STT not configured", false);
      return;
    }

    const inputRate = parseDictationInputRate(format);
    if (inputRate === null) {
      this.failDictationStream(
        dictationId,
        `Invalid dictation input rate in format: ${format}`,
        false,
      );
      return;
    }

    // Whisper uses the prompt as transcript context, not silence instructions.
    // Keep context opt-in so it does not bias speech or introduce unspoken text.
    const transcriptionPrompt = readTranscriptionPromptOverride(process.env);

    let stt: ReturnType<SpeechToTextProvider["createSession"]>;
    try {
      stt = sttProvider.createSession({
        logger: this.logger.child({ dictationId }),
        language: this.language,
        ...(transcriptionPrompt ? { prompt: transcriptionPrompt } : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.failDictationStream(dictationId, message, false);
      return;
    }

    const debugChunkWriter = createDictationDebugChunkWriter(
      { sessionId: this.sessionId, dictationId },
      this.logger,
    );

    let resolveConnectSettled!: () => void;
    const connectSettled = new Promise<void>((resolve) => {
      resolveConnectSettled = resolve;
    });

    const state: DictationStreamState = {
      dictationId,
      sessionId: this.sessionId,
      inputFormat: format,
      stt,
      inputRate,
      outputRate: stt.requiredSampleRate,
      resampler: null,
      debugAudioChunks: [],
      debugRecordingPath: null,
      debugChunkWriter,
      receivedChunks: new Map(),
      nextSeqToForward: 0,
      ackSeq: -1,
      sttReady: false,
      connectSettled,
      resolveConnectSettled,
      failed: false,
      autoCommitBytes: 0,
      quietBytes: 0,
      bytesSinceCommit: 0,
      peakSinceCommit: 0,
      committedSegmentIds: [],
      transcriptsBySegmentId: new Map(),
      finalTranscriptSegmentIds: new Set(),
      pendingCommitByteQueue: [],
      committedBytesBySegmentId: new Map(),
      awaitingFinalCommit: false,
      finishRequested: false,
      finishSealed: false,
      finalSeq: null,
      finalTimeout: null,
      finalHardCeilingTimeout: null,
      finalWatchdogIdleMs: null,
    };
    this.streams.set(dictationId, state);

    stt.on("committed", ({ segmentId }) => {
      if (!this.isActiveStream(state)) {
        return;
      }
      this.resetFinalizationInactivityWatchdog(state);
      const committedBytes = state.pendingCommitByteQueue.shift();
      if (committedBytes !== undefined) {
        state.committedBytesBySegmentId.set(segmentId, committedBytes);
      }
      state.committedSegmentIds.push(segmentId);

      if (state.finishRequested && state.awaitingFinalCommit) {
        state.awaitingFinalCommit = false;
      }

      this.maybeFinalizeDictationStream(dictationId);
    });

    stt.on("transcript", ({ segmentId, transcript, isFinal }) => {
      if (!this.isActiveStream(state)) {
        return;
      }
      this.resetFinalizationInactivityWatchdog(state);
      state.transcriptsBySegmentId.set(segmentId, transcript);
      if (isFinal) {
        state.finalTranscriptSegmentIds.add(segmentId);
        state.committedBytesBySegmentId.delete(segmentId);
      }

      if (state.finishRequested && state.awaitingFinalCommit && isFinal) {
        state.awaitingFinalCommit = false;
      }

      const orderedIds = state.committedSegmentIds.includes(segmentId)
        ? state.committedSegmentIds
        : [...state.committedSegmentIds, segmentId];
      const partialText = orderedIds
        .map((id) => state.transcriptsBySegmentId.get(id) ?? "")
        .join(" ")
        .trim();
      this.emitDictationPartial(dictationId, partialText);

      this.maybeSealDictationStreamFinish(dictationId);
      this.maybeFinalizeDictationStream(dictationId);
    });

    stt.on("error", (err) => {
      const message = err instanceof Error ? err.message : String(err);
      if (!this.isActiveStream(state)) return;
      if (state.finishRequested && isBufferTooSmallError(message)) {
        if (state.pendingCommitByteQueue.length > 0) {
          state.pendingCommitByteQueue.shift();
        }
        if (state.awaitingFinalCommit) {
          state.awaitingFinalCommit = false;
        }
        this.maybeFinalizeDictationStream(dictationId);
        return;
      }
      void this.failAndCleanupDictationStream(dictationId, message, true);
    });

    // Acknowledge immediately so cold STT startup (e.g. local Sherpa model load)
    // does not block the client past its start timeout; buffer chunks until connected.
    this.emitDictationAck(dictationId, -1);
    void this.connectStt(state);
  }

  private isActiveStream(state: DictationStreamState): boolean {
    return !state.failed && this.streams.get(state.dictationId) === state;
  }

  private async connectStt(state: DictationStreamState): Promise<void> {
    try {
      await state.stt.connect();
      if (!this.isActiveStream(state)) {
        return;
      }

      const outputRate = state.stt.requiredSampleRate;
      state.outputRate = outputRate;
      state.resampler =
        state.inputRate === outputRate
          ? null
          : new Pcm16MonoResampler({
              inputRate: state.inputRate,
              outputRate,
            });
      const autoCommitSeconds =
        this.autoCommitSecondsOverride ??
        state.stt.preferredAutoCommitSeconds ??
        DEFAULT_DICTATION_AUTO_COMMIT_SECONDS;
      state.autoCommitBytes =
        autoCommitSeconds > 0 ? Math.max(1, Math.round(autoCommitSeconds * outputRate * 2)) : 0;
      state.sttReady = true;

      const previousAckSeq = state.ackSeq;
      if (!this.flushBufferedChunks(state)) {
        return;
      }
      if (state.ackSeq > previousAckSeq) {
        this.emitDictationAck(state.dictationId, state.ackSeq);
      }
    } catch (error) {
      if (!this.isActiveStream(state)) {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.failDictationStream(state.dictationId, message, true);
      this.cleanupDictationStream(state.dictationId);
    } finally {
      state.resolveConnectSettled();
    }
  }

  private flushBufferedChunks(state: DictationStreamState): boolean {
    let forwardedCount = 0;
    while (state.receivedChunks.has(state.nextSeqToForward)) {
      const seq = state.nextSeqToForward;
      const pcm16 = state.receivedChunks.get(seq)!;
      state.receivedChunks.delete(seq);

      let resampled: Buffer;
      try {
        resampled = state.resampler ? state.resampler.processChunk(pcm16) : pcm16;
        if (resampled.length > 0) {
          state.stt.appendPcm16(resampled);
          if (isPaseoDictationDebugEnabled()) {
            state.debugAudioChunks.push(resampled);
          }
          state.bytesSinceCommit += resampled.length;
          const chunkPeak = pcm16lePeakAbs(resampled);
          state.peakSinceCommit = Math.max(state.peakSinceCommit, chunkPeak);
          const quietPeak = Math.max(
            DICTATION_SILENCE_PEAK_THRESHOLD,
            state.peakSinceCommit * 0.08,
          );
          const trailingQuiet = pcm16leTrailingQuietBytes(resampled, quietPeak);
          state.quietBytes =
            trailingQuiet === resampled.length ? state.quietBytes + trailingQuiet : trailingQuiet;
          this.maybeAutoCommitDictationSegment(state);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        void this.failAndCleanupDictationStream(state.dictationId, message, true);
        return false;
      }

      if (resampled.length > 0 && state.debugChunkWriter) {
        void state.debugChunkWriter.writeChunk(seq, resampled).catch((err) => {
          this.logger.warn(
            { dictationId: state.dictationId, seq, err },
            "Failed to write debug chunk",
          );
        });
      }

      state.nextSeqToForward += 1;
      state.ackSeq = state.nextSeqToForward - 1;
      forwardedCount += 1;
    }

    if (forwardedCount > 0) {
      this.resetFinalizationInactivityWatchdog(state);
    }

    return true;
  }

  public async handleChunk(params: {
    dictationId: string;
    seq: number;
    audioBase64: string;
    format: string;
  }): Promise<void> {
    const state = this.streams.get(params.dictationId);
    if (!state || !this.isActiveStream(state)) {
      this.emitUnknownStreamError(params.dictationId);
      return;
    }

    if (params.format !== state.inputFormat) {
      void this.failAndCleanupDictationStream(
        params.dictationId,
        `Mismatched dictation stream format: ${params.format}`,
        false,
      );
      return;
    }

    if (params.seq < state.nextSeqToForward) {
      this.emitDictationAck(params.dictationId, state.ackSeq);
      return;
    }

    if (!state.receivedChunks.has(params.seq)) {
      state.receivedChunks.set(params.seq, Buffer.from(params.audioBase64, "base64"));
    }

    if (!state.sttReady) {
      this.emitDictationAck(params.dictationId, state.ackSeq);
      return;
    }

    if (!this.flushBufferedChunks(state)) {
      return;
    }

    this.emitDictationAck(params.dictationId, state.ackSeq);
    this.maybeSealDictationStreamFinish(params.dictationId);
    this.maybeFinalizeDictationStream(params.dictationId);
  }

  public async handleFinish(dictationId: string, finalSeq: number): Promise<void> {
    const state = this.streams.get(dictationId);
    if (!state || !this.isActiveStream(state)) {
      this.failDictationStream(dictationId, "Dictation stream not started", true);
      return;
    }

    state.finishRequested = true;
    state.finalSeq = finalSeq;

    if (
      finalSeq >= 0 &&
      state.ackSeq < 0 &&
      state.nextSeqToForward === 0 &&
      state.receivedChunks.size === 0
    ) {
      this.logger.debug(
        {
          dictationId,
          finalSeq,
          ackSeq: state.ackSeq,
          nextSeqToForward: state.nextSeqToForward,
          receivedChunks: state.receivedChunks.size,
          bytesSinceCommit: state.bytesSinceCommit,
        },
        "Dictation finish: no chunks received (failing fast)",
      );
      this.failDictationStream(
        dictationId,
        `Dictation finished (finalSeq=${finalSeq}) but no audio chunks were received`,
        true,
      );
      this.cleanupDictationStream(dictationId);
      return;
    }

    if (!state.sttReady) {
      await state.connectSettled;
      if (!this.isActiveStream(state)) {
        return;
      }
    }

    this.maybeSealDictationStreamFinish(dictationId);
    this.maybeFinalizeDictationStream(dictationId);

    const updatedState = this.streams.get(dictationId);
    if (!updatedState || !this.isActiveStream(updatedState)) {
      return;
    }

    const timeoutEstimate = this.estimateFinalizationTimeout(updatedState);
    this.armFinalizationWatchdog(updatedState, timeoutEstimate.timeoutMs);

    this.emit({
      type: "dictation_stream_finish_accepted",
      payload: {
        dictationId,
        timeoutMs: timeoutEstimate.timeoutMs,
      },
    });

    this.logger.debug(
      {
        dictationId,
        finalSeq,
        ackSeq: updatedState.ackSeq,
        pendingSegments: timeoutEstimate.pendingSegments,
        pendingAudioSeconds: timeoutEstimate.pendingAudioSeconds,
        missingSeqCount: timeoutEstimate.missingSeqCount,
        timeoutMs: timeoutEstimate.timeoutMs,
        idleTimeoutMs: this.finalIdleTimeoutMs,
        hardCeilingMs: this.finalHardCeilingMs,
      },
      "Accepted dictation finish request with progress-resetting watchdog",
    );
  }

  public handleCancel(dictationId: string): void {
    this.cleanupDictationStream(dictationId);
  }

  private emitDictationAck(dictationId: string, ackSeq: number): void {
    this.emit({ type: "dictation_stream_ack", payload: { dictationId, ackSeq } });
  }

  private emitDictationPartial(dictationId: string, text: string): void {
    this.emit({ type: "dictation_stream_partial", payload: { dictationId, text } });
  }

  private async maybePersistDictationStreamAudio(dictationId: string): Promise<string | null> {
    if (!isPaseoDictationDebugEnabled()) {
      return null;
    }

    const state = this.streams.get(dictationId);
    if (!state) {
      return null;
    }
    if (state.debugRecordingPath) {
      return state.debugRecordingPath;
    }
    if (state.debugAudioChunks.length === 0) {
      return null;
    }

    const pcmBuffer = Buffer.concat(state.debugAudioChunks);
    const wavBuffer = convertPCMToWavBuffer(
      pcmBuffer,
      state.outputRate,
      PCM_CHANNELS,
      PCM_BITS_PER_SAMPLE,
    );
    const path = await maybePersistDictationDebugAudio(
      wavBuffer,
      { sessionId: state.sessionId, dictationId: state.dictationId, format: "audio/wav" },
      this.logger,
      state.debugChunkWriter?.folder,
    );
    state.debugRecordingPath = path;
    return path;
  }

  // Chunks keep arriving for a stream the daemon already dropped, one error
  // per chunk; the failure that dropped it is logged where it happened.
  private emitUnknownStreamError(dictationId: string): void {
    this.emit({
      type: "dictation_stream_error",
      payload: { dictationId, error: "Dictation stream not started", retryable: true },
    });
  }

  private failDictationStream(dictationId: string, error: string, retryable: boolean): void {
    this.logger.warn({ dictationId, error, retryable }, "Dictation stream failed");
    this.emit({
      type: "dictation_stream_error",
      payload: { dictationId, error, retryable },
    });
  }

  private async failAndCleanupDictationStream(
    dictationId: string,
    error: string,
    retryable: boolean,
  ): Promise<void> {
    const state = this.streams.get(dictationId);
    if (!state || !this.isActiveStream(state)) return;
    state.failed = true;
    const debugRecordingPath = await this.maybePersistDictationStreamAudio(dictationId);
    if (this.streams.get(dictationId) !== state) return;
    this.logger.warn(
      { dictationId, error, retryable, ackSeq: state.ackSeq },
      "Dictation stream failed",
    );
    this.emit({
      type: "dictation_stream_error",
      payload: {
        dictationId,
        error,
        retryable,
        ...(debugRecordingPath ? { debugRecordingPath } : {}),
      },
    });
    if (debugRecordingPath) {
      this.emit({
        type: "activity_log",
        payload: {
          id: uuidv4(),
          timestamp: new Date(),
          type: "system",
          content: `Saved dictation audio: ${debugRecordingPath}`,
          metadata: { recordingPath: debugRecordingPath, dictationId },
        },
      });
    }
    this.cleanupDictationStream(dictationId);
  }

  private armFinalizationWatchdog(state: DictationStreamState, timeoutMs: number): void {
    state.finalWatchdogIdleMs = Math.max(this.finalIdleTimeoutMs, timeoutMs);
    this.resetFinalizationInactivityWatchdog(state);

    if (state.finalHardCeilingTimeout) {
      clearTimeout(state.finalHardCeilingTimeout);
    }
    state.finalHardCeilingTimeout = setTimeout(() => {
      this.logger.warn(
        {
          dictationId: state.dictationId,
          hardCeilingMs: this.finalHardCeilingMs,
          reason: "hard_ceiling",
        },
        "Dictation finalization hit hard ceiling timeout",
      );
      void this.failAndCleanupDictationStream(
        state.dictationId,
        "Timed out waiting for final transcription",
        true,
      );
    }, this.finalHardCeilingMs);
  }

  private resetFinalizationInactivityWatchdog(state: DictationStreamState): void {
    if (state.finalWatchdogIdleMs === null || !this.isActiveStream(state)) {
      return;
    }
    if (state.finalTimeout) {
      clearTimeout(state.finalTimeout);
    }
    const idleTimeoutMs = state.finalWatchdogIdleMs;
    state.finalTimeout = setTimeout(() => {
      this.logger.warn(
        {
          dictationId: state.dictationId,
          idleTimeoutMs,
          reason: "inactivity",
        },
        "Dictation finalization timed out waiting for progress",
      );
      void this.failAndCleanupDictationStream(
        state.dictationId,
        "Timed out waiting for final transcription",
        true,
      );
    }, idleTimeoutMs);
  }

  private cleanupDictationStream(dictationId: string): void {
    const state = this.streams.get(dictationId) ?? null;
    if (!state) {
      return;
    }
    state.resolveConnectSettled();
    if (state.finalTimeout) {
      clearTimeout(state.finalTimeout);
      state.finalTimeout = null;
    }
    if (state.finalHardCeilingTimeout) {
      clearTimeout(state.finalHardCeilingTimeout);
      state.finalHardCeilingTimeout = null;
    }
    state.finalWatchdogIdleMs = null;
    this.streams.delete(dictationId);
    try {
      state.stt.close();
    } finally {
      if (this.streams.size === 0) this.onIdle?.();
    }
  }

  private estimateFinalizationTimeout(state: DictationStreamState): {
    timeoutMs: number;
    pendingSegments: number;
    pendingAudioSeconds: number;
    missingSeqCount: number;
  } {
    const bytesPerSecond = Math.max(1, state.outputRate * PCM_CHANNELS * (PCM_BITS_PER_SAMPLE / 8));
    const pendingCommittedSegments = state.committedSegmentIds.reduce((count, segmentId) => {
      return state.finalTranscriptSegmentIds.has(segmentId) ? count : count + 1;
    }, 0);
    const pendingSegments = pendingCommittedSegments + state.pendingCommitByteQueue.length;
    let pendingCommittedBytes = 0;
    for (const bytes of state.pendingCommitByteQueue) {
      pendingCommittedBytes += bytes;
    }
    for (const [segmentId, bytes] of state.committedBytesBySegmentId) {
      if (!state.finalTranscriptSegmentIds.has(segmentId)) {
        pendingCommittedBytes += bytes;
      }
    }
    const pendingAudioSeconds = Math.ceil(
      Math.max(0, state.bytesSinceCommit + pendingCommittedBytes) / bytesPerSecond,
    );
    const missingSeqCount =
      state.finalSeq === null ? 0 : Math.max(0, state.finalSeq - state.ackSeq);

    const extraMs =
      pendingSegments * DICTATION_FINAL_TIMEOUT_PER_PENDING_SEGMENT_MS +
      pendingAudioSeconds * DICTATION_FINAL_TIMEOUT_PER_PENDING_AUDIO_SECOND_MS +
      missingSeqCount * DICTATION_FINAL_TIMEOUT_PER_MISSING_SEQ_MS;

    const timeoutMs = Math.max(
      this.finalTimeoutMs,
      this.finalIdleTimeoutMs,
      Math.min(this.finalHardCeilingMs, this.finalTimeoutMs + extraMs),
    );

    return {
      timeoutMs,
      pendingSegments,
      pendingAudioSeconds,
      missingSeqCount,
    };
  }

  private maybeAutoCommitDictationSegment(state: DictationStreamState): void {
    if (state.autoCommitBytes <= 0 || state.bytesSinceCommit < state.autoCommitBytes) {
      return;
    }
    if (state.peakSinceCommit < DICTATION_SILENCE_PEAK_THRESHOLD) {
      state.stt.clear();
      state.bytesSinceCommit = 0;
      state.peakSinceCommit = 0;
      return;
    }
    // autoCommitBytes is set from the same output rate once the provider is connected.
    const pauseBytes = state.stt.requiredSampleRate * 2 * DICTATION_PAUSE_SECONDS;
    const hardLimitBytes = state.autoCommitBytes * DICTATION_AUTO_COMMIT_HARD_FACTOR;
    if (state.quietBytes < pauseBytes && state.bytesSinceCommit < hardLimitBytes) {
      return;
    }

    this.requestDictationCommit(state);
  }

  private requestDictationCommit(state: DictationStreamState): void {
    const commitBytes = state.bytesSinceCommit;
    state.bytesSinceCommit = 0;
    state.peakSinceCommit = 0;
    state.pendingCommitByteQueue.push(commitBytes);
    try {
      state.stt.commit();
    } catch (error) {
      state.pendingCommitByteQueue.pop();
      state.bytesSinceCommit = commitBytes;
      throw error;
    }
  }

  private maybeSealDictationStreamFinish(dictationId: string): void {
    const state = this.streams.get(dictationId);
    if (!state || !state.sttReady || !this.isActiveStream(state)) {
      return;
    }
    if (!state.finishRequested || state.finalSeq === null) {
      return;
    }
    if (state.ackSeq < state.finalSeq) {
      return;
    }
    if (state.finishSealed) {
      return;
    }

    if (state.bytesSinceCommit > 0) {
      if (state.peakSinceCommit < DICTATION_SILENCE_PEAK_THRESHOLD) {
        this.logger.debug(
          {
            dictationId,
            bytesSinceCommit: state.bytesSinceCommit,
            peakSinceCommit: state.peakSinceCommit,
          },
          "Dictation finish: clearing silence-only tail (skip final commit)",
        );
        state.stt.clear();
        state.bytesSinceCommit = 0;
        state.peakSinceCommit = 0;
        state.awaitingFinalCommit = false;
      } else {
        state.awaitingFinalCommit = true;
        try {
          this.requestDictationCommit(state);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          void this.failAndCleanupDictationStream(dictationId, message, true);
          return;
        }
      }
    } else {
      state.awaitingFinalCommit = false;
    }

    state.finishSealed = true;
  }

  private dropUncommittedNonFinalTranscripts(state: DictationStreamState): number {
    const committedSet = new Set(state.committedSegmentIds);
    let droppedCount = 0;
    for (const segmentId of state.transcriptsBySegmentId.keys()) {
      if (committedSet.has(segmentId)) {
        continue;
      }
      if (state.finalTranscriptSegmentIds.has(segmentId)) {
        continue;
      }
      state.transcriptsBySegmentId.delete(segmentId);
      droppedCount += 1;
    }
    return droppedCount;
  }

  private maybeFinalizeDictationStream(dictationId: string): void {
    const state = this.streams.get(dictationId);
    if (!state || !state.sttReady || !this.isActiveStream(state)) {
      return;
    }

    if (!state.finishRequested || state.finalSeq === null) {
      return;
    }
    if (state.ackSeq < state.finalSeq) {
      return;
    }
    if (state.awaitingFinalCommit) {
      return;
    }
    if (state.pendingCommitByteQueue.length > 0) {
      return;
    }

    const droppedSegments = this.dropUncommittedNonFinalTranscripts(state);
    if (droppedSegments > 0) {
      this.logger.debug(
        { dictationId, droppedSegments },
        "Dropped abandoned non-final dictation transcript segments before finalization",
      );
    }

    const committedSet = new Set(state.committedSegmentIds);
    const orderedSegmentIds: string[] = [...state.committedSegmentIds];
    for (const segmentId of state.transcriptsBySegmentId.keys()) {
      if (!committedSet.has(segmentId)) {
        orderedSegmentIds.push(segmentId);
      }
    }

    if (orderedSegmentIds.length === 0) {
      void (async () => {
        const debugRecordingPath = await this.maybePersistDictationStreamAudio(dictationId);
        if (this.streams.get(dictationId) !== state) return;
        this.emit({
          type: "dictation_stream_final",
          payload: {
            dictationId,
            text: "",
            ...(debugRecordingPath ? { debugRecordingPath } : {}),
          },
        });
        if (debugRecordingPath) {
          this.emit({
            type: "activity_log",
            payload: {
              id: uuidv4(),
              timestamp: new Date(),
              type: "system",
              content: `Saved dictation audio: ${debugRecordingPath}`,
              metadata: { recordingPath: debugRecordingPath, dictationId },
            },
          });
        }
        this.cleanupDictationStream(dictationId);
      })();
      return;
    }

    const allTranscriptsReady = orderedSegmentIds.every((segmentId) =>
      state.finalTranscriptSegmentIds.has(segmentId),
    );
    if (!allTranscriptsReady) {
      return;
    }

    const orderedText = orderedSegmentIds
      .map((segmentId) => state.transcriptsBySegmentId.get(segmentId) ?? "")
      .join(" ")
      .trim();

    void (async () => {
      const debugRecordingPath = await this.maybePersistDictationStreamAudio(dictationId);
      if (this.streams.get(dictationId) !== state) return;
      this.emit({
        type: "dictation_stream_final",
        payload: {
          dictationId,
          text: orderedText,
          ...(debugRecordingPath ? { debugRecordingPath } : {}),
        },
      });
      if (debugRecordingPath) {
        this.emit({
          type: "activity_log",
          payload: {
            id: uuidv4(),
            timestamp: new Date(),
            type: "system",
            content: `Saved dictation audio: ${debugRecordingPath}`,
            metadata: { recordingPath: debugRecordingPath, dictationId },
          },
        });
      }
      this.cleanupDictationStream(dictationId);
    })();
  }
}

function isBufferTooSmallError(message: string): boolean {
  return /buffer too small/i.test(message);
}
