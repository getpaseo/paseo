import { inflateRawSync } from "node:zlib";

const FRAME_OPCODE = 0x31;
const FRAME_VERSION = 1;
const FRAME_KIND_TEXT = 0;
const FRAME_KIND_BINARY = 1;
const FRAME_HEADER_BYTES = 4;
const FLAG_START = 1;
const FLAG_END = 2;
const FLAG_ENCODED = 4;

export interface AssembledWsFrame {
  text: string | null;
  binary: Buffer | null;
  frames: Array<string | Buffer>;
}

/**
 * Decodes an uncompressed WebSocket text frame or a single-chunk 0x31 framed
 * (optionally deflate-raw compressed) text Buffer to UTF-8 text.
 */
export function decodeWsTextFrame(payload: string | Buffer): string | null {
  if (typeof payload === "string") return payload;
  if (
    payload.byteLength < FRAME_HEADER_BYTES ||
    payload[0] !== FRAME_OPCODE ||
    payload[1] !== FRAME_VERSION ||
    payload[2] !== FRAME_KIND_TEXT
  ) {
    return null;
  }
  const flags = payload[3]!;
  if ((flags & FLAG_START) === 0 || (flags & FLAG_END) === 0) return null;
  const body = payload.subarray(FRAME_HEADER_BYTES);
  try {
    return ((flags & FLAG_ENCODED) !== 0 ? inflateRawSync(body) : body).toString("utf8");
  } catch {
    return null;
  }
}

/**
 * Decodes an uncompressed binary WebSocket frame or a single-chunk 0x31 framed
 * (optionally deflate-raw compressed) binary Buffer.
 */
export function decodeWsBinaryFrame(payload: string | Buffer): Buffer | null {
  if (typeof payload === "string") return null;
  if (payload.byteLength < FRAME_HEADER_BYTES || payload[0] !== FRAME_OPCODE) {
    return payload;
  }
  if (payload[1] !== FRAME_VERSION || payload[2] !== FRAME_KIND_BINARY) {
    return null;
  }
  const flags = payload[3]!;
  if ((flags & FLAG_START) === 0 || (flags & FLAG_END) === 0) return null;
  const body = payload.subarray(FRAME_HEADER_BYTES);
  try {
    return (flags & FLAG_ENCODED) !== 0 ? inflateRawSync(body) : body;
  } catch {
    return null;
  }
}

/**
 * Parses JSON from an uncompressed WebSocket text frame or a single-chunk 0x31
 * text frame. Returns null for non-text binary frames or invalid JSON.
 */
export function parseWsJsonFrame<T = unknown>(payload: string | Buffer): T | null {
  const text = decodeWsTextFrame(payload);
  if (text === null) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

/**
 * Stateful per-direction WebSocket frame assembler for Playwright E2E gates and
 * observers. Handles uncompressed strings, raw binary frames, single-chunk 0x31
 * frames, and multi-chunk 0x31 frames (both text and binary).
 *
 * Returns null while buffering non-final chunks of a multi-chunk 0x31 frame.
 */
export function createWsFrameAssembler(): (payload: string | Buffer) => AssembledWsFrame | null {
  let pendingRaw: Buffer[] | null = null;
  let pendingBodies: Buffer[] | null = null;
  let pendingKind = 0;
  let pendingEncoded = false;

  const finalize = (
    kind: number,
    encoded: boolean,
    body: Buffer,
    frames: Array<string | Buffer>,
  ): AssembledWsFrame => {
    try {
      const bytes = encoded ? inflateRawSync(body) : body;
      if (kind === FRAME_KIND_TEXT) {
        return { text: bytes.toString("utf8"), binary: null, frames };
      }
      if (kind === FRAME_KIND_BINARY) {
        return { text: null, binary: bytes, frames };
      }
      return { text: null, binary: null, frames };
    } catch {
      return { text: null, binary: null, frames };
    }
  };

  return (payload: string | Buffer): AssembledWsFrame | null => {
    if (typeof payload === "string") {
      return { text: payload, binary: null, frames: [payload] };
    }
    if (
      payload.byteLength < FRAME_HEADER_BYTES ||
      payload[0] !== FRAME_OPCODE ||
      payload[1] !== FRAME_VERSION ||
      (payload[2] !== FRAME_KIND_TEXT && payload[2] !== FRAME_KIND_BINARY)
    ) {
      return { text: null, binary: payload, frames: [payload] };
    }
    const kind = payload[2]!;
    const flags = payload[3]!;
    const isStart = (flags & FLAG_START) !== 0;
    const isEnd = (flags & FLAG_END) !== 0;
    const isEncoded = (flags & FLAG_ENCODED) !== 0;
    const body = payload.subarray(FRAME_HEADER_BYTES);

    if (isStart && isEnd) {
      pendingRaw = null;
      pendingBodies = null;
      return finalize(kind, isEncoded, body, [payload]);
    }

    if (isStart) {
      pendingRaw = [payload];
      pendingBodies = [body];
      pendingKind = kind;
      pendingEncoded = isEncoded;
      return null;
    }

    if (!pendingRaw || !pendingBodies) {
      return { text: null, binary: null, frames: [payload] };
    }

    pendingRaw.push(payload);
    pendingBodies.push(body);
    if (!isEnd) return null;

    const frames = pendingRaw;
    const combined = Buffer.concat(pendingBodies);
    const k = pendingKind;
    const enc = pendingEncoded;
    pendingRaw = null;
    pendingBodies = null;
    return finalize(k, enc, combined, frames);
  };
}

/**
 * Stateful per-direction decoder that returns the UTF-8 text of uncompressed or
 * 0x31 (single- or multi-chunk, compressed or uncompressed) text frames.
 */
export function createWsTextFrameDecoder(): (payload: string | Buffer) => string | null {
  const assemble = createWsFrameAssembler();
  return (payload: string | Buffer): string | null => assemble(payload)?.text ?? null;
}

export function sendWsFrames(
  target: { send(data: string | Buffer): void },
  frames: string | Buffer | ReadonlyArray<string | Buffer>,
): void {
  if (Array.isArray(frames)) {
    for (const frame of frames) target.send(frame);
    return;
  }
  target.send(frames as string | Buffer);
}
