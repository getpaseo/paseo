import type { Socket } from "node:net";
import { deserialize, serialize } from "node:v8";

// Frames on the terminal worker socket always begin with a 4-byte big-endian payload length.
//
// Protocol v10+ uses a runtime-neutral tagged binary payload so live terminals survive Node <->
// Bun daemon switches without depending on V8/JSC structured-clone wire formats:
//   - Tag 0x01: UTF-8 JSON for plain JSON messages.
//   - Tag 0x02: [headerLen: u32 BE][UTF-8 JSON header][raw binary bytes] for binary-carrying
//     `terminalReplay` `data` frames, avoiding base64 expansion.
//
// COMPAT(terminal-worker-v8-frames): workers at protocol <= 9 spoke raw `node:v8` serialized
// payloads (whose first byte in Node is 0xFF, so 0x01/0x02 never collide). Kept so v10 daemons
// can drain v8/v9 workers and gracefully shut down obsolete <= v9 workers.
const FRAME_HEADER_BYTES = 4;
const MAX_FRAME_BYTES = 256 * 1024 * 1024;
const FRAME_TAG_JSON = 0x01;
const FRAME_TAG_BINARY = 0x02;
const BINARY_HEADER_LENGTH_BYTES = 4;
const MAX_JSON_VALIDATION_DEPTH = 64;
const EMPTY_BUFFER = Buffer.alloc(0);

export const NEUTRAL_FRAME_PROTOCOL_VERSION = 10;

export class TerminalWorkerFrameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TerminalWorkerFrameError";
  }
}

export interface TerminalWorkerFrameCodec {
  readonly kind: "neutral" | "v8";
  encodeFrame(value: unknown): Buffer;
  decodePayload(payload: Buffer): unknown;
}

interface TerminalReplayDataFrame {
  type: "terminalReplay";
  requestId: string;
  event: {
    type: "data";
    data: Uint8Array;
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isTerminalReplayDataFrame(value: unknown): value is TerminalReplayDataFrame {
  if (!isPlainObject(value)) return false;
  if (value.type !== "terminalReplay" || typeof value.requestId !== "string") return false;
  const event = value.event;
  if (!isPlainObject(event)) return false;
  if (event.type !== "data" || !(event.data instanceof Uint8Array)) return false;
  // Require the exact shape so an unexpected field is never silently dropped by the binary header.
  return Object.keys(value).length === 3 && Object.keys(event).length === 2;
}

function assertJsonSafe(value: unknown, depth: number): void {
  if (depth > MAX_JSON_VALIDATION_DEPTH) {
    throw new TerminalWorkerFrameError("Terminal worker frame exceeds maximum nesting depth");
  }
  if (value === null || value === undefined) return;
  const kind = typeof value;
  if (kind === "string" || kind === "boolean") return;
  if (kind === "number") {
    if (!Number.isFinite(value)) {
      throw new TerminalWorkerFrameError(
        `Terminal worker frame contains non-finite number: ${String(value)}`,
      );
    }
    return;
  }
  if (kind !== "object") {
    throw new TerminalWorkerFrameError(`Terminal worker frame contains unsupported ${kind} value`);
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      const element = value[index];
      if (element === undefined) {
        throw new TerminalWorkerFrameError(
          "Terminal worker frame array contains unsupported undefined element",
        );
      }
      assertJsonSafe(element, depth + 1);
    }
    return;
  }
  if (!isPlainObject(value)) {
    const name = (value as { constructor?: { name?: string } }).constructor?.name ?? "object";
    throw new TerminalWorkerFrameError(
      `Terminal worker frame contains unsupported non-plain object: ${name}`,
    );
  }
  for (const key in value) {
    if (Object.hasOwn(value, key)) {
      assertJsonSafe(value[key], depth + 1);
    }
  }
}

function encodeNeutralFrame(value: unknown): Buffer {
  if (isTerminalReplayDataFrame(value)) {
    const headerJson = JSON.stringify({
      type: "terminalReplay",
      requestId: value.requestId,
      event: { type: "data" },
    });
    const headerBytes = Buffer.byteLength(headerJson, "utf8");
    const data = value.event.data;
    const payloadLength = 1 + BINARY_HEADER_LENGTH_BYTES + headerBytes + data.byteLength;
    if (payloadLength > MAX_FRAME_BYTES) {
      throw new TerminalWorkerFrameError(
        `Terminal worker frame of ${payloadLength} bytes is too large`,
      );
    }
    const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payloadLength);
    frame.writeUInt32BE(payloadLength, 0);
    frame[FRAME_HEADER_BYTES] = FRAME_TAG_BINARY;
    frame.writeUInt32BE(headerBytes, FRAME_HEADER_BYTES + 1);
    const headerOffset = FRAME_HEADER_BYTES + 1 + BINARY_HEADER_LENGTH_BYTES;
    frame.write(headerJson, headerOffset, headerBytes, "utf8");
    frame.set(data, headerOffset + headerBytes);
    return frame;
  }

  if (value === undefined) {
    throw new TerminalWorkerFrameError("Terminal worker frame cannot encode undefined");
  }
  assertJsonSafe(value, 0);

  let json: string;
  try {
    json = JSON.stringify(value);
  } catch (error) {
    throw new TerminalWorkerFrameError(
      `Cannot serialize terminal worker frame: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const jsonBytes = Buffer.byteLength(json, "utf8");
  const payloadLength = 1 + jsonBytes;
  if (payloadLength > MAX_FRAME_BYTES) {
    throw new TerminalWorkerFrameError(
      `Terminal worker frame of ${payloadLength} bytes is too large`,
    );
  }
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payloadLength);
  frame.writeUInt32BE(payloadLength, 0);
  frame[FRAME_HEADER_BYTES] = FRAME_TAG_JSON;
  frame.write(json, FRAME_HEADER_BYTES + 1, jsonBytes, "utf8");
  return frame;
}

function decodeNeutralPayload(payload: Buffer): unknown {
  if (payload.length === 0) {
    throw new TerminalWorkerFrameError("Terminal worker frame payload is empty");
  }
  const tag = payload[0]!;
  if (tag === FRAME_TAG_JSON) {
    try {
      return JSON.parse(payload.toString("utf8", 1));
    } catch (error) {
      throw new TerminalWorkerFrameError(
        `Malformed JSON terminal worker frame: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (tag === FRAME_TAG_BINARY) {
    const headerStart = 1 + BINARY_HEADER_LENGTH_BYTES;
    if (payload.length < headerStart) {
      throw new TerminalWorkerFrameError("Truncated binary terminal worker frame header");
    }
    const headerLength = payload.readUInt32BE(1);
    const headerEnd = headerStart + headerLength;
    if (headerEnd > payload.length) {
      throw new TerminalWorkerFrameError(
        `Binary terminal worker frame header length ${headerLength} exceeds payload of ${payload.length} bytes`,
      );
    }
    let header: unknown;
    try {
      header = JSON.parse(payload.toString("utf8", headerStart, headerEnd));
    } catch (error) {
      throw new TerminalWorkerFrameError(
        `Malformed binary terminal worker frame header: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (
      !isPlainObject(header) ||
      header.type !== "terminalReplay" ||
      typeof header.requestId !== "string" ||
      !isPlainObject(header.event) ||
      header.event.type !== "data"
    ) {
      throw new TerminalWorkerFrameError("Invalid binary terminal worker frame header");
    }
    // Copy out of the receive buffer so callers get an independent Uint8Array and do not
    // retain larger socket chunk buffers.
    const data = new Uint8Array(payload.length - headerEnd);
    data.set(payload.subarray(headerEnd));
    return {
      type: "terminalReplay",
      requestId: header.requestId,
      event: { type: "data", data },
    };
  }
  throw new TerminalWorkerFrameError(
    `Unsupported terminal worker frame tag: 0x${tag.toString(16).padStart(2, "0")}`,
  );
}

export const NEUTRAL_FRAME_CODEC: TerminalWorkerFrameCodec = {
  kind: "neutral",
  encodeFrame: encodeNeutralFrame,
  decodePayload: decodeNeutralPayload,
};

export const LEGACY_V8_FRAME_CODEC: TerminalWorkerFrameCodec = {
  kind: "v8",
  encodeFrame(value: unknown): Buffer {
    const payload = serialize(value);
    if (payload.length > MAX_FRAME_BYTES) {
      throw new TerminalWorkerFrameError(
        `Terminal worker frame of ${payload.length} bytes is too large`,
      );
    }
    const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.length);
    frame.writeUInt32BE(payload.length, 0);
    frame.set(payload, FRAME_HEADER_BYTES);
    return frame;
  },
  decodePayload(payload: Buffer): unknown {
    try {
      return deserialize(payload);
    } catch (error) {
      throw new TerminalWorkerFrameError(
        `Malformed legacy v8 terminal worker frame: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  },
};

export function frameCodecForProtocolVersion(protocolVersion: unknown): TerminalWorkerFrameCodec {
  if (
    typeof protocolVersion === "number" &&
    Number.isSafeInteger(protocolVersion) &&
    protocolVersion < NEUTRAL_FRAME_PROTOCOL_VERSION
  ) {
    return LEGACY_V8_FRAME_CODEC;
  }
  return NEUTRAL_FRAME_CODEC;
}

export function encodeFrame(
  value: unknown,
  codec: TerminalWorkerFrameCodec = NEUTRAL_FRAME_CODEC,
): Buffer {
  return codec.encodeFrame(value);
}

export class FrameDecoder {
  private buffered: Buffer = EMPTY_BUFFER;
  private readonly codec: TerminalWorkerFrameCodec;

  constructor(codec: TerminalWorkerFrameCodec = NEUTRAL_FRAME_CODEC) {
    this.codec = codec;
  }

  push(chunk: Buffer): unknown[] {
    this.buffered = this.buffered.length === 0 ? chunk : Buffer.concat([this.buffered, chunk]);
    const messages: unknown[] = [];
    while (this.buffered.length >= FRAME_HEADER_BYTES) {
      const length = this.buffered.readUInt32BE(0);
      if (length > MAX_FRAME_BYTES) {
        throw new TerminalWorkerFrameError(`Terminal worker frame of ${length} bytes is too large`);
      }
      const end = FRAME_HEADER_BYTES + length;
      if (this.buffered.length < end) break;
      const payload = this.buffered.subarray(FRAME_HEADER_BYTES, end);
      this.buffered = end === this.buffered.length ? EMPTY_BUFFER : this.buffered.subarray(end);
      messages.push(this.codec.decodePayload(payload));
    }
    return messages;
  }
}

export interface FramedSocket {
  readonly socket: Socket;
  send(message: unknown, callback?: (error: Error | null) => void): boolean;
  sendAndWait(message: unknown): Promise<void>;
  close(): void;
}

/**
 * Wraps a connected socket in length-prefixed frames. A malformed frame destroys the socket:
 * the peer is either not a terminal worker endpoint or is corrupt, and both end the session.
 */
export function attachFramedSocket(
  socket: Socket,
  onMessage: (message: unknown) => void,
  codec: TerminalWorkerFrameCodec = NEUTRAL_FRAME_CODEC,
): FramedSocket {
  const decoder = new FrameDecoder(codec);
  socket.on("data", (chunk: Buffer) => {
    let messages: unknown[];
    try {
      messages = decoder.push(chunk);
    } catch (error) {
      socket.destroy(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    for (const message of messages) {
      if (socket.destroyed) return;
      onMessage(message);
    }
  });
  return {
    socket,
    send(message, callback) {
      if (socket.destroyed || !socket.writable) {
        callback?.(new Error("Terminal worker socket is closed"));
        return false;
      }
      let frame: Buffer;
      try {
        frame = codec.encodeFrame(message);
      } catch (error) {
        callback?.(error instanceof Error ? error : new Error(String(error)));
        return false;
      }
      return socket.write(frame, (error) => callback?.(error ?? null));
    },
    sendAndWait(message) {
      return new Promise<void>((resolve, reject) => {
        this.send(message, (error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    },
    close() {
      socket.end(() => socket.destroy());
    },
  };
}
