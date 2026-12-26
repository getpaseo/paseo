import {
  DictationStreamError,
  type ConnectionState,
  type StartDictationStreamOptions,
} from "@getpaseo/client";
import type { AudioBufferReader } from "./local-audio-recording";

export const DEFAULT_START_TIMEOUT_MS = 15_000;
export const MAX_RETRY_ATTEMPTS = 3;

const RETRY_BACKOFF_BASE_MS = [1_000, 2_000, 4_000] as const;
const RETRY_JITTER_RATIO = 0.25;
const MAX_CHUNKS_PER_FLUSH_TURN = 128;
const FALLBACK_ERROR_REASON = "Dictation transcription failed";

export type TransportEmptyReason = "no-audio" | "no-transcript";

/** Whether the microphone stopped early or the recorded audio could not be transcribed. */
export type TransportFailureCause = "capture" | "transcription";

export type TransportState =
  | { kind: "idle" }
  | { kind: "waiting_for_connection" }
  | { kind: "starting" }
  | { kind: "streaming" }
  | { kind: "retrying"; attempt: number; maxAttempts: 3; reason: string }
  | { kind: "finalizing" }
  | { kind: "paused_after_retries"; reason: string; retryable: boolean }
  | { kind: "failed"; cause: TransportFailureCause; reason: string; retryable: boolean }
  | { kind: "empty"; reason: TransportEmptyReason }
  | { kind: "completed"; text: string };

export type DictationTransportStreamEvent =
  | { type: "ack"; dictationId: string; ackSeq: number }
  | { type: "partial"; dictationId: string; text: string }
  | { type: "error"; dictationId: string; error: DictationStreamError };

export interface DictationTransportClient {
  readonly isConnected: boolean;
  startDictationStream(
    dictationId: string,
    format: string,
    options?: StartDictationStreamOptions,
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
  /** Must deliver the current connection status synchronously upon subscription. */
  subscribeConnectionStatus(listener: (status: ConnectionState) => void): () => void;
  subscribeStreamEvents(listener: (event: DictationTransportStreamEvent) => void): () => void;
  isDisconnectError(error: unknown): boolean;
}

export type TransportTimerScheduler = (callback: () => void, delayMs: number) => () => void;

export interface DictationTranscriptionTransportOptions {
  client: DictationTransportClient | null;
  startTimeoutMs?: number;
  createDictationId?: () => string;
  scheduleTimer?: TransportTimerScheduler;
  random?: () => number;
}

function defaultCreateDictationId(): string {
  return `dict_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
}

function defaultScheduleTimer(callback: () => void, delayMs: number): () => void {
  const handle = setTimeout(callback, delayMs);
  return () => clearTimeout(handle);
}

function extractErrorReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const trimmed = message.trim();
  return trimmed.length > 0 ? trimmed : FALLBACK_ERROR_REASON;
}

function computeRetryDelayMs(attempt: number, random: () => number): number {
  const index = Math.min(Math.max(attempt - 1, 0), RETRY_BACKOFF_BASE_MS.length - 1);
  const baseMs = RETRY_BACKOFF_BASE_MS[index];
  const sample = Math.min(1, Math.max(0, random()));
  return baseMs + Math.round(baseMs * RETRY_JITTER_RATIO * sample);
}

function isInFlightKind(kind: TransportState["kind"]): boolean {
  return (
    kind === "starting" || kind === "streaming" || kind === "retrying" || kind === "finalizing"
  );
}

function isSameTransportState(a: TransportState, b: TransportState): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  if (a.kind === "retrying" && b.kind === "retrying") {
    return a.attempt === b.attempt && a.reason === b.reason;
  }
  if (a.kind === "paused_after_retries" && b.kind === "paused_after_retries") {
    return a.reason === b.reason && a.retryable === b.retryable;
  }
  if (a.kind === "failed" && b.kind === "failed") {
    return a.reason === b.reason && a.retryable === b.retryable;
  }
  if (a.kind === "empty" && b.kind === "empty") {
    return a.reason === b.reason;
  }
  if (a.kind === "completed" && b.kind === "completed") {
    return a.text === b.text;
  }
  return true;
}

export class DictationTranscriptionTransport {
  private readonly startTimeoutMs: number;
  private readonly createDictationId: () => string;
  private readonly scheduleTimer: TransportTimerScheduler;
  private readonly random: () => number;

  private client: DictationTransportClient | null = null;
  private unsubscribeConnection: (() => void) | null = null;
  private unsubscribeStreamEvents: (() => void) | null = null;
  private reader: AudioBufferReader | null = null;
  private unsubscribeReader: (() => void) | null = null;

  private state: TransportState = { kind: "idle" };
  private readonly listeners = new Set<(state: TransportState) => void>();
  private readonly partialListeners = new Set<(text: string) => void>();

  private streamEpoch = 0;
  private activeDictationId: string | null = null;
  private streamStarted = false;
  private nextSeq = 0;
  private highestProgressSeq = -1;
  private retryAttempt = 0;
  private finalizeRequested = false;
  private latestPartialText = "";

  private cancelRetryTimer: (() => void) | null = null;
  private cancelFlushYield: (() => void) | null = null;
  private flushingEpoch: number | null = null;
  private flushPromise: Promise<boolean> | null = null;

  constructor(options: DictationTranscriptionTransportOptions) {
    this.startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
    this.createDictationId = options.createDictationId ?? defaultCreateDictationId;
    this.scheduleTimer = options.scheduleTimer ?? defaultScheduleTimer;
    this.random = options.random ?? Math.random;
    this.setClient(options.client);
  }

  getState(): TransportState {
    return this.state;
  }

  getActiveDictationId(): string | null {
    return this.activeDictationId;
  }

  getLatestPartialText(): string {
    return this.latestPartialText;
  }

  subscribe(listener: (state: TransportState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribePartial(listener: (text: string) => void): () => void {
    this.partialListeners.add(listener);
    return () => {
      this.partialListeners.delete(listener);
    };
  }

  setClient(client: DictationTransportClient | null): void {
    if (this.client === client) {
      return;
    }

    this.detachClientSubscriptions();
    if (this.reader !== null && isInFlightKind(this.state.kind)) {
      this.enterWaitingForConnection({ cancelOnServer: true });
    }

    this.client = client;
    if (client === null) {
      return;
    }

    this.unsubscribeStreamEvents = client.subscribeStreamEvents((event) =>
      this.handleStreamEvent(event),
    );
    this.unsubscribeConnection = client.subscribeConnectionStatus((status) =>
      this.handleConnectionStatus(status),
    );
  }

  attach(reader: AudioBufferReader): void {
    this.clearRetryTimer();
    this.invalidateActiveStream({ cancelOnServer: true });
    this.detachReader();

    this.reader = reader;
    this.retryAttempt = 0;
    this.highestProgressSeq = -1;
    this.finalizeRequested = reader.isSealed();
    this.unsubscribeReader = reader.subscribe(() => this.handleReaderUpdate());

    void this.startStream();
  }

  requestFinalizeWithFreshRetryBudget(): void {
    if (this.reader === null) {
      return;
    }
    if (this.reader.getChunkCount() === 0) {
      this.enterEmptyNoAudio();
      return;
    }
    const isFinishing = this.finalizeRequested && this.streamStarted;
    if (isFinishing || this.state.kind === "finalizing" || this.state.kind === "completed") {
      return;
    }

    this.finalizeRequested = true;
    this.retryAttempt = 0;
    this.clearRetryTimer();

    if (this.client === null || !this.client.isConnected) {
      this.enterWaitingForConnection({ cancelOnServer: false });
      return;
    }

    if (this.activeDictationId !== null && this.streamStarted) {
      const dictationId = this.activeDictationId;
      const epoch = this.streamEpoch;
      this.setState({ kind: "finalizing" });
      void this.finishActiveStream(dictationId, epoch);
      return;
    }

    this.invalidateActiveStream({ cancelOnServer: true });
    void this.startStream();
  }

  failCapture(reason: string, fallbackReader?: AudioBufferReader): boolean {
    this.clearRetryTimer();
    this.invalidateActiveStream({ cancelOnServer: true });

    if (this.reader === null && fallbackReader !== undefined) {
      this.reader = fallbackReader;
      this.unsubscribeReader = fallbackReader.subscribe(() => this.handleReaderUpdate());
    }

    if (this.reader === null || this.reader.getChunkCount() === 0) {
      this.detachReader();
      this.retryAttempt = 0;
      this.highestProgressSeq = -1;
      this.finalizeRequested = false;
      this.setState({ kind: "idle" });
      return false;
    }

    const trimmed = reason.trim();
    this.finalizeRequested = true;
    this.retryAttempt = 0;
    this.setState({
      kind: "failed",
      cause: "capture",
      reason: trimmed.length > 0 ? trimmed : FALLBACK_ERROR_REASON,
      retryable: true,
    });
    return true;
  }

  cancel(): void {
    this.clearRetryTimer();
    this.invalidateActiveStream({ cancelOnServer: true });
    this.detachReader();
    this.retryAttempt = 0;
    this.highestProgressSeq = -1;
    this.finalizeRequested = false;
    this.setState({ kind: "idle" });
  }

  reset(): void {
    this.cancel();
  }

  dispose(): void {
    this.cancel();
    this.detachClientSubscriptions();
    this.client = null;
    this.listeners.clear();
    this.partialListeners.clear();
  }

  private detachClientSubscriptions(): void {
    this.unsubscribeConnection?.();
    this.unsubscribeConnection = null;
    this.unsubscribeStreamEvents?.();
    this.unsubscribeStreamEvents = null;
  }

  private detachReader(): void {
    this.unsubscribeReader?.();
    this.unsubscribeReader = null;
    this.reader = null;
  }

  private clearRetryTimer(): void {
    this.cancelRetryTimer?.();
    this.cancelRetryTimer = null;
  }

  private enterWaitingForConnection(options: { cancelOnServer: boolean }): void {
    this.clearRetryTimer();
    this.invalidateActiveStream(options);
    this.setState({ kind: "waiting_for_connection" });
  }

  private enterEmptyNoAudio(): void {
    this.clearRetryTimer();
    this.invalidateActiveStream({ cancelOnServer: true });
    this.finalizeRequested = true;
    this.setState({ kind: "empty", reason: "no-audio" });
  }

  private invalidateActiveStream(options: { cancelOnServer: boolean }): void {
    const previousDictationId = this.activeDictationId;
    this.streamEpoch += 1;
    this.activeDictationId = null;
    this.streamStarted = false;
    this.nextSeq = 0;
    this.latestPartialText = "";
    this.flushingEpoch = null;
    this.flushPromise = null;
    if (this.cancelFlushYield !== null) {
      const cancelYield = this.cancelFlushYield;
      this.cancelFlushYield = null;
      cancelYield();
    }
    if (options.cancelOnServer && previousDictationId !== null && this.client?.isConnected) {
      try {
        this.client.cancelDictationStream(previousDictationId);
      } catch {
        // Best-effort cleanup when transport disconnects concurrently.
      }
    }
  }

  private isCurrentStream(dictationId: string, epoch: number): boolean {
    return this.streamEpoch === epoch && this.activeDictationId === dictationId;
  }

  private setState(next: TransportState): void {
    if (isSameTransportState(this.state, next)) {
      return;
    }
    this.state = next;
    for (const listener of this.listeners) {
      listener(next);
    }
  }

  private handleReaderUpdate(): void {
    if (this.finalizeRequested || !this.streamStarted || this.activeDictationId === null) {
      return;
    }
    void this.ensureChunksFlushed(this.activeDictationId, this.streamEpoch);
  }

  private handleConnectionStatus(status: ConnectionState): void {
    if (this.reader === null) {
      return;
    }
    if (status.status !== "connected") {
      if (isInFlightKind(this.state.kind)) {
        this.enterWaitingForConnection({ cancelOnServer: false });
      }
      return;
    }

    const canResume =
      this.state.kind === "waiting_for_connection" ||
      (this.state.kind === "paused_after_retries" && this.state.retryable);
    if (!canResume) {
      return;
    }

    this.retryAttempt = 0;
    if (this.reader.isSealed()) {
      this.finalizeRequested = true;
    }
    void this.startStream();
  }

  private handleStreamEvent(event: DictationTransportStreamEvent): void {
    if (this.activeDictationId === null || event.dictationId !== this.activeDictationId) {
      return;
    }

    if (event.type === "ack") {
      // Reset retries only when server acks strictly new chunk progress, preventing infinite
      // loops when non-blocking ack(-1) or replayed acks precede repeated STT failures.
      if (event.ackSeq >= 0 && event.ackSeq > this.highestProgressSeq) {
        this.highestProgressSeq = event.ackSeq;
        this.retryAttempt = 0;
        this.showStreamProgress();
      }
      return;
    }

    if (event.type === "partial") {
      this.latestPartialText = event.text;
      for (const listener of this.partialListeners) {
        listener(event.text);
      }
      return;
    }

    this.handleStreamFailure(event.error, this.streamEpoch, { cancelOnServer: false });
  }

  private async startStream(): Promise<void> {
    if (this.reader === null) {
      return;
    }
    if (this.finalizeRequested && this.reader.getChunkCount() === 0) {
      this.enterEmptyNoAudio();
      return;
    }
    const client = this.client;
    if (client === null || !client.isConnected) {
      this.enterWaitingForConnection({ cancelOnServer: false });
      return;
    }

    this.clearRetryTimer();
    this.invalidateActiveStream({ cancelOnServer: false });

    const epoch = this.streamEpoch;
    const dictationId = this.createDictationId();
    this.activeDictationId = dictationId;
    this.streamStarted = false;
    this.nextSeq = 0;

    if (this.retryAttempt === 0) {
      if (this.finalizeRequested) {
        this.setState({ kind: "finalizing" });
      } else {
        this.setState({ kind: "starting" });
      }
    }

    try {
      await client.startDictationStream(dictationId, this.reader.format, {
        timeoutMs: this.startTimeoutMs,
      });
    } catch (error) {
      if (this.isCurrentStream(dictationId, epoch)) {
        this.handleStreamFailure(error, epoch, { cancelOnServer: true });
      }
      return;
    }

    if (!this.isCurrentStream(dictationId, epoch)) {
      return;
    }

    this.streamStarted = true;
    this.showStreamProgress();
    if (this.finalizeRequested) {
      await this.finishActiveStream(dictationId, epoch);
      return;
    }
    await this.ensureChunksFlushed(dictationId, epoch);
  }

  /**
   * An accepted start does not end a retry: the replay can hit the same failure again. The retry
   * stays visible until the server takes audio past the point where the last attempt failed.
   */
  private showStreamProgress(): void {
    if (!this.streamStarted || this.retryAttempt > 0) {
      return;
    }
    this.setState({ kind: this.finalizeRequested ? "finalizing" : "streaming" });
  }

  private ensureChunksFlushed(dictationId: string, epoch: number): Promise<boolean> {
    if (this.flushingEpoch === epoch && this.flushPromise !== null) {
      return this.flushPromise;
    }
    if (
      !this.isCurrentStream(dictationId, epoch) ||
      this.reader === null ||
      this.nextSeq >= this.reader.getChunkCount()
    ) {
      return Promise.resolve(this.isCurrentStream(dictationId, epoch) && this.reader !== null);
    }

    const promise = this.runFlushLoop(dictationId, epoch);
    this.flushingEpoch = epoch;
    this.flushPromise = promise;
    return promise;
  }

  private async runFlushLoop(dictationId: string, epoch: number): Promise<boolean> {
    let sentInTurn = 0;

    try {
      while (this.isCurrentStream(dictationId, epoch) && this.reader !== null) {
        if (this.nextSeq >= this.reader.getChunkCount()) {
          return true;
        }
        const client = this.client;
        if (client === null || !client.isConnected) {
          this.enterWaitingForConnection({ cancelOnServer: false });
          return false;
        }

        const seq = this.nextSeq;
        const base64 = this.reader.getChunkBase64(seq);
        if (base64 === null) {
          return false;
        }

        try {
          await client.sendDictationStreamChunk(dictationId, seq, base64, this.reader.format);
        } catch (error) {
          if (this.isCurrentStream(dictationId, epoch)) {
            this.handleStreamFailure(error, epoch, { cancelOnServer: true });
          }
          return false;
        }

        if (!this.isCurrentStream(dictationId, epoch)) {
          return false;
        }

        this.nextSeq = seq + 1;
        sentInTurn += 1;

        if (sentInTurn >= MAX_CHUNKS_PER_FLUSH_TURN && this.nextSeq < this.reader.getChunkCount()) {
          sentInTurn = 0;
          if (!(await this.yieldFlushTurn(epoch))) {
            return false;
          }
        }
      }

      return false;
    } finally {
      if (this.flushingEpoch === epoch) {
        this.flushPromise = null;
        this.flushingEpoch = null;
      }
    }
  }

  private yieldFlushTurn(epoch: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const settle = (value: boolean) => {
        if (settled) {
          return;
        }
        settled = true;
        this.cancelFlushYield = null;
        resolve(value);
      };
      const cancelTimer = this.scheduleTimer(() => settle(this.streamEpoch === epoch), 0);
      this.cancelFlushYield = () => {
        cancelTimer();
        settle(false);
      };
    });
  }

  private async finishActiveStream(dictationId: string, epoch: number): Promise<void> {
    while (
      this.isCurrentStream(dictationId, epoch) &&
      this.reader !== null &&
      this.nextSeq < this.reader.getChunkCount()
    ) {
      const flushed = await this.ensureChunksFlushed(dictationId, epoch);
      if (!flushed) {
        return;
      }
    }

    if (!this.isCurrentStream(dictationId, epoch) || this.reader === null) {
      return;
    }

    const chunkCount = this.reader.getChunkCount();
    if (chunkCount === 0) {
      this.enterEmptyNoAudio();
      return;
    }
    const client = this.client;
    if (client === null || !client.isConnected) {
      this.enterWaitingForConnection({ cancelOnServer: false });
      return;
    }

    let result: { dictationId: string; text: string };
    try {
      result = await client.finishDictationStream(dictationId, chunkCount - 1);
    } catch (error) {
      if (this.isCurrentStream(dictationId, epoch)) {
        this.handleStreamFailure(error, epoch, { cancelOnServer: true });
      }
      return;
    }

    if (!this.isCurrentStream(dictationId, epoch)) {
      return;
    }

    const fallbackPartial = this.latestPartialText;
    this.invalidateActiveStream({ cancelOnServer: false });
    const trimmed = result.text.trim() || fallbackPartial.trim();
    if (trimmed.length === 0) {
      this.setState({ kind: "empty", reason: "no-transcript" });
      return;
    }
    this.setState({ kind: "completed", text: trimmed });
  }

  private handleStreamFailure(
    error: unknown,
    epoch: number,
    options: { cancelOnServer: boolean },
  ): void {
    if (this.streamEpoch !== epoch || this.reader === null) {
      return;
    }

    const disconnected =
      this.client === null || !this.client.isConnected || this.client.isDisconnectError(error);

    this.clearRetryTimer();
    this.invalidateActiveStream({ cancelOnServer: !disconnected && options.cancelOnServer });

    if (disconnected) {
      this.setState({ kind: "waiting_for_connection" });
      return;
    }

    const reason = extractErrorReason(error);
    const isFinalizing = this.finalizeRequested || this.reader.isSealed();
    const isNonRetryable = error instanceof DictationStreamError && !error.retryable;

    if (!isNonRetryable && this.retryAttempt < MAX_RETRY_ATTEMPTS) {
      this.retryAttempt += 1;
      const scheduledEpoch = this.streamEpoch;
      const delayMs = computeRetryDelayMs(this.retryAttempt, this.random);
      this.setState({
        kind: "retrying",
        attempt: this.retryAttempt,
        maxAttempts: MAX_RETRY_ATTEMPTS,
        reason,
      });
      this.cancelRetryTimer = this.scheduleTimer(() => {
        this.cancelRetryTimer = null;
        if (this.streamEpoch !== scheduledEpoch || this.reader === null) {
          return;
        }
        void this.startStream();
      }, delayMs);
      return;
    }

    const retryable = !isNonRetryable;
    if (isFinalizing) {
      this.setState({ kind: "failed", cause: "transcription", reason, retryable });
      return;
    }
    this.setState({ kind: "paused_after_retries", reason, retryable });
  }
}
