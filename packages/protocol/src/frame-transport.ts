import {
  HOST_ROUTE_OPCODE,
  MAX_HOST_ROUTE_ID_BYTES,
  MAX_ROUTED_PAYLOAD_BYTES,
} from "./binary-frames/host-route.js";
import { MAX_WEBSOCKET_MESSAGE_BYTES } from "./websocket-message-limit.js";

export type TransportFrame = string | Uint8Array;

/** Host-supplied stateless per-frame byte transform (e.g. deflate-raw). */
export interface FrameCodec {
  readonly id: string;
  encode(input: Uint8Array): Uint8Array | Promise<Uint8Array>;
  decode(input: Uint8Array, maxOutputBytes: number): Uint8Array | Promise<Uint8Array>;
}

export const FRAME_CODEC_DEFLATE_RAW = "deflate-raw";
export const DEFAULT_FRAME_COMPRESSION_MIN_BYTES = 1024;

/** A malformed wire frame or codec decode violation, distinct from a consumer delivery failure. */
export class FrameTransportProtocolError extends Error {}

// Reserved outside the application binary opcode space. Version, kind, flags follow.
const OPCODE = 0x31;
const VERSION = 1;
const HEADER = 4;
const FLAG_START = 1;
const FLAG_END = 2;
const FLAG_ENCODED = 4;
const VALID_FLAGS_MASK = FLAG_START | FLAG_END | FLAG_ENCODED;

const textEncoder = new TextEncoder();
const fatalUtf8Decoder = new TextDecoder("utf-8", { fatal: true });
const nodeBuffer =
  typeof Buffer === "function" && typeof Buffer.byteLength === "function" ? Buffer : undefined;

/**
 * Deterministic codec selection: picks the first server-advertised codec ID
 * present in the local codec list so both peers always agree regardless of order.
 */
export function selectFrameCodec(
  serverCodecs: readonly string[] | undefined,
  localCodecs: readonly FrameCodec[] | undefined,
): FrameCodec | undefined {
  if (!serverCodecs?.length || !localCodecs?.length) return undefined;
  const byId = new Map<string, FrameCodec>();
  for (const codec of localCodecs) {
    if (!byId.has(codec.id)) byId.set(codec.id, codec);
  }
  for (const id of serverCodecs) {
    const match = byId.get(id);
    if (match) return match;
  }
  return undefined;
}

type AssembledFrame =
  | { encoded: false; frame: TransportFrame; wireBytes: number }
  | { encoded: true; kind: 0 | 1; data: Uint8Array; wireBytes: number };

/** Connection-scoped ordered framing and optional per-frame compression, above encryption. */
export class FrameTransport {
  enabled = false;
  codec: FrameCodec | undefined;
  private assemblyChunks: Uint8Array[] | undefined;
  private size = 0;
  private kind: 0 | 1 = 0;
  private assemblyEncoded = false;
  private closed = false;
  private pending: Promise<void> | undefined;
  private queuedBytes = 0;
  private activeBytes = 0;
  private receiveQueue: Promise<void> | undefined;
  private inboundQueuedBytes = 0;
  private readonly minCompressBytes: number;
  private readonly maxMessageBytes: number;

  constructor(
    private readonly io: {
      frameBytes: number;
      supportsDrain?: boolean;
      /** Writes are admitted synchronously in order; promises track only their drain. */
      supportsConcurrentWrites?: boolean;
      minCompressBytes?: number;
      maxMessageBytes?: number;
      send: (frame: TransportFrame, waitForDrain: boolean) => void | Promise<void>;
      deliver: (frame: TransportFrame) => void;
      onActivity?: () => void;
      onFailure?: (error: unknown) => void;
      onProtocolError?: (error: FrameTransportProtocolError) => void;
    },
  ) {
    if (io.frameBytes <= HEADER) throw new Error("Invalid transport frame budget");
    this.minCompressBytes = io.minCompressBytes ?? DEFAULT_FRAME_COMPRESSION_MIN_BYTES;
    this.maxMessageBytes = io.maxMessageBytes ?? MAX_WEBSOCKET_MESSAGE_BYTES;
  }

  /** Bytes waiting behind the active write; physical buffering owns the active frame. */
  get queuedByteLength(): number {
    return this.queuedBytes - this.activeBytes;
  }
  get isWriting(): boolean {
    return this.pending !== undefined;
  }

  send(
    frame: TransportFrame,
    options: { waitForDrain?: boolean; byteLength?: number } = {},
  ): Promise<void> {
    const byteLength = options.byteLength ?? frameByteLength(frame);
    if (byteLength > this.maxMessageBytes) throw new Error("Logical message too large");
    if (this.closed) throw new Error("Transport closed");
    const canChunk = this.enabled && this.io.supportsDrain !== false;
    const codec = this.codec;
    const shouldEncode =
      codec !== undefined && byteLength >= this.minCompressBytes && !routesEncodedFrame(frame);
    const willChunkRaw = !shouldEncode && canChunk && byteLength > this.io.frameBytes;
    let needsBarrier = willChunkRaw || !this.io.supportsConcurrentWrites;
    let started = false;

    const dispatchRaw = (rawFrame: TransportFrame, rawBytes?: Uint8Array): void | Promise<void> => {
      if (canChunk && byteLength > this.io.frameBytes) {
        needsBarrier = true;
        const bytes =
          rawBytes ?? (typeof rawFrame === "string" ? textEncoder.encode(rawFrame) : rawFrame);
        return this.sendChunks(bytes, typeof rawFrame === "string", false);
      }
      return this.io.send(rawFrame, options.waitForDrain === true);
    };

    const dispatchEncoded = (
      encoded: Uint8Array,
      rawBytes: Uint8Array,
      isText: boolean,
    ): void | Promise<void> => {
      if (this.closed) throw new Error("Transport closed");
      if (encoded.byteLength + HEADER >= rawBytes.byteLength) {
        return dispatchRaw(frame, rawBytes);
      }
      if (HEADER + encoded.byteLength <= this.io.frameBytes || !canChunk) {
        const wire = new Uint8Array(HEADER + encoded.byteLength);
        wire[0] = OPCODE;
        wire[1] = VERSION;
        wire[2] = isText ? 0 : 1;
        wire[3] = FLAG_START | FLAG_END | FLAG_ENCODED;
        wire.set(encoded, HEADER);
        return this.io.send(wire, options.waitForDrain === true);
      }
      needsBarrier = true;
      return this.sendChunks(encoded, isText, true);
    };

    const write = (): void | Promise<void> => {
      if (this.closed) throw new Error("Transport closed");
      started = true;
      this.activeBytes += byteLength;
      // A synchronous rejection did not admit a frame. Only accepted writes can
      // fail the connection; queued admission failures still belong to their sender.
      if (!shouldEncode) {
        const result = dispatchRaw(frame);
        if (!result) return;
        return result.catch((error) => {
          this.fail(error);
          throw error;
        });
      }
      const isText = typeof frame === "string";
      const rawBytes = isText ? textEncoder.encode(frame) : frame;
      const encodedOrPromise = codec.encode(rawBytes);
      if (isPromiseLike(encodedOrPromise)) {
        needsBarrier = true;
        return encodedOrPromise.then((encodedBytes) => {
          const result = dispatchEncoded(encodedBytes, rawBytes, isText);
          if (!result) return;
          return result.catch((error) => {
            this.fail(error);
            throw error;
          });
        });
      }
      const result = dispatchEncoded(encodedOrPromise, rawBytes, isText);
      if (!result) return;
      return result.catch((error) => {
        this.fail(error);
        throw error;
      });
    };

    if (this.queuedBytes + byteLength > this.maxMessageBytes) {
      const error = new Error("Logical output queue exceeded its byte limit");
      this.fail(error);
      const rejected = Promise.reject<void>(error);
      void rejected.catch(() => {});
      return rejected;
    }
    this.queuedBytes += byteLength;
    let result: void | Promise<void>;
    try {
      if (this.pending) {
        needsBarrier = true;
        result = this.pending.then(write);
      } else {
        result = write();
      }
    } catch (error) {
      this.queuedBytes -= byteLength;
      if (started) this.activeBytes -= byteLength;
      throw error;
    }
    if (!result) {
      this.queuedBytes -= byteLength;
      if (started) this.activeBytes -= byteLength;
      return Promise.resolve();
    }
    const completion = Promise.resolve(result).finally(() => {
      this.queuedBytes -= byteLength;
      if (started) this.activeBytes -= byteLength;
    });
    // Ordinary writes already entered an ordered writer and can use its bounded
    // window. Chunk sequences and async encodes remain a barrier so frames never interleave.
    if (needsBarrier) {
      const tail = completion.then(
        () => undefined,
        () => undefined,
      );
      this.pending = tail;
      void tail.then(() => {
        if (this.pending === tail) this.pending = undefined;
        return undefined;
      });
    }
    return completion;
  }

  private sendChunks(bytes: Uint8Array, text: boolean, encoded: boolean): Promise<void> {
    const capacity = this.io.frameBytes - HEADER;
    const encodedBit = encoded ? FLAG_ENCODED : 0;
    const kindByte = text ? 0 : 1;
    const writeChunk = (offset: number) => {
      if (this.closed) throw new Error("Transport closed");
      const end = Math.min(bytes.byteLength, offset + capacity);
      const wire = new Uint8Array(HEADER + end - offset);
      wire[0] = OPCODE;
      wire[1] = VERSION;
      wire[2] = kindByte;
      wire[3] =
        (offset === 0 ? FLAG_START : 0) | (end === bytes.byteLength ? FLAG_END : 0) | encodedBit;
      wire.set(bytes.subarray(offset, end), HEADER);
      return this.io.send(wire, true);
    };
    const first = writeChunk(0);
    return (async () => {
      await first;
      for (let offset = capacity; offset < bytes.byteLength; offset += capacity)
        await writeChunk(offset);
    })();
  }

  receive(frame: TransportFrame): void | Promise<void> {
    if (this.closed) return;
    // Fast path for unchunked, uncompressed frames: avoid AssembledFrame allocation and
    // dead O(L) frameByteLength() scan when wireBytes is not needed for inbound queueing.
    if (typeof frame === "string" || frame[0] !== OPCODE) {
      if (this.assemblyChunks !== undefined) {
        this.close();
        throw this.toProtocolError(new Error("Interrupted chunked message"));
      }
      this.io.onActivity?.();
      if (this.receiveQueue === undefined) {
        this.io.deliver(frame);
        return;
      }
      return this.enqueueInbound(frameByteLength(frame), async () => {
        if (this.closed) return;
        this.io.deliver(frame);
      });
    }

    let assembled: AssembledFrame | undefined;
    try {
      assembled = this.assemble(frame);
    } catch (error) {
      this.close();
      throw this.toProtocolError(error);
    }
    this.io.onActivity?.();
    if (assembled === undefined) return;

    // Fast path: no async decode pending — preserve zero-overhead synchronous delivery.
    if (this.receiveQueue === undefined) {
      if (!assembled.encoded) {
        this.io.deliver(assembled.frame);
        return;
      }
      const codec = this.codec;
      if (!codec) {
        this.close();
        throw new FrameTransportProtocolError("Encoded frame received without negotiated codec");
      }
      let decodedOrPromise: Uint8Array | Promise<Uint8Array>;
      try {
        decodedOrPromise = codec.decode(assembled.data, this.maxMessageBytes);
      } catch (error) {
        this.close();
        throw this.toProtocolError(error);
      }
      if (!isPromiseLike(decodedOrPromise)) {
        let message: TransportFrame;
        try {
          message = this.finalizeDecoded(decodedOrPromise, assembled.kind);
        } catch (error) {
          this.close();
          throw this.toProtocolError(error);
        }
        this.io.deliver(message);
        return;
      }
      // Prevent unhandled rejection if enqueueInbound throws synchronously or before microtask runs.
      void decodedOrPromise.catch(() => {});
      return this.enqueueInbound(assembled.wireBytes, async () => {
        let message: TransportFrame;
        try {
          const decoded = await decodedOrPromise;
          if (this.closed) return;
          message = this.finalizeDecoded(decoded, assembled.kind);
        } catch (error) {
          this.failProtocolAsync(error);
          return;
        }
        if (!this.closed) this.io.deliver(message);
      });
    }

    // Strict FIFO ordering while an earlier async decode is still running.
    const item = assembled;
    const codec = item.encoded ? this.codec : undefined;
    return this.enqueueInbound(item.wireBytes, async () => {
      if (this.closed) return;
      if (!item.encoded) {
        this.io.deliver(item.frame);
        return;
      }
      let message: TransportFrame;
      try {
        if (!codec) throw new Error("Encoded frame received without negotiated codec");
        const decoded = await codec.decode(item.data, this.maxMessageBytes);
        if (this.closed) return;
        message = this.finalizeDecoded(decoded, item.kind);
      } catch (error) {
        this.failProtocolAsync(error);
        return;
      }
      if (!this.closed) this.io.deliver(message);
    });
  }

  /**
   * Wait until every frame received so far has been delivered. Call it before `close()` to
   * keep frames the peer sent before it went away; `close()` drops frames still decoding.
   */
  flushInbound(): Promise<void> {
    return this.receiveQueue ?? Promise.resolve();
  }

  private enqueueInbound(wireBytes: number, run: () => Promise<void>): Promise<void> {
    if (this.inboundQueuedBytes + wireBytes > this.maxMessageBytes) {
      this.close();
      throw new FrameTransportProtocolError("Inbound decode queue exceeded its byte limit");
    }
    this.inboundQueuedBytes += wireBytes;
    const prev = this.receiveQueue ?? Promise.resolve();
    // The frame's own completion carries a deliver() failure to the caller, as a
    // synchronous receive() would throw it; the queue itself keeps going.
    const completion = prev.then(run);
    const next = completion
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        this.inboundQueuedBytes -= wireBytes;
        if (this.receiveQueue === next) this.receiveQueue = undefined;
      });
    this.receiveQueue = next;
    return completion;
  }

  private finalizeDecoded(decoded: Uint8Array, kind: 0 | 1): TransportFrame {
    if (decoded.byteLength > this.maxMessageBytes) {
      throw new Error(`Decoded frame exceeded max size (${this.maxMessageBytes} bytes)`);
    }
    return kind === 0 ? fatalUtf8Decoder.decode(decoded) : decoded;
  }

  private toProtocolError(error: unknown): FrameTransportProtocolError {
    if (error instanceof FrameTransportProtocolError) return error;
    return new FrameTransportProtocolError(error instanceof Error ? error.message : String(error), {
      cause: error,
    });
  }

  private failProtocolAsync(error: unknown): void {
    if (this.closed) return;
    this.close();
    const protocolError = this.toProtocolError(error);
    this.io.onProtocolError?.(protocolError);
  }

  private parseEnvelopeHeader(frame: Uint8Array): {
    kind: 0 | 1;
    start: boolean;
    end: boolean;
    encoded: boolean;
  } {
    if (
      frame.length <= HEADER ||
      frame[1] !== VERSION ||
      frame[2]! > 1 ||
      (frame[3]! & ~VALID_FLAGS_MASK) !== 0
    ) {
      throw new Error("Invalid chunk header");
    }
    const kind = frame[2] as 0 | 1;
    const flags = frame[3]!;
    const start = (flags & FLAG_START) !== 0;
    const end = (flags & FLAG_END) !== 0;
    const encoded = (flags & FLAG_ENCODED) !== 0;
    if (encoded && !this.codec) {
      throw new Error("Encoded frame received without negotiated codec");
    }
    if ((!encoded || !(start && end)) && !this.enabled) {
      throw new Error("Invalid chunk header");
    }
    if (start === (this.assemblyChunks !== undefined)) throw new Error("Invalid chunk sequence");
    return { kind, start, end, encoded };
  }

  private appendAssemblyChunk(payload: Uint8Array): void {
    this.size += payload.byteLength;
    if (this.size > this.maxMessageBytes) throw new Error("Logical message too large");
    this.assemblyChunks!.push(payload);
  }

  private assemble(frame: Uint8Array): AssembledFrame | undefined {
    const { kind, start, end, encoded } = this.parseEnvelopeHeader(frame);
    const payload = frame.subarray(HEADER);

    // Fast path for a single-frame encoded message: avoid chunk list and copy.
    if (start && end && encoded) {
      if (payload.byteLength > this.maxMessageBytes) throw new Error("Logical message too large");
      return { encoded: true, kind, data: payload, wireBytes: payload.byteLength };
    }

    if (start) {
      this.assemblyChunks = [];
      this.kind = kind;
      this.assemblyEncoded = encoded;
      this.size = 0;
    }
    if (kind !== this.kind) throw new Error("Chunk kind changed");
    if (encoded !== this.assemblyEncoded) throw new Error("Chunk encoding changed");

    this.appendAssemblyChunk(payload);
    if (!end) return;

    const chunks = this.assemblyChunks!;
    const totalSize = this.size;
    const wasEncoded = this.assemblyEncoded;
    const assembledKind = this.kind;
    this.assemblyChunks = undefined;
    this.size = 0;
    this.assemblyEncoded = false;

    if (chunks.length === 1) {
      const only = chunks[0]!;
      if (wasEncoded) {
        return { encoded: true, kind: assembledKind, data: only.slice(), wireBytes: totalSize };
      }
      const decodedFrame: TransportFrame =
        assembledKind === 0 ? fatalUtf8Decoder.decode(only) : only.slice();
      return { encoded: false, frame: decodedFrame, wireBytes: totalSize };
    }

    const data = new Uint8Array(totalSize);
    let offset = 0;
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!;
      data.set(chunk, offset);
      offset += chunk.byteLength;
    }

    if (wasEncoded) {
      return { encoded: true, kind: assembledKind, data, wireBytes: totalSize };
    }
    const decodedFrame: TransportFrame = assembledKind === 0 ? fatalUtf8Decoder.decode(data) : data;
    return { encoded: false, frame: decodedFrame, wireBytes: totalSize };
  }

  private fail(error: unknown): void {
    if (this.closed) return;
    this.close();
    this.io.onFailure?.(error);
  }

  close(): void {
    this.closed = true;
    this.enabled = false;
    this.codec = undefined;
    this.assemblyChunks = undefined;
    this.size = 0;
    this.assemblyEncoded = false;
  }
}

/** A routed host frame whose enclosed frame its origin transport already compressed. */
function routesEncodedFrame(frame: TransportFrame): boolean {
  if (typeof frame === "string" || frame.byteLength < 3 || frame[0] !== HOST_ROUTE_OPCODE) {
    return false;
  }
  const routeIdLength = (frame[1]! << 8) | frame[2]!;
  if (routeIdLength === 0 || routeIdLength > MAX_HOST_ROUTE_ID_BYTES) return false;
  const payloadOffset = 3 + routeIdLength;
  const payloadLength = frame.byteLength - payloadOffset;
  if (payloadLength <= HEADER || payloadLength > MAX_ROUTED_PAYLOAD_BYTES) return false;
  return (
    frame[payloadOffset] === OPCODE &&
    frame[payloadOffset + 1] === VERSION &&
    (frame[payloadOffset + 3]! & FLAG_ENCODED) !== 0
  );
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return (
    typeof value === "object" &&
    value !== null &&
    "then" in value &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function frameByteLength(frame: TransportFrame): number {
  if (typeof frame !== "string") return frame.byteLength;
  if (nodeBuffer !== undefined) return nodeBuffer.byteLength(frame, "utf8");
  let bytes = 0;
  for (let index = 0; index < frame.length; index++) {
    const code = frame.charCodeAt(index);
    if (code <= 0x7f) bytes++;
    else if (code <= 0x7ff) bytes += 2;
    else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      frame.charCodeAt(index + 1) >= 0xdc00 &&
      frame.charCodeAt(index + 1) <= 0xdfff
    ) {
      bytes += 4;
      index++;
    } else bytes += 3;
  }
  return bytes;
}
