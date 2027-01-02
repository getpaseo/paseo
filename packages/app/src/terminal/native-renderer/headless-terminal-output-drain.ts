import type { TerminalReplayCommitResult } from "@/components/terminal-emulator-contract";
import type { TerminalViewportState } from "./headless-terminal-state";
import { nativeTerminalPerformanceNow } from "./terminal-performance";

export const NATIVE_TERMINAL_PARSE_CHUNK_CHARS = 64 * 1024;

const NATIVE_TERMINAL_PARSE_CHUNKS_PER_TURN = 32;

export interface NativeTerminalParseSample {
  durationMs: number;
  parsedChars: number;
  queuedChars: number;
}

export interface NativeTerminalOutputDrain {
  replay(
    event: import("@getpaseo/client").TerminalReplayEvent,
  ): Promise<TerminalReplayCommitResult> | void;
  enqueueText(text: string): void;
  resize(): void;
  clear(): void;
  flush(): Promise<void>;
  dispose(): void;
  getQueuedChars(): number;
}

export interface NativeTerminalOutputDrainOptions {
  write: (chunk: string) => Promise<void>;
  restoreSize: () => void;
  reset: (size?: { rows: number; cols: number }) => void;
  getViewportState: () => TerminalViewportState | null;
  onPaint: (state: TerminalViewportState) => void;
  onParse?: (sample: NativeTerminalParseSample) => void;
  scheduleWork?: (callback: () => void) => void;
  scheduleFrame?: (callback: () => void) => number;
  cancelFrame?: (frame: number) => void;
  chunkChars?: number;
  chunksPerTurn?: number;
}

function defaultScheduleWork(callback: () => void): void {
  if (typeof queueMicrotask === "function") {
    queueMicrotask(callback);
    return;
  }
  setTimeout(callback, 0);
}

function defaultScheduleFrame(callback: () => void): number {
  if (typeof requestAnimationFrame === "function") {
    return requestAnimationFrame(callback);
  }
  return setTimeout(callback, 16) as unknown as number;
}

function defaultCancelFrame(frame: number): void {
  if (typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(frame);
    return;
  }
  clearTimeout(frame as unknown as ReturnType<typeof setTimeout>);
}

const QUEUE_COMPACT_THRESHOLD = 1024;

interface WriteOperation {
  type: "write";
  chunks: string[];
  chunkHead: number;
  charOffset: number;
}

type DrainOperation =
  | WriteOperation
  | { type: "reset"; size?: { rows: number; cols: number } }
  | { type: "restore-size"; onSettled?: (result: TerminalReplayCommitResult) => void };

function takeNextWriteChunk(operation: WriteOperation, chunkChars: number): string {
  const first = operation.chunks[operation.chunkHead]!;
  const firstRemaining = first.length - operation.charOffset;

  if (firstRemaining >= chunkChars) {
    let chunk: string;
    if (firstRemaining === chunkChars) {
      chunk = operation.charOffset === 0 ? first : first.slice(operation.charOffset);
      operation.chunks[operation.chunkHead] = "";
      operation.chunkHead += 1;
      operation.charOffset = 0;
    } else {
      const end = operation.charOffset + chunkChars;
      chunk = first.slice(operation.charOffset, end);
      operation.charOffset = end;
    }
    if (
      operation.chunkHead < operation.chunks.length &&
      operation.chunkHead >= QUEUE_COMPACT_THRESHOLD &&
      operation.chunkHead * 2 >= operation.chunks.length
    ) {
      operation.chunks = operation.chunks.slice(operation.chunkHead);
      operation.chunkHead = 0;
    }
    return chunk;
  }

  if (operation.chunkHead + 1 === operation.chunks.length) {
    const chunk = operation.charOffset === 0 ? first : first.slice(operation.charOffset);
    operation.chunks[operation.chunkHead] = "";
    operation.chunkHead += 1;
    operation.charOffset = 0;
    return chunk;
  }

  let chunk = "";
  let remaining = chunkChars;
  while (remaining > 0 && operation.chunkHead < operation.chunks.length) {
    const current = operation.chunks[operation.chunkHead]!;
    const available = current.length - operation.charOffset;
    if (available <= remaining) {
      chunk += operation.charOffset === 0 ? current : current.slice(operation.charOffset);
      operation.chunks[operation.chunkHead] = "";
      operation.chunkHead += 1;
      operation.charOffset = 0;
      remaining -= available;
    } else {
      const end = operation.charOffset + remaining;
      chunk += current.slice(operation.charOffset, end);
      operation.charOffset = end;
      remaining = 0;
    }
  }

  if (
    operation.chunkHead < operation.chunks.length &&
    operation.chunkHead >= QUEUE_COMPACT_THRESHOLD &&
    operation.chunkHead * 2 >= operation.chunks.length
  ) {
    operation.chunks = operation.chunks.slice(operation.chunkHead);
    operation.chunkHead = 0;
  }

  return chunk;
}

export function createNativeTerminalOutputDrain(
  options: NativeTerminalOutputDrainOptions,
): NativeTerminalOutputDrain {
  const scheduleWork = options.scheduleWork ?? defaultScheduleWork;
  const scheduleFrame = options.scheduleFrame ?? defaultScheduleFrame;
  const cancelFrame = options.cancelFrame ?? defaultCancelFrame;
  const chunkChars = options.chunkChars ?? NATIVE_TERMINAL_PARSE_CHUNK_CHARS;
  const chunksPerTurn = options.chunksPerTurn ?? NATIVE_TERMINAL_PARSE_CHUNKS_PER_TURN;
  const idleWaiters: Array<(() => void) | undefined> = [];
  let idleWaiterHead = 0;
  let operations: Array<DrainOperation | undefined> = [];
  let operationHead = 0;
  const replayCommitWaiters: Array<(result: TerminalReplayCommitResult) => void> = [];
  let queuedChars = 0;
  let drainScheduled = false;
  let draining = false;
  let disposed = false;
  let replaying = false;
  let paintFrame: number | null = null;
  let generation = 0;
  const replayDecoder = new TextDecoder();

  function shiftOperation(): DrainOperation | undefined {
    const operation = operations[operationHead];
    operations[operationHead] = undefined;
    operationHead += 1;
    if (operationHead === operations.length) {
      operations.length = 0;
      operationHead = 0;
    } else if (operationHead >= QUEUE_COMPACT_THRESHOLD && operationHead * 2 >= operations.length) {
      operations = operations.slice(operationHead);
      operationHead = 0;
    }
    return operation;
  }

  function resolveAllIdleWaiters(): void {
    while (idleWaiterHead < idleWaiters.length) {
      const resolve = idleWaiters[idleWaiterHead];
      idleWaiters[idleWaiterHead] = undefined;
      idleWaiterHead += 1;
      resolve?.();
    }
    if (idleWaiters.length > 0) {
      idleWaiters.length = 0;
      idleWaiterHead = 0;
    }
  }

  function resolveIdleIfReady(): void {
    if (drainScheduled || draining || operationHead < operations.length) {
      return;
    }
    resolveAllIdleWaiters();
  }

  function flushReplayCommits(result: TerminalReplayCommitResult): void {
    while (replayCommitWaiters.length > 0) {
      replayCommitWaiters.shift()?.(result);
    }
  }

  function discardPendingReplayCommits(): void {
    for (let index = operationHead; index < operations.length; index += 1) {
      const operation = operations[index];
      if (operation?.type === "restore-size") operation.onSettled?.("discarded");
    }
    flushReplayCommits("discarded");
  }

  // A replay erases the screen first, so a frame painted before its end would flash.
  function requestPaint(): void {
    if (disposed || replaying || paintFrame !== null) {
      return;
    }
    paintFrame = scheduleFrame(() => {
      paintFrame = null;
      if (disposed) {
        return;
      }
      const state = options.getViewportState();
      if (state) {
        options.onPaint(state);
      }
      flushReplayCommits("committed");
    });
  }

  function cancelPendingPaint(): void {
    if (paintFrame === null) {
      return;
    }
    cancelFrame(paintFrame);
    paintFrame = null;
  }

  function scheduleDrain(): void {
    if (disposed || drainScheduled || draining) {
      return;
    }
    drainScheduled = true;
    scheduleWork(() => {
      void drainPending();
    });
  }

  async function drainPending(): Promise<void> {
    if (disposed || draining) {
      return;
    }
    drainScheduled = false;
    draining = true;
    const activeGeneration = generation;
    let parsedChunks = 0;

    try {
      while (operationHead < operations.length && parsedChunks < chunksPerTurn) {
        if (disposed || activeGeneration !== generation) return;
        const operation = operations[operationHead]!;
        if (operation.type !== "write") {
          shiftOperation();
          if (operation.type === "reset") options.reset(operation.size);
          else {
            options.restoreSize();
            replaying = false;
          }
          if (operation.type === "restore-size" && operation.onSettled) {
            replayCommitWaiters.push(operation.onSettled);
          }
          requestPaint();
          continue;
        }
        const chunk = takeNextWriteChunk(operation, chunkChars);
        queuedChars -= chunk.length;
        if (operation.chunkHead >= operation.chunks.length) {
          shiftOperation();
        }
        const parseStart = nativeTerminalPerformanceNow();
        await options.write(chunk);
        if (disposed || activeGeneration !== generation) {
          return;
        }
        options.onParse?.({
          durationMs: nativeTerminalPerformanceNow() - parseStart,
          parsedChars: chunk.length,
          queuedChars,
        });
        requestPaint();
        parsedChunks += 1;
      }
    } finally {
      draining = false;
      if (!disposed && operationHead < operations.length) {
        scheduleDrain();
      }
      resolveIdleIfReady();
    }
  }

  return {
    replay(event): Promise<TerminalReplayCommitResult> | void {
      if (disposed) {
        return event.type === "end" ? Promise.resolve("discarded") : undefined;
      }
      if (event.type === "begin") {
        replaying = true;
        generation++;
        replayDecoder.decode();
        discardPendingReplayCommits();
        operations = [
          {
            type: "reset",
            size: event.rows && event.cols ? { rows: event.rows, cols: event.cols } : undefined,
          },
        ];
        operationHead = 0;
        queuedChars = 0;
        cancelPendingPaint();
        scheduleDrain();
        return;
      }
      if (event.type === "data") {
        this.enqueueText(replayDecoder.decode(event.data, { stream: true }));
        return;
      }
      this.enqueueText(replayDecoder.decode());
      return new Promise<TerminalReplayCommitResult>((resolve) => {
        operations.push({ type: "restore-size", onSettled: resolve });
        scheduleDrain();
      });
    },
    enqueueText(text: string): void {
      if (disposed || !text) return;
      const last =
        operationHead < operations.length ? operations[operations.length - 1] : undefined;
      if (last?.type === "write") {
        last.chunks.push(text);
      } else {
        operations.push({ type: "write", chunks: [text], chunkHead: 0, charOffset: 0 });
      }
      queuedChars += text.length;
      scheduleDrain();
    },

    resize(): void {
      if (disposed || replaying) return;
      operations.push({ type: "restore-size" });
      scheduleDrain();
    },

    clear(): void {
      if (disposed) return;
      generation += 1;
      discardPendingReplayCommits();
      operations = [{ type: "restore-size" }, { type: "reset" }];
      operationHead = 0;
      queuedChars = 0;
      replayDecoder.decode();
      cancelPendingPaint();
      scheduleDrain();
      resolveIdleIfReady();
    },

    flush(): Promise<void> {
      if (!drainScheduled && !draining && operationHead >= operations.length) {
        return Promise.resolve();
      }
      scheduleDrain();
      return new Promise((resolve) => {
        idleWaiters.push(resolve);
      });
    },

    dispose(): void {
      disposed = true;
      generation += 1;
      discardPendingReplayCommits();
      operations = [];
      operationHead = 0;
      queuedChars = 0;
      cancelPendingPaint();
      resolveAllIdleWaiters();
    },

    getQueuedChars(): number {
      return queuedChars;
    },
  };
}
