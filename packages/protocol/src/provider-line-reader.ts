import type {
  ReadableStream as WebReadableStream,
  WritableStream as WebWritableStream,
} from "node:stream/web";

// Provider-process stdout only; these are not app/daemon wire limits.
export const JSONL_PROVIDER_LINE_BYTES = 64 * 1024 * 1024;

// Enough of an oversized line to read its JSON-RPC header/id before discarding the rest.
const OVERSIZED_LINE_HEAD_BYTES = 256;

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

/**
 * Admits raw UTF-8 bytes before retaining, decoding or joining a complete line.
 * An oversized line is reported with its head and skipped up to its newline;
 * the owner closes the reader if the stream cannot continue without it.
 */
export class ProviderLineReader {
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
    let start = 0;
    while (start < buffer.byteLength && !this.stopped) {
      const newline = buffer.indexOf(10, start);
      const end = newline === -1 ? buffer.byteLength : newline;
      if (this.skippingOversizedLine) {
        if (newline === -1) return;
        this.skippingOversizedLine = false;
        start = newline + 1;
        continue;
      }
      const length = end - start;
      if (length > this.limitBytes - this.bytes) {
        const head = readLineHead([...this.parts, buffer.subarray(start, end)]);
        this.parts = [];
        this.bytes = 0;
        this.skippingOversizedLine = true;
        this.onLimit(new ProviderStreamLimitError(this.limitBytes, head));
        continue;
      }
      if (length) this.parts.push(buffer.subarray(start, end));
      this.bytes += length;
      if (newline === -1) return;
      this.emitBufferedLine();
      start = newline + 1;
    }
  }

  flush(): void {
    if (this.stopped) return;
    if (this.skippingOversizedLine || this.bytes === 0) {
      this.parts = [];
      this.bytes = 0;
      this.skippingOversizedLine = false;
      return;
    }
    this.emitBufferedLine();
  }

  close(): void {
    this.stopped = true;
    this.parts = [];
    this.bytes = 0;
  }

  private emitBufferedLine(): void {
    const line = Buffer.concat(this.parts, this.bytes).toString("utf8");
    this.parts = [];
    this.bytes = 0;
    this.onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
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

type QueuedNdJsonEntry = { kind: "line"; line: string } | { kind: "synthetic"; message: unknown };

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
      const queued: QueuedNdJsonEntry[] = [];
      let streamLimitError: ProviderStreamLimitError | null = null;

      const reader = input.getReader() as unknown as ReadableStreamDefaultReader<Uint8Array>;
      inputReader = reader;

      const lines = new ProviderLineReader(
        limitBytes,
        (line) => {
          queued.push({ kind: "line", line });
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

      const emitEntry = async (entry: QueuedNdJsonEntry): Promise<void> => {
        if (isStopped()) return;
        let parsed: unknown;
        if (entry.kind === "synthetic") {
          parsed = entry.message;
        } else {
          const trimmedLine = entry.line.trim();
          if (!trimmedLine) return;
          try {
            parsed = JSON.parse(trimmedLine);
          } catch (error) {
            await options.onInvalidJson?.({ line: trimmedLine, error, write: writeJson });
            return;
          }
        }
        const message = options.onParsedMessage
          ? await options.onParsedMessage({ message: parsed, write: writeJson })
          : (parsed as TMessage);
        if (!isStopped() && message !== undefined) {
          controller.enqueue(message);
        }
      };

      const drainQueue = async (): Promise<void> => {
        while (queued.length > 0 && !isStopped()) {
          const entry = queued.shift()!;
          await emitEntry(entry);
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
