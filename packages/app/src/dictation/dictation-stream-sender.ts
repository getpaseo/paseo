import { generateMessageId } from "@/types/stream";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { i18n } from "@/i18n/i18next";

const MAX_CHUNKS_PER_FLUSH_TURN = 128;
const DICTATION_DRAIN_IDLE_TIMEOUT_MS = 30_000;

const waitForNextFlushTurn = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

type DictationStreamAckMessage = Extract<SessionOutboundMessage, { type: "dictation_stream_ack" }>;
type DictationStreamErrorMessage = Extract<
  SessionOutboundMessage,
  { type: "dictation_stream_error" }
>;

interface DrainWaitResult {
  kind: "signaled" | "timed-out";
}

export interface DictationStreamClient {
  readonly isConnected: boolean;
  startDictationStream(dictationId: string, format: string): Promise<void>;
  sendDictationStreamChunk(dictationId: string, seq: number, audio: string, format: string): void;
  finishDictationStream(
    dictationId: string,
    finalSeq: number,
  ): Promise<{ dictationId: string; text: string }>;
  cancelDictationStream(dictationId: string): void;
  subscribeRawMessages(handler: (message: SessionOutboundMessage) => void): () => void;
}

export interface DictationStreamSenderParams {
  client: DictationStreamClient | null;
  format: string;
  createDictationId?: () => string;
}

interface DictationFinishResult {
  dictationId: string;
  text: string;
}

/**
 * Small, non-React state machine for dictation streaming.
 *
 * Responsibilities:
 * - Maintain an ordered buffer of base64 PCM segments
 * - Start/restart a dictation stream (dictationId)
 * - Send missing segments (seq) when connected
 * - Finish/cancel the stream
 *
 * This class intentionally keeps sending synchronous (no internal async mutex),
 * so enqueues can't "miss" a flush due to in-flight await/coalescing bugs.
 */
export class DictationStreamSender {
  private client: DictationStreamClient | null = null;
  private readonly format: string;
  private readonly createDictationId: () => string;

  private dictationId: string | null = null;
  private sendSeq = 0;
  private acknowledgedSeq = -1;
  private segments: string[] = [];
  private streamReady = false;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private drainWaiters: Array<() => void> = [];
  private clientCleanup: (() => void) | null = null;

  private startGeneration = 0;
  private startPromise: Promise<void> | null = null;
  private streamError: Error | null = null;

  constructor(params: DictationStreamSenderParams) {
    this.format = params.format;
    this.createDictationId = params.createDictationId ?? generateMessageId;
    this.setClient(params.client);
  }

  setClient(client: DictationStreamClient | null): void {
    if (this.client === client) {
      return;
    }

    if (this.clientCleanup) {
      this.clientCleanup();
      this.clientCleanup = null;
    }
    this.resetStreamForReplay();
    this.client = client;

    if (!client) {
      return;
    }

    this.clientCleanup = client.subscribeRawMessages((message) => {
      if (message.type === "dictation_stream_ack") {
        this.handleAck(message);
      } else if (message.type === "dictation_stream_error") {
        this.handleStreamError(message);
      }
    });
  }

  getDictationId(): string | null {
    return this.dictationId;
  }

  getSegmentCount(): number {
    return this.segments.length;
  }

  dispose(): void {
    this.setClient(null);
  }

  getFinalSeq(): number {
    return this.segments.length - 1;
  }

  /** The recorded base64 PCM segments, in order. Retry and save both read the same audio. */
  getSegments(): readonly string[] {
    return this.segments.slice();
  }

  hasSegments(): boolean {
    return this.segments.length > 0;
  }

  clearAll(): void {
    this.resetStreamForReplay();
    this.segments = [];
  }

  resetStreamForReplay(): void {
    this.clearScheduledFlush();
    this.dictationId = null;
    this.sendSeq = 0;
    this.acknowledgedSeq = -1;
    this.streamReady = false;
    this.startPromise = null;
    this.streamError = null;
    this.startGeneration += 1;
    this.resolveDrainWaiters();
  }

  enqueueSegment(base64Pcm: string): void {
    this.segments.push(base64Pcm);

    const client = this.client;
    if (!client?.isConnected) {
      return;
    }

    if (!this.dictationId) {
      if (!this.startPromise) {
        void this.restartStream("enqueue").catch((error) => {
          console.error("[DictationStreamSender] Failed to start stream from enqueue", error);
        });
      }
      return;
    }

    this.flush();
  }

  flush(): number {
    const client = this.client;
    const dictationId = this.dictationId;
    if (!client?.isConnected || !dictationId || !this.streamReady) {
      if (!client?.isConnected && this.hasPendingSegments()) {
        this.invalidateStream();
      }
      return 0;
    }

    let sent = 0;
    while (this.sendSeq < this.segments.length && sent < MAX_CHUNKS_PER_FLUSH_TURN) {
      const seq = this.sendSeq;
      const audio = this.segments[seq];
      try {
        client.sendDictationStreamChunk(dictationId, seq, audio, this.format);
      } catch {
        this.invalidateStream();
        return sent;
      }
      this.sendSeq = seq + 1;
      sent += 1;
    }

    if (this.hasPendingSegments()) {
      this.scheduleFlush();
    } else {
      this.resolveDrainWaiters();
    }
    return sent;
  }

  async restartStream(reason: string): Promise<void> {
    const client = this.client;
    if (!client?.isConnected) {
      return;
    }

    this.startGeneration += 1;
    const generation = this.startGeneration;

    const dictationId = this.createDictationId();
    this.dictationId = dictationId;
    this.sendSeq = 0;
    this.acknowledgedSeq = -1;
    this.streamReady = false;
    this.streamError = null;

    const start = (async () => {
      await client.startDictationStream(dictationId, this.format);
      if (this.startGeneration !== generation) {
        return;
      }
      if (this.dictationId !== dictationId) {
        return;
      }
      this.streamReady = true;
      this.flush();
    })()
      .catch((error) => {
        // If starting failed, keep the segments for retry but clear the stream so finish can error cleanly.
        if (this.startGeneration === generation && this.dictationId === dictationId) {
          this.dictationId = null;
          this.sendSeq = 0;
          this.acknowledgedSeq = -1;
          this.streamReady = false;
          this.resolveDrainWaiters();
        }
        throw error;
      })
      .finally(() => {
        if (this.startPromise === start) {
          this.startPromise = null;
        }
      });

    this.startPromise = start;
    await start;
    void reason;
  }

  async finish(finalSeq: number): Promise<DictationFinishResult> {
    const client = this.client;
    if (!client) {
      throw new Error(i18n.t("common.errors.daemonClientUnavailable"));
    }
    if (!client.isConnected) {
      throw new Error(i18n.t("common.errors.daemonClientDisconnected"));
    }

    if (!this.dictationId) {
      await this.restartStream("finalize");
    }
    if (this.startPromise) {
      await this.startPromise;
    }

    const dictationId = this.dictationId;
    if (!dictationId || !this.streamReady) {
      throw new Error("Failed to start dictation stream");
    }

    this.flush();
    await this.waitForFlushDrain(finalSeq);
    return client.finishDictationStream(dictationId, finalSeq);
  }

  cancel(): void {
    const client = this.client;
    const dictationId = this.dictationId;
    if (client?.isConnected && dictationId) {
      client.cancelDictationStream(dictationId);
    }
    this.resetStreamForReplay();
  }

  private hasPendingSegments(): boolean {
    return this.sendSeq < this.segments.length;
  }

  private hasPendingDelivery(finalSeq: number): boolean {
    return this.hasPendingSegments() || this.acknowledgedSeq < finalSeq;
  }

  private handleAck(message: DictationStreamAckMessage): void {
    if (message.payload.dictationId !== this.dictationId) {
      return;
    }
    if (message.payload.ackSeq <= this.acknowledgedSeq) {
      return;
    }
    this.acknowledgedSeq = message.payload.ackSeq;
    this.resolveDrainWaiters();
  }

  // The daemon drops a stream after an error and answers later chunks with
  // errors instead of acks, so waiting for delivery can only time out.
  private handleStreamError(message: DictationStreamErrorMessage): void {
    if (message.payload.dictationId !== this.dictationId || this.streamError) {
      return;
    }
    this.streamError = new Error(message.payload.error);
    this.resolveDrainWaiters();
  }

  private throwStreamError(): void {
    const error = this.streamError;
    if (!error) {
      return;
    }
    this.invalidateStream();
    throw error;
  }

  private invalidateStream(): void {
    this.resetStreamForReplay();
  }

  private scheduleFlush(): void {
    if (this.flushTimer) {
      return;
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, 0);
  }

  private clearScheduledFlush(): void {
    if (!this.flushTimer) {
      return;
    }
    clearTimeout(this.flushTimer);
    this.flushTimer = null;
  }

  private async waitForFlushDrain(finalSeq: number): Promise<void> {
    while (this.hasPendingDelivery(finalSeq)) {
      this.throwStreamError();
      const client = this.client;
      if (!client?.isConnected || !this.dictationId || !this.streamReady) {
        throw new Error("Failed to flush dictation stream");
      }
      const result = await this.waitForDrainSignal();
      this.throwStreamError();
      if (result.kind === "timed-out") {
        this.invalidateStream();
        throw new Error("Timed out waiting for dictation stream delivery");
      }
      await waitForNextFlushTurn();
    }
  }

  private waitForDrainSignal(): Promise<DrainWaitResult> {
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    let waiter: (() => void) | null = null;
    const signal = new Promise<"signaled">((resolve) => {
      waiter = () => resolve("signaled");
      this.drainWaiters.push(waiter);
    });
    const timeout = new Promise<"timed-out">((resolve) => {
      timeoutHandle = setTimeout(() => resolve("timed-out"), DICTATION_DRAIN_IDLE_TIMEOUT_MS);
    });

    return Promise.race([signal, timeout])
      .finally(() => {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
        }
        if (waiter) {
          this.drainWaiters = this.drainWaiters.filter((candidate) => candidate !== waiter);
        }
      })
      .then((kind) => ({ kind }));
  }

  private resolveDrainWaiters(): void {
    const waiters = this.drainWaiters;
    this.drainWaiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  }
}
