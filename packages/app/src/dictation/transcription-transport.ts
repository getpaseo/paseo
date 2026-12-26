import {
  DaemonConnectionError,
  DictationStreamError,
} from "@getpaseo/client/internal/daemon-client";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { generateMessageId } from "@/types/stream";
import type { AudioBufferReader } from "./local-audio-recording";

const DEFAULT_START_TIMEOUT_MS = 15_000;
const DEFAULT_DRAIN_IDLE_TIMEOUT_MS = 30_000;
const MAX_CHUNKS_PER_FLUSH_TURN = 128;
const MAX_RETRY_ATTEMPTS = 3;
const DEFAULT_BACKOFF_BASE_DELAYS_MS: readonly [number, number, number] = [1_000, 2_000, 4_000];
const DEFAULT_JITTER_FACTOR = 0.25;

type DictationStreamAckMessage = Extract<SessionOutboundMessage, { type: "dictation_stream_ack" }>;
type DictationStreamErrorMessage = Extract<
  SessionOutboundMessage,
  { type: "dictation_stream_error" }
>;
type DictationStreamPartialMessage = Extract<
  SessionOutboundMessage,
  { type: "dictation_stream_partial" }
>;

export type TransportState =
  | { kind: "idle" }
  | { kind: "waiting_for_connection" }
  | { kind: "starting" }
  | { kind: "streaming" }
  | { kind: "retrying"; attempt: number; maxAttempts: 3; reason: string }
  | { kind: "finalizing" }
  | { kind: "paused_after_retries"; reason: string; retryable: boolean }
  | { kind: "failed"; reason: string; retryable: boolean }
  | { kind: "empty"; reason: "no-audio" | "no-transcript" }
  | { kind: "completed"; text: string };

export interface DictationTimerHandle {
  cancel(): void;
}

export interface DictationClock {
  setTimeout(callback: () => void, delayMs: number): DictationTimerHandle;
}

export interface DictationTransportClient {
  readonly isConnected: boolean;
  startDictationStream(
    dictationId: string,
    format: string,
    options?: { timeoutMs?: number },
  ): Promise<void>;
  sendDictationStreamChunk(
    dictationId: string,
    seq: number,
    audio: string,
    format: string,
  ): Promise<void>;
  finishDictationStream(
    dictationId: string,
    finalSeq: number,
  ): Promise<{ dictationId: string; text: string }>;
  cancelDictationStream(dictationId: string): void;
  subscribeRawMessages(handler: (message: SessionOutboundMessage) => void): () => void;
  subscribeConnectionStatus(listener: (status: { status: string }) => void): () => void;
}

export interface DictationTranscriptionTransportOptions {
  client: DictationTransportClient | null;
  startTimeoutMs?: number;
  drainIdleTimeoutMs?: number;
  backoffBaseDelaysMs?: readonly [number, number, number];
  jitterFactor?: number;
  random?: () => number;
  clock?: DictationClock;
  createDictationId?: () => string;
  onPartialTranscript?: (text: string) => void;
}

const systemClock: DictationClock = {
  setTimeout(callback, delayMs) {
    const handle = globalThis.setTimeout(callback, delayMs);
    return {
      cancel() {
        globalThis.clearTimeout(handle);
      },
    };
  },
};

function isDisconnectError(error: unknown): boolean {
  if (error instanceof DaemonConnectionError) {
    return error.code === "DAEMON_CONNECTION_LOST";
  }
  if (error instanceof DictationStreamError) {
    if (error.reasonCode === "DAEMON_CONNECTION_LOST") {
      return true;
    }
    if (error.cause instanceof DaemonConnectionError) {
      return error.cause.code === "DAEMON_CONNECTION_LOST";
    }
  }
  return false;
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return String(error);
}

function areTransportStatesEqual(left: TransportState, right: TransportState): boolean {
  if (left.kind !== right.kind) {
    return false;
  }
  if (left.kind === "retrying" && right.kind === "retrying") {
    return (
      left.attempt === right.attempt &&
      left.maxAttempts === right.maxAttempts &&
      left.reason === right.reason
    );
  }
  if (
    (left.kind === "paused_after_retries" && right.kind === "paused_after_retries") ||
    (left.kind === "failed" && right.kind === "failed")
  ) {
    return left.reason === right.reason && left.retryable === right.retryable;
  }
  if (left.kind === "empty" && right.kind === "empty") {
    return left.reason === right.reason;
  }
  if (left.kind === "completed" && right.kind === "completed") {
    return left.text === right.text;
  }
  return true;
}

/**
 * Decoupled server transcription runner for dictation audio.
 *
 * Reads audio strictly through `AudioBufferReader`, manages stream startup,
 * paced chunk replay, exponential retry backoff, offline waiting, reconnect
 * recovery, and finalization without ever controlling or clearing local capture.
 */
export class DictationTranscriptionTransport {
  private readonly startTimeoutMs: number;
  private readonly drainIdleTimeoutMs: number;
  private readonly backoffBaseDelaysMs: readonly [number, number, number];
  private readonly jitterFactor: number;
  private readonly random: () => number;
  private readonly clock: DictationClock;
  private readonly createDictationId: () => string;
  private readonly onPartialTranscript?: (text: string) => void;

  private client: DictationTransportClient | null = null;
  private rawMessageCleanup: (() => void) | null = null;
  private connectionCleanup: (() => void) | null = null;

  private reader: AudioBufferReader | null = null;
  private readerCleanup: (() => void) | null = null;

  private state: TransportState = { kind: "idle" };
  private readonly stateListeners = new Set<(state: TransportState) => void>();

  private generation = 0;
  private activeDictationId: string | null = null;
  private streamReady = false;
  private sendSeq = 0;
  private acknowledgedSeq = -1;
  private finishing = false;

  private finalizeRequested = false;
  private retryAttempt = 0;
  private lastRetryReason: string | null = null;

  private retryTimer: DictationTimerHandle | null = null;
  private flushTimer: DictationTimerHandle | null = null;
  private drainTimer: DictationTimerHandle | null = null;

  constructor(options: DictationTranscriptionTransportOptions) {
    this.startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
    this.drainIdleTimeoutMs = options.drainIdleTimeoutMs ?? DEFAULT_DRAIN_IDLE_TIMEOUT_MS;
    this.backoffBaseDelaysMs = options.backoffBaseDelaysMs ?? DEFAULT_BACKOFF_BASE_DELAYS_MS;
    this.jitterFactor = options.jitterFactor ?? DEFAULT_JITTER_FACTOR;
    this.random = options.random ?? Math.random;
    this.clock = options.clock ?? systemClock;
    this.createDictationId = options.createDictationId ?? generateMessageId;
    this.onPartialTranscript = options.onPartialTranscript;

    this.setClient(options.client);
  }

  getState(): TransportState {
    return this.state;
  }

  subscribe(listener: (state: TransportState) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  setClient(client: DictationTransportClient | null): void {
    if (this.client === client) {
      return;
    }

    this.detachClientListeners();
    if (this.reader && this.isActiveNetworkState()) {
      this.invalidateCurrentStream();
      this.retryAttempt = 0;
      this.lastRetryReason = null;
      this.setState({ kind: "waiting_for_connection" });
    }
    this.client = client;

    if (!client) {
      return;
    }

    this.rawMessageCleanup = client.subscribeRawMessages((message) => {
      this.handleRawMessage(message);
    });
    this.connectionCleanup = client.subscribeConnectionStatus((next) => {
      this.handleConnectionStatus(next.status);
    });
  }

  attach(reader: AudioBufferReader): void {
    this.detachReader();
    this.invalidateCurrentStream();
    this.finalizeRequested = false;
    this.retryAttempt = 0;
    this.lastRetryReason = null;

    this.reader = reader;
    this.readerCleanup = reader.subscribe(() => {
      this.handleReaderUpdate();
    });

    this.startStream();
  }

  requestFinalizeWithFreshRetryBudget(): void {
    if (!this.reader || this.finishing || this.state.kind === "finalizing") {
      return;
    }

    if (this.reader.getChunkCount() === 0) {
      this.cancelActiveStreamOnServer();
      this.invalidateCurrentStream();
      this.finalizeRequested = false;
      this.retryAttempt = 0;
      this.lastRetryReason = null;
      this.setState({ kind: "empty", reason: "no-audio" });
      return;
    }

    this.finalizeRequested = true;
    this.retryAttempt = 0;
    this.lastRetryReason = null;
    this.clearRetryTimer();

    if (!this.client || !this.client.isConnected) {
      this.invalidateCurrentStream();
      this.setState({ kind: "waiting_for_connection" });
      return;
    }

    if (this.streamReady && this.activeDictationId) {
      this.setState({ kind: "finalizing" });
      this.flush(this.generation);
      return;
    }

    this.cancelActiveStreamOnServer();
    this.startStream();
  }

  cancel(): void {
    this.cancelActiveStreamOnServer();
    this.resetInternal();
  }

  reset(): void {
    this.resetInternal();
  }

  dispose(): void {
    this.cancel();
    this.detachClientListeners();
    this.client = null;
    this.stateListeners.clear();
  }

  private resetInternal(): void {
    this.detachReader();
    this.invalidateCurrentStream();
    this.finalizeRequested = false;
    this.retryAttempt = 0;
    this.lastRetryReason = null;
    this.setState({ kind: "idle" });
  }

  private detachClientListeners(): void {
    if (this.rawMessageCleanup) {
      this.rawMessageCleanup();
      this.rawMessageCleanup = null;
    }
    if (this.connectionCleanup) {
      this.connectionCleanup();
      this.connectionCleanup = null;
    }
  }

  private detachReader(): void {
    if (this.readerCleanup) {
      this.readerCleanup();
      this.readerCleanup = null;
    }
    this.reader = null;
  }

  private isActiveNetworkState(): boolean {
    return (
      this.state.kind === "starting" ||
      this.state.kind === "streaming" ||
      this.state.kind === "retrying" ||
      this.state.kind === "finalizing"
    );
  }

  private cancelActiveStreamOnServer(): void {
    const client = this.client;
    const dictationId = this.activeDictationId;
    if (!client || !client.isConnected || !dictationId) {
      return;
    }
    try {
      client.cancelDictationStream(dictationId);
    } catch {
      // Best-effort server cleanup; local teardown still proceeds.
    }
  }

  private invalidateCurrentStream(): void {
    this.clearRetryTimer();
    this.clearFlushTimer();
    this.clearDrainTimer();
    this.generation += 1;
    this.activeDictationId = null;
    this.streamReady = false;
    this.sendSeq = 0;
    this.acknowledgedSeq = -1;
    this.finishing = false;
  }

  private startStream(): void {
    if (!this.reader) {
      return;
    }

    if (!this.client || !this.client.isConnected) {
      this.invalidateCurrentStream();
      this.setState({ kind: "waiting_for_connection" });
      return;
    }

    this.invalidateCurrentStream();
    const generation = this.generation;
    const dictationId = this.createDictationId();
    this.activeDictationId = dictationId;

    if (this.retryAttempt === 0) {
      this.setState(this.finalizeRequested ? { kind: "finalizing" } : { kind: "starting" });
    }

    void this.runStartStream(generation, dictationId, this.reader.format);
  }

  private async runStartStream(
    generation: number,
    dictationId: string,
    format: string,
  ): Promise<void> {
    const client = this.client;
    if (!client) {
      return;
    }

    try {
      await client.startDictationStream(dictationId, format, {
        timeoutMs: this.startTimeoutMs,
      });
    } catch (error) {
      if (this.generation !== generation) {
        return;
      }
      this.handleTransportError(error);
      return;
    }

    if (this.generation !== generation || !this.reader) {
      return;
    }

    this.streamReady = true;
    if (!this.finalizeRequested) {
      this.setState({ kind: "streaming" });
    } else if (this.retryAttempt === 0) {
      this.setState({ kind: "finalizing" });
    }

    this.flush(generation);
  }

  private handleReaderUpdate(): void {
    if (!this.reader || !this.streamReady || !this.activeDictationId || this.finishing) {
      return;
    }
    this.flush(this.generation);
  }

  private isStreamActive(generation: number): boolean {
    return (
      this.generation === generation &&
      this.streamReady &&
      this.activeDictationId !== null &&
      this.reader !== null
    );
  }

  private flush(generation: number): void {
    if (!this.isStreamActive(generation)) {
      return;
    }

    if (!this.client || !this.client.isConnected) {
      this.handleTransportError(
        new DaemonConnectionError("Transport not connected", "DAEMON_CONNECTION_LOST"),
      );
      return;
    }

    let sent = 0;
    while (
      this.reader &&
      this.sendSeq < this.reader.getChunkCount() &&
      sent < MAX_CHUNKS_PER_FLUSH_TURN
    ) {
      if (!this.isStreamActive(generation) || !this.activeDictationId) {
        return;
      }

      if (!this.client || !this.client.isConnected) {
        this.handleTransportError(
          new DaemonConnectionError("Transport not connected", "DAEMON_CONNECTION_LOST"),
        );
        return;
      }

      const seq = this.sendSeq;
      const audio = this.reader.getChunkBase64(seq);
      if (audio === null) {
        break;
      }

      this.sendSeq = seq + 1;
      sent += 1;
      void this.sendChunk(generation, this.activeDictationId, seq, audio, this.reader.format);
    }

    if (!this.isStreamActive(generation) || !this.reader) {
      return;
    }

    if (this.sendSeq < this.reader.getChunkCount()) {
      this.scheduleFlush(generation);
      return;
    }

    this.maybeFinishOrWaitForDrain(generation);
  }

  private async sendChunk(
    generation: number,
    dictationId: string,
    seq: number,
    audio: string,
    format: string,
  ): Promise<void> {
    const client = this.client;
    if (!client) {
      return;
    }

    try {
      await client.sendDictationStreamChunk(dictationId, seq, audio, format);
    } catch (error) {
      if (this.generation !== generation) {
        return;
      }
      this.handleTransportError(error);
    }
  }

  private maybeFinishOrWaitForDrain(generation: number): void {
    if (
      this.generation !== generation ||
      !this.finalizeRequested ||
      this.finishing ||
      !this.streamReady ||
      !this.activeDictationId ||
      !this.reader
    ) {
      return;
    }

    const chunkCount = this.reader.getChunkCount();
    if (chunkCount === 0) {
      this.cancelActiveStreamOnServer();
      this.invalidateCurrentStream();
      this.finalizeRequested = false;
      this.retryAttempt = 0;
      this.lastRetryReason = null;
      this.setState({ kind: "empty", reason: "no-audio" });
      return;
    }

    if (this.sendSeq < chunkCount) {
      this.scheduleFlush(generation);
      return;
    }

    const finalSeq = chunkCount - 1;
    if (this.acknowledgedSeq < finalSeq) {
      this.armDrainTimer(generation);
      return;
    }

    this.clearDrainTimer();
    this.finishing = true;
    void this.runFinishStream(generation, this.activeDictationId, finalSeq);
  }

  private async runFinishStream(
    generation: number,
    dictationId: string,
    finalSeq: number,
  ): Promise<void> {
    const client = this.client;
    if (!client) {
      return;
    }

    let result: { dictationId: string; text: string };
    try {
      result = await client.finishDictationStream(dictationId, finalSeq);
    } catch (error) {
      if (this.generation !== generation) {
        return;
      }
      this.handleTransportError(error);
      return;
    }

    if (this.generation !== generation) {
      return;
    }

    this.invalidateCurrentStream();
    this.finalizeRequested = false;
    this.retryAttempt = 0;
    this.lastRetryReason = null;

    const trimmed = result.text.trim();
    if (trimmed.length === 0) {
      this.setState({ kind: "empty", reason: "no-transcript" });
      return;
    }

    this.setState({ kind: "completed", text: trimmed });
  }

  private handleTransportError(error: unknown): void {
    this.invalidateCurrentStream();

    if (!this.reader) {
      this.setState({ kind: "idle" });
      return;
    }

    const reason = toErrorMessage(error);
    const isSealed = this.finalizeRequested || this.reader.isSealed();

    if (error instanceof DictationStreamError && !error.retryable) {
      this.setState(
        isSealed
          ? { kind: "failed", reason, retryable: false }
          : { kind: "paused_after_retries", reason, retryable: false },
      );
      return;
    }

    const isDisconnected = !this.client || !this.client.isConnected || isDisconnectError(error);
    if (isDisconnected) {
      this.setState({ kind: "waiting_for_connection" });
      return;
    }

    if (this.retryAttempt < MAX_RETRY_ATTEMPTS) {
      this.retryAttempt += 1;
      this.lastRetryReason = reason;
      const delayMs = this.computeBackoffDelayMs(this.retryAttempt);
      this.setState({
        kind: "retrying",
        attempt: this.retryAttempt,
        maxAttempts: MAX_RETRY_ATTEMPTS,
        reason,
      });
      this.scheduleRetry(delayMs);
      return;
    }

    this.setState(
      isSealed
        ? { kind: "failed", reason, retryable: true }
        : { kind: "paused_after_retries", reason, retryable: true },
    );
  }

  private handleRawMessage(message: SessionOutboundMessage): void {
    if (message.type === "dictation_stream_ack") {
      this.handleAck(message);
    } else if (message.type === "dictation_stream_error") {
      this.handleStreamError(message);
    } else if (message.type === "dictation_stream_partial") {
      this.handlePartial(message);
    }
  }

  private handleAck(message: DictationStreamAckMessage): void {
    if (message.payload.dictationId !== this.activeDictationId) {
      return;
    }
    if (message.payload.ackSeq <= this.acknowledgedSeq) {
      return;
    }
    this.acknowledgedSeq = message.payload.ackSeq;
    if (this.finalizeRequested && this.streamReady && !this.finishing) {
      this.clearDrainTimer();
      this.maybeFinishOrWaitForDrain(this.generation);
    }
  }

  private handleStreamError(message: DictationStreamErrorMessage): void {
    if (message.payload.dictationId !== this.activeDictationId) {
      return;
    }
    const error = new DictationStreamError(message.payload.error, {
      retryable: message.payload.retryable,
      ...(message.payload.reasonCode !== undefined
        ? { reasonCode: message.payload.reasonCode }
        : {}),
      ...(message.payload.missingModelIds !== undefined
        ? { missingModelIds: [...message.payload.missingModelIds] }
        : {}),
    });
    this.handleTransportError(error);
  }

  private handlePartial(message: DictationStreamPartialMessage): void {
    if (message.payload.dictationId !== this.activeDictationId) {
      return;
    }
    this.onPartialTranscript?.(message.payload.text);
  }

  private handleConnectionStatus(status: string): void {
    if (!this.reader) {
      return;
    }

    if (status === "connected") {
      const canResumePaused = this.state.kind === "paused_after_retries" && this.state.retryable;
      if (this.state.kind === "waiting_for_connection" || canResumePaused) {
        this.retryAttempt = 0;
        this.lastRetryReason = null;
        this.startStream();
      }
      return;
    }

    if (this.isActiveNetworkState()) {
      this.invalidateCurrentStream();
      this.setState({ kind: "waiting_for_connection" });
    }
  }

  private computeBackoffDelayMs(attempt: number): number {
    const index = Math.min(attempt - 1, this.backoffBaseDelaysMs.length - 1);
    const baseMs = this.backoffBaseDelaysMs[index];
    const jitterMs = Math.round(baseMs * this.jitterFactor * this.random());
    return baseMs + jitterMs;
  }

  private scheduleRetry(delayMs: number): void {
    this.clearRetryTimer();
    const generation = this.generation;
    this.retryTimer = this.clock.setTimeout(() => {
      this.retryTimer = null;
      if (this.generation !== generation || !this.reader) {
        return;
      }
      this.startStream();
    }, delayMs);
  }

  private scheduleFlush(generation: number): void {
    if (this.flushTimer) {
      return;
    }
    this.flushTimer = this.clock.setTimeout(() => {
      this.flushTimer = null;
      this.flush(generation);
    }, 0);
  }

  private armDrainTimer(generation: number): void {
    if (this.drainTimer) {
      return;
    }
    this.drainTimer = this.clock.setTimeout(() => {
      this.drainTimer = null;
      if (this.generation !== generation) {
        return;
      }
      this.handleTransportError(
        new DictationStreamError("Timed out waiting for dictation stream delivery", {
          retryable: true,
          reasonCode: "DICTATION_DRAIN_TIMEOUT",
        }),
      );
    }, this.drainIdleTimeoutMs);
  }

  private clearRetryTimer(): void {
    if (!this.retryTimer) {
      return;
    }
    this.retryTimer.cancel();
    this.retryTimer = null;
  }

  private clearFlushTimer(): void {
    if (!this.flushTimer) {
      return;
    }
    this.flushTimer.cancel();
    this.flushTimer = null;
  }

  private clearDrainTimer(): void {
    if (!this.drainTimer) {
      return;
    }
    this.drainTimer.cancel();
    this.drainTimer = null;
  }

  private setState(next: TransportState): void {
    if (areTransportStatesEqual(this.state, next)) {
      return;
    }
    this.state = next;
    for (const listener of Array.from(this.stateListeners)) {
      listener(next);
    }
  }
}
