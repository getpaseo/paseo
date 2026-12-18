import { isAscii } from "node:buffer";
import type {
  ReadableStream as WebReadableStream,
  WritableStream as WebWritableStream,
} from "node:stream/web";

// Provider-process stdout only; these are not app/daemon wire limits.
export const JSONL_PROVIDER_LINE_BYTES = 64 * 1024 * 1024;

// Enough of an oversized line to read its JSON-RPC header/id before discarding the rest.
const OVERSIZED_LINE_HEAD_BYTES = 256;

// Reusable scratch buffer cap for split lines (lines > 64 KiB fall back to parts[]).
const SCRATCH_INITIAL_BYTES = 4096;
const SCRATCH_MAX_BYTES = 64 * 1024;
// Cap batch-decoded multi-line windows to stay cache-hot and bound sliced-string retention.
const BATCH_DECODE_MAX_BYTES = 64 * 1024;

const OVERSIZED_JSON_RPC_RESPONSE_HEAD =
  /^\s*\{\s*(?:"jsonrpc"\s*:\s*"2\.0"\s*,\s*)?"id"\s*:\s*(-?\d+|"(?:[^"\\]|\\.)*")\s*,\s*(?:"jsonrpc"\s*:\s*"2\.0"\s*,\s*)?"(?:result|error)"\s*:/;

export class ProviderStreamLimitError extends Error {
  readonly code = "PROVIDER_STREAM_LINE_TOO_LARGE";

  constructor(
    readonly limitBytes: number,
    /** The first bytes of the oversized line; the rest is discarded unread. */
    readonly lineHead = "",
  ) {
    super(
      `Provider stdout line exceeds ${limitBytes} bytes. Start a new thread or reduce the provider response size.`,
    );
    this.name = "ProviderStreamLimitError";
  }
}

function readLineHead(parts: Buffer[]): string {
  const head: Buffer[] = [];
  let bytes = 0;
  for (const part of parts) {
    if (bytes >= OVERSIZED_LINE_HEAD_BYTES) break;
    head.push(part.subarray(0, OVERSIZED_LINE_HEAD_BYTES - bytes));
    bytes += head[head.length - 1]!.byteLength;
  }
  return Buffer.concat(head).toString("utf8");
}

function toBuffer(chunk: Buffer | Uint8Array | string): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (typeof chunk === "string") return Buffer.from(chunk, "utf8");
  return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
}

function nextScratchSize(minSize: number, currentSize: number): number {
  let size = currentSize > 0 ? currentSize * 2 : SCRATCH_INITIAL_BYTES;
  while (size < minSize && size < SCRATCH_MAX_BYTES) {
    size *= 2;
  }
  return size > SCRATCH_MAX_BYTES ? SCRATCH_MAX_BYTES : size;
}

/**
 * Admits raw UTF-8 bytes before retaining, decoding or joining a complete line.
 * An oversized line is reported with its head and skipped up to its newline;
 * the owner closes the reader if the stream cannot continue without it.
 */
export class ProviderLineReader {
  private scratch: Buffer | null = null;
  private parts: Buffer[] = [];
  private bytes = 0;
  private skippingOversizedLine = false;
  private stopped = false;

  constructor(
    private readonly limitBytes: number,
    private readonly onLine: (line: string) => void,
    private readonly onLimit: (error: ProviderStreamLimitError) => void,
  ) {}

  write(chunk: Buffer | Uint8Array | string): void {
    if (this.stopped) return;
    const buffer = toBuffer(chunk);
    const byteLength = buffer.byteLength;
    if (byteLength === 0) return;
    let start = 0;

    if (this.bytes > 0 && !this.skippingOversizedLine) {
      start = this.completeBufferedLine(buffer, byteLength);
      if (start >= byteLength || this.stopped) return;
    }

    if (
      this.bytes === 0 &&
      !this.skippingOversizedLine &&
      this.limitBytes > 0 &&
      byteLength - start >= 512 &&
      isAscii(buffer)
    ) {
      start = this.writeAsciiBatch(buffer, start, byteLength);
      if (start >= byteLength || this.stopped) return;
    }

    this.writeLines(buffer, start, byteLength);
  }

  private writeLines(buffer: Buffer, start: number, byteLength: number): void {
    let offset = start;
    while (offset < byteLength && !this.stopped) {
      const newline = buffer.indexOf(10, offset);
      const end = newline === -1 ? byteLength : newline;
      if (this.skippingOversizedLine) {
        if (newline === -1) return;
        this.skippingOversizedLine = false;
        offset = newline + 1;
        continue;
      }
      const length = end - offset;
      if (length > this.limitBytes - this.bytes) {
        const head = this.readOversizedHead(buffer, offset, end);
        this.parts.length = 0;
        this.bytes = 0;
        this.skippingOversizedLine = true;
        this.onLimit(new ProviderStreamLimitError(this.limitBytes, head));
        continue;
      }
      if (this.bytes === 0 && newline !== -1) {
        const lineEnd = length > 0 && buffer[end - 1] === 13 ? end - 1 : end;
        const line = lineEnd === offset ? "" : buffer.toString(undefined, offset, lineEnd);
        offset = newline + 1;
        this.onLine(line);
        continue;
      }
      if (length > 0) this.appendBuffered(buffer, offset, end);
      if (newline === -1) return;
      this.emitBufferedLine();
      offset = newline + 1;
    }
  }

  private completeBufferedLine(buffer: Buffer, byteLength: number): number {
    const newline = buffer.indexOf(10, 0);
    const end = newline === -1 ? byteLength : newline;
    if (end > this.limitBytes - this.bytes) {
      const head = this.readOversizedHead(buffer, 0, end);
      this.parts.length = 0;
      this.bytes = 0;
      this.skippingOversizedLine = true;
      this.onLimit(new ProviderStreamLimitError(this.limitBytes, head));
      if (this.stopped || newline === -1) return byteLength;
      this.skippingOversizedLine = false;
      return newline + 1;
    }
    if (end > 0) this.appendBuffered(buffer, 0, end);
    if (newline === -1) return byteLength;
    this.emitBufferedLine();
    return newline + 1;
  }

  private writeAsciiBatch(buffer: Buffer, start: number, byteLength: number): number {
    const maxWindow =
      this.limitBytes < BATCH_DECODE_MAX_BYTES ? this.limitBytes : BATCH_DECODE_MAX_BYTES;
    let offset = start;
    while (offset < byteLength && !this.stopped) {
      const remaining = byteLength - offset;
      const windowEnd = remaining <= maxWindow ? byteLength : offset + maxWindow;
      let lastNewline = windowEnd - 1;
      while (lastNewline >= offset && buffer[lastNewline] !== 10) {
        lastNewline -= 1;
      }
      if (lastNewline < offset) {
        if (windowEnd === byteLength) {
          this.appendBuffered(buffer, offset, byteLength);
          return byteLength;
        }
        // Line exceeds maxWindow; fall through to standard byte-limit path.
        return offset;
      }
      const text = buffer.toString("latin1", offset, lastNewline);
      let pos = 0;
      const textLen = text.length;
      while (!this.stopped) {
        const nl = text.indexOf("\n", pos);
        const lineEndRaw = nl === -1 ? textLen : nl;
        const lineEnd =
          lineEndRaw > pos && text.charCodeAt(lineEndRaw - 1) === 13 ? lineEndRaw - 1 : lineEndRaw;
        this.onLine(lineEnd === pos ? "" : text.slice(pos, lineEnd));
        if (nl === -1) break;
        pos = nl + 1;
      }
      offset = lastNewline + 1;
    }
    return offset;
  }

  flush(): void {
    if (this.stopped) return;
    if (this.skippingOversizedLine || this.bytes === 0) {
      this.parts.length = 0;
      this.bytes = 0;
      this.skippingOversizedLine = false;
      return;
    }
    this.emitBufferedLine();
  }

  close(): void {
    this.stopped = true;
    this.parts.length = 0;
    this.bytes = 0;
    this.scratch = null;
  }

  private appendBuffered(buffer: Buffer, start: number, end: number): void {
    const length = end - start;
    const newBytes = this.bytes + length;
    if (this.parts.length === 0 && newBytes <= SCRATCH_MAX_BYTES) {
      let scratch = this.scratch;
      if (scratch === null) {
        scratch = Buffer.allocUnsafe(nextScratchSize(newBytes, 0));
        this.scratch = scratch;
      } else if (scratch.byteLength < newBytes) {
        const grown = Buffer.allocUnsafe(nextScratchSize(newBytes, scratch.byteLength));
        if (this.bytes > 0) scratch.copy(grown, 0, 0, this.bytes);
        scratch = grown;
        this.scratch = grown;
      }
      if (length <= 32) {
        const dst = this.bytes;
        for (let i = 0; i < length; i += 1) {
          scratch[dst + i] = buffer[start + i]!;
        }
      } else {
        buffer.copy(scratch, this.bytes, start, end);
      }
      this.bytes = newBytes;
      return;
    }
    if (this.parts.length === 0 && this.bytes > 0 && this.scratch !== null) {
      this.parts.push(this.scratch.subarray(0, this.bytes));
    }
    this.parts.push(buffer.subarray(start, end));
    this.bytes = newBytes;
  }

  private readOversizedHead(buffer: Buffer, start: number, end: number): string {
    if (this.parts.length === 0) {
      if (this.bytes === 0) {
        const headEnd =
          end - start > OVERSIZED_LINE_HEAD_BYTES ? start + OVERSIZED_LINE_HEAD_BYTES : end;
        return buffer.toString(undefined, start, headEnd);
      }
      if (this.bytes >= OVERSIZED_LINE_HEAD_BYTES) {
        return this.scratch!.toString(undefined, 0, OVERSIZED_LINE_HEAD_BYTES);
      }
      return readLineHead([this.scratch!.subarray(0, this.bytes), buffer.subarray(start, end)]);
    }
    return readLineHead([...this.parts, buffer.subarray(start, end)]);
  }

  private emitBufferedLine(): void {
    const byteLength = this.bytes;
    if (byteLength === 0) {
      this.onLine("");
      return;
    }
    if (this.parts.length === 0) {
      const scratch = this.scratch!;
      this.bytes = 0;
      const lineEnd = scratch[byteLength - 1] === 13 ? byteLength - 1 : byteLength;
      this.onLine(lineEnd === 0 ? "" : scratch.toString(undefined, 0, lineEnd));
      return;
    }
    const partCount = this.parts.length;
    const buffer = partCount === 1 ? this.parts[0]! : Buffer.concat(this.parts, byteLength);
    this.parts.length = 0;
    this.bytes = 0;
    const lineEnd = byteLength > 0 && buffer[byteLength - 1] === 13 ? byteLength - 1 : byteLength;
    this.onLine(lineEnd === 0 ? "" : buffer.toString(undefined, 0, lineEnd));
  }
}

/**
 * Extracts the JSON-RPC request `id` when an oversized line starts with a response envelope,
 * so the caller can fail only that request instead of tearing down the whole session.
 */
export function parseOversizedJsonRpcResponseId(lineHead: string): string | number | null {
  const match = OVERSIZED_JSON_RPC_RESPONSE_HEAD.exec(lineHead);
  if (!match?.[1]) return null;
  try {
    const parsed: unknown = JSON.parse(match[1]);
    return typeof parsed === "number" || typeof parsed === "string" ? parsed : null;
  } catch {
    return null;
  }
}

export interface BoundedNdJsonStreamOptions<TMessage> {
  limitBytes?: number;
  /** Close readable instead of erroring it on stream limit (for SDK loops without a read catch). */
  closeOnStreamLimit?: boolean;
  onStreamLimit?: (error: ProviderStreamLimitError) => void;
  onInvalidJson?: (context: {
    line: string;
    error: unknown;
    write: (message: unknown) => Promise<void>;
  }) => void | Promise<void>;
  onParsedMessage?: (context: {
    message: unknown;
    write: (message: unknown) => Promise<void>;
  }) => TMessage | undefined | Promise<TMessage | undefined>;
}

type QueuedNdJsonEntry = string | { kind: "synthetic"; message: unknown };

/**
 * Creates a byte-bounded newline-delimited JSON stream.
 * Oversized response lines synthesize a JSON-RPC error response for their request ID and keep
 * the stream open; oversized notifications or unidentifiable lines close the stream with
 * `ProviderStreamLimitError`.
 */
export function createBoundedNdJsonStream<TMessage>(
  output: WebWritableStream<Uint8Array>,
  input: WebReadableStream<Uint8Array>,
  options: BoundedNdJsonStreamOptions<TMessage> = {},
): {
  readable: ReadableStream<TMessage>;
  writable: WritableStream<TMessage>;
} {
  const limitBytes = options.limitBytes ?? JSONL_PROVIDER_LINE_BYTES;
  const textEncoder = new TextEncoder();
  let cancelled = false;
  let errored = false;
  let inputReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let lineReader: ProviderLineReader | undefined;
  let outputWrite = Promise.resolve();

  const writeLine = async (previous: Promise<void>, content: string): Promise<void> => {
    try {
      await previous;
    } catch {
      // Previous write failures must not wedge subsequent serialized writes.
    }
    const writer = output.getWriter();
    try {
      await writer.write(textEncoder.encode(content));
    } finally {
      writer.releaseLock();
    }
  };

  const writeJson = (message: unknown): Promise<void> => {
    const content = `${JSON.stringify(message)}\n`;
    const write = writeLine(outputWrite, content);
    outputWrite = write;
    return write;
  };

  const readable = new ReadableStream<TMessage>({
    async start(controller) {
      const queued: (QueuedNdJsonEntry | undefined)[] = [];
      let queueHead = 0;
      let streamLimitError: ProviderStreamLimitError | null = null;

      const reader = input.getReader() as unknown as ReadableStreamDefaultReader<Uint8Array>;
      inputReader = reader;

      const lines = new ProviderLineReader(
        limitBytes,
        (line) => {
          queued.push(line);
        },
        (error) => {
          const responseId = parseOversizedJsonRpcResponseId(error.lineHead);
          if (responseId !== null) {
            queued.push({
              kind: "synthetic",
              message: {
                jsonrpc: "2.0",
                id: responseId,
                error: { code: -32603, message: error.message },
              },
            });
            return;
          }
          errored = true;
          streamLimitError = error;
          lines.close();
          options.onStreamLimit?.(error);
          if (options.closeOnStreamLimit) {
            controller.close();
          } else {
            controller.error(error);
          }
        },
      );
      lineReader = lines;
      const isStopped = () => cancelled || errored;

      const drainQueue = async (): Promise<void> => {
        while (queueHead < queued.length && !isStopped()) {
          const entry = queued[queueHead]!;
          queued[queueHead] = undefined;
          queueHead += 1;
          let parsed: unknown;
          if (typeof entry === "string") {
            const len = entry.length;
            if (len === 0) continue;
            const first = entry.charCodeAt(0);
            const last = entry.charCodeAt(len - 1);
            const trimmedLine =
              first > 32 && first < 127 && last > 32 && last < 127 ? entry : entry.trim();
            if (trimmedLine.length === 0) continue;
            try {
              parsed = JSON.parse(trimmedLine);
            } catch (error) {
              if (options.onInvalidJson) {
                await options.onInvalidJson({ line: trimmedLine, error, write: writeJson });
              }
              continue;
            }
          } else {
            parsed = entry.message;
          }
          const message = options.onParsedMessage
            ? await options.onParsedMessage({ message: parsed, write: writeJson })
            : (parsed as TMessage);
          if (!isStopped() && message !== undefined) {
            controller.enqueue(message);
          }
        }
        if (queueHead === queued.length || isStopped()) {
          queued.length = 0;
          queueHead = 0;
        } else if (queueHead >= 1024 && queueHead * 2 >= queued.length) {
          queued.splice(0, queueHead);
          queueHead = 0;
        }
      };

      try {
        while (true) {
          const { value, done } = await reader.read();
          if (isStopped()) break;
          if (done) break;
          if (!value) continue;
          lines.write(value);
          if (errored) {
            await reader.cancel(streamLimitError ?? undefined).catch(() => undefined);
            return;
          }
          await drainQueue();
          if (isStopped()) return;
        }
        if (isStopped()) return;
        lines.flush();
        await drainQueue();
        if (isStopped()) return;
        controller.close();
      } catch (error) {
        if (cancelled || errored) return;
        if (options.closeOnStreamLimit) {
          controller.close();
          return;
        }
        controller.error(streamLimitError ?? error);
      } finally {
        if (inputReader === reader) {
          inputReader = undefined;
        }
        reader.releaseLock();
      }
    },
    cancel(reason) {
      cancelled = true;
      lineReader?.close();
      return inputReader?.cancel(reason);
    },
  });

  const writable = new WritableStream<TMessage>({
    write(message) {
      return writeJson(message);
    },
  });

  return { readable, writable };
}
