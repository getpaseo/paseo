import type { DaemonTransport } from "@getpaseo/client/internal/daemon-client";
import { sha1 } from "@noble/hashes/legacy.js";
import { toBase64 } from "./base64";

/*
 * A WebSocket client (RFC 6455) over any byte stream, for a daemon reached through an SSH
 * channel: there is no socket for the platform's WebSocket to open. It offers no extensions,
 * sends every message as one masked frame, and answers pings and closes as the RFC asks.
 */

export interface ByteStream {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
}

export interface StreamConnection {
  stream: ByteStream;
  /** Ends the stream and whatever carries it. */
  close(): Promise<void>;
}

export interface WebSocketRequest {
  url: string;
  headers?: Record<string, string>;
  protocols?: string[];
}

/** The daemon answered the upgrade with something other than a WebSocket. */
export class WebSocketHandshakeError extends Error {
  override name = "WebSocketHandshakeError";
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
  }
}

/** The daemon broke the framing rules, which closes the connection with code 1002 or 1009. */
export class WebSocketProtocolError extends Error {
  override name = "WebSocketProtocolError";
  constructor(
    message: string,
    readonly closeCode: 1002 | 1009,
  ) {
    super(message);
  }
}

export interface WebSocketCloseEvent {
  code: number;
  reason: string;
  wasClean: boolean;
}

const ACCEPT_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_HANDSHAKE_BYTES = 16 * 1024;
const MAX_MESSAGE_BYTES = 256 * 1024 * 1024;
const CLOSE_WAIT_MS = 2_000;
const MAX_CLOSE_REASON_BYTES = 123;

const OPCODE = { continuation: 0, text: 1, binary: 2, close: 8, ping: 9, pong: 10 } as const;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function randomBytes(length: number): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(length));
}

function acceptFor(key: string): string {
  return toBase64(sha1(encoder.encode(key + ACCEPT_GUID)));
}

/** Received bytes, read by exact lengths without copying them into one buffer as they arrive. */
class ByteQueue {
  #chunks: Uint8Array[] = [];
  #length = 0;

  get length(): number {
    return this.#length;
  }

  push(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    this.#chunks.push(chunk);
    this.#length += chunk.length;
  }

  peek(count: number): Uint8Array {
    return this.#copy(count, false);
  }

  take(count: number): Uint8Array {
    return this.#copy(count, true);
  }

  #copy(count: number, consume: boolean): Uint8Array {
    const out = new Uint8Array(count);
    let filled = 0;
    let index = 0;
    while (filled < count) {
      const chunk = this.#chunks[index];
      const used = Math.min(chunk.length, count - filled);
      out.set(chunk.subarray(0, used), filled);
      filled += used;
      if (!consume) {
        index++;
      } else if (used === chunk.length) {
        this.#chunks.shift();
      } else {
        this.#chunks[index] = chunk.subarray(used);
      }
    }
    if (consume) this.#length -= count;
    return out;
  }
}

function encodeHandshake(request: WebSocketRequest, key: string): Uint8Array {
  const url = new URL(request.url);
  const lines = [
    `GET ${url.pathname}${url.search} HTTP/1.1`,
    `Host: ${url.host}`,
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Key: ${key}`,
    "Sec-WebSocket-Version: 13",
  ];
  if (request.protocols && request.protocols.length > 0) {
    lines.push(`Sec-WebSocket-Protocol: ${request.protocols.join(", ")}`);
  }
  for (const [name, value] of Object.entries(request.headers ?? {})) {
    if (/[\r\n]/.test(name) || /[\r\n]/.test(value)) {
      throw new Error(`The ${name} header holds a line break`);
    }
    lines.push(`${name}: ${value}`);
  }
  return encoder.encode(`${lines.join("\r\n")}\r\n\r\n`);
}

function headerEnd(bytes: Uint8Array): number {
  for (let index = 3; index < bytes.length; index++) {
    if (
      bytes[index - 3] === 13 &&
      bytes[index - 2] === 10 &&
      bytes[index - 1] === 13 &&
      bytes[index] === 10
    ) {
      return index + 1;
    }
  }
  return -1;
}

function checkUpgrade(head: string, key: string, protocols: readonly string[]): void {
  const [statusLine, ...headerLines] = head.split("\r\n");
  const status = /^HTTP\/1\.1 (\d{3})(?: (.*))?$/.exec(statusLine);
  if (!status) throw new WebSocketHandshakeError(`Not an HTTP response: ${statusLine}`, null);
  const code = Number(status[1]);
  if (code !== 101) {
    throw new WebSocketHandshakeError(
      `The daemon refused the WebSocket upgrade: HTTP ${code} ${status[2] ?? ""}`.trim(),
      code,
    );
  }
  const headers = new Map<string, string>();
  for (const line of headerLines) {
    const colon = line.indexOf(":");
    if (colon > 0)
      headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  if (headers.get("upgrade")?.toLowerCase() !== "websocket") {
    throw new WebSocketHandshakeError("The upgrade response is not for a WebSocket", code);
  }
  if (headers.get("sec-websocket-accept") !== acceptFor(key)) {
    throw new WebSocketHandshakeError(
      "The upgrade response has the wrong Sec-WebSocket-Accept",
      code,
    );
  }
  const protocol = headers.get("sec-websocket-protocol");
  if (protocol !== undefined && !protocols.includes(protocol)) {
    throw new WebSocketHandshakeError(`The daemon chose a protocol not offered: ${protocol}`, code);
  }
  if (headers.has("sec-websocket-extensions")) {
    throw new WebSocketHandshakeError("The daemon chose an extension not offered", code);
  }
}

function encodeFrame(opcode: number, payload: Uint8Array): Uint8Array {
  const length = payload.length;
  let lengthBytes = 0;
  if (length >= 65536) lengthBytes = 8;
  else if (length >= 126) lengthBytes = 2;
  const maskAt = 2 + lengthBytes;
  const out = new Uint8Array(maskAt + 4 + length);
  const view = new DataView(out.buffer);
  out[0] = 0x80 | opcode;
  if (lengthBytes === 8) {
    out[1] = 0x80 | 127;
    view.setUint32(2, Math.floor(length / 2 ** 32));
    view.setUint32(6, length >>> 0);
  } else if (lengthBytes === 2) {
    out[1] = 0x80 | 126;
    view.setUint16(2, length);
  } else {
    out[1] = 0x80 | length;
  }
  const mask = randomBytes(4);
  out.set(mask, maskAt);
  const payloadAt = maskAt + 4;
  for (let index = 0; index < length; index++) {
    out[payloadAt + index] = payload[index] ^ mask[index & 3];
  }
  return out;
}

function encodeClose(code: number, reason: string): Uint8Array {
  let reasonBytes = encoder.encode(reason);
  if (reasonBytes.length > MAX_CLOSE_REASON_BYTES) {
    reasonBytes = reasonBytes.subarray(0, MAX_CLOSE_REASON_BYTES);
  }
  const payload = new Uint8Array(2 + reasonBytes.length);
  new DataView(payload.buffer).setUint16(0, code);
  payload.set(reasonBytes, 2);
  return encodeFrame(OPCODE.close, payload);
}

/** What a sender may put in a close frame (RFC 6455 §7.4.1); anything else is sent as 1000. */
function sendableCloseCode(code: number | undefined): number {
  if (code === undefined) return 1000;
  if (code === 1000 || (code >= 3000 && code <= 4999)) return code;
  return 1000;
}

interface Frame {
  fin: boolean;
  opcode: number;
  payload: Uint8Array;
}

/** The next whole frame in `queue`, or null until more bytes arrive. */
function readFrame(queue: ByteQueue): Frame | null {
  if (queue.length < 2) return null;
  const head = queue.peek(2);
  if ((head[0] & 0x70) !== 0) throw new WebSocketProtocolError("A frame sets a reserved bit", 1002);
  if ((head[1] & 0x80) !== 0) throw new WebSocketProtocolError("The daemon masked a frame", 1002);
  const opcode = head[0] & 0x0f;
  const shortLength = head[1] & 0x7f;
  let headerLength = 2;
  if (shortLength === 126) headerLength = 4;
  else if (shortLength === 127) headerLength = 10;
  if (queue.length < headerLength) return null;
  const view = new DataView(queue.peek(headerLength).buffer);
  let length = shortLength;
  if (shortLength === 126) {
    length = view.getUint16(2);
  } else if (shortLength === 127) {
    length = view.getUint32(2) * 2 ** 32 + view.getUint32(6);
  }
  if (length > MAX_MESSAGE_BYTES) {
    throw new WebSocketProtocolError(`A ${length}-byte frame is over the limit`, 1009);
  }
  if (queue.length < headerLength + length) return null;
  queue.take(headerLength);
  return { fin: (head[0] & 0x80) !== 0, opcode, payload: queue.take(length) };
}

function concatBytes(parts: readonly Uint8Array[], length: number): Uint8Array {
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

type Phase = "connecting" | "open" | "closing" | "closed";
type MessageHandler = (data: unknown, isBinary: boolean) => void | Promise<void>;

/**
 * A `DaemonTransport` speaking WebSocket over the stream `open` provides. Failures close the
 * transport with the Error itself, so the client shows what went wrong rather than a code.
 */
export function createStreamWebSocketTransport(
  open: () => Promise<StreamConnection>,
  request: WebSocketRequest,
): DaemonTransport {
  const openHandlers = new Set<() => void>();
  const closeHandlers = new Set<(event?: unknown) => void>();
  const messageHandlers = new Set<MessageHandler>();

  let phase: Phase = "connecting";
  let connection: StreamConnection | null = null;
  let writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  let closeSent = false;
  let closeTimer: ReturnType<typeof setTimeout> | null = null;

  function finish(event: WebSocketCloseEvent | Error): void {
    if (phase === "closed") return;
    phase = "closed";
    if (closeTimer !== null) clearTimeout(closeTimer);
    void connection?.close().catch(() => undefined);
    for (const handler of closeHandlers) handler(event);
  }

  function write(bytes: Uint8Array): Promise<void> {
    if (!writer) return Promise.reject(new Error("The WebSocket is not connected"));
    const written = writer.write(bytes);
    written.catch((error: unknown) => {
      finish(error instanceof Error ? error : new Error(String(error)));
    });
    return written;
  }

  function sendClose(code: number, reason: string): void {
    if (closeSent) return;
    closeSent = true;
    void write(encodeClose(code, reason)).catch(() => undefined);
  }

  function deliver(opcode: number, payload: Uint8Array): void {
    const data = opcode === OPCODE.text ? decoder.decode(payload) : payload;
    for (const handler of messageHandlers) void handler(data, opcode === OPCODE.binary);
  }

  function handleClose(payload: Uint8Array): void {
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const code = payload.length >= 2 ? view.getUint16(0) : 1005;
    const reason = payload.length > 2 ? decoder.decode(payload.subarray(2)) : "";
    sendClose(code === 1005 ? 1000 : code, "");
    finish({ code, reason, wasClean: true });
  }

  async function readFrames(reader: ReadableStreamDefaultReader<Uint8Array>, queue: ByteQueue) {
    let fragments: Uint8Array[] = [];
    let fragmentedOpcode: number | null = null;
    let fragmentedBytes = 0;
    for (;;) {
      // finish() may run while a read is pending, from a close, a failed write or a timeout.
      if (phase === "closed") return;
      const frame = readFrame(queue);
      if (!frame) {
        const { done, value } = await reader.read();
        if (done) return;
        queue.push(value);
        continue;
      }
      if (frame.opcode >= OPCODE.close) {
        if (!frame.fin || frame.payload.length > 125) {
          throw new WebSocketProtocolError("A control frame is fragmented or too long", 1002);
        }
        if (frame.opcode === OPCODE.close) {
          handleClose(frame.payload);
          return;
        }
        if (frame.opcode === OPCODE.ping) void write(encodeFrame(OPCODE.pong, frame.payload));
        continue;
      }
      if (frame.opcode === OPCODE.continuation) {
        if (fragmentedOpcode === null) {
          throw new WebSocketProtocolError("A continuation frame starts no message", 1002);
        }
      } else if (frame.opcode !== OPCODE.text && frame.opcode !== OPCODE.binary) {
        throw new WebSocketProtocolError(`Unknown opcode ${frame.opcode}`, 1002);
      } else if (fragmentedOpcode !== null) {
        throw new WebSocketProtocolError("A message starts inside another", 1002);
      } else {
        fragmentedOpcode = frame.opcode;
      }
      fragments.push(frame.payload);
      fragmentedBytes += frame.payload.length;
      if (fragmentedBytes > MAX_MESSAGE_BYTES) {
        throw new WebSocketProtocolError(`A message over ${MAX_MESSAGE_BYTES} bytes`, 1009);
      }
      if (frame.fin) {
        deliver(fragmentedOpcode, concatBytes(fragments, fragmentedBytes));
        fragments = [];
        fragmentedOpcode = null;
        fragmentedBytes = 0;
      }
    }
  }

  async function readUpgrade(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    key: string,
  ): Promise<ByteQueue> {
    const queue = new ByteQueue();
    for (;;) {
      const received = queue.peek(queue.length);
      const end = headerEnd(received);
      if (end >= 0) {
        const head = decoder.decode(received.subarray(0, end - 4));
        checkUpgrade(head, key, request.protocols ?? []);
        queue.take(end);
        return queue;
      }
      if (queue.length > MAX_HANDSHAKE_BYTES) {
        throw new WebSocketHandshakeError("The upgrade response is too long", null);
      }
      const { done, value } = await reader.read();
      if (done) throw new WebSocketHandshakeError("The connection closed during the upgrade", null);
      queue.push(value);
    }
  }

  async function run(): Promise<void> {
    const opened = await open();
    connection = opened;
    if (phase === "closed") {
      await opened.close();
      return;
    }
    writer = opened.stream.writable.getWriter();
    const reader = opened.stream.readable.getReader();
    const key = toBase64(randomBytes(16));
    await write(encodeHandshake(request, key));
    const queue = await readUpgrade(reader, key);
    if (phase !== "connecting") return;
    phase = "open";
    for (const handler of openHandlers) handler();
    try {
      await readFrames(reader, queue);
    } catch (error) {
      if (error instanceof WebSocketProtocolError) sendClose(error.closeCode, error.message);
      throw error;
    }
    finish({ code: 1006, reason: "The connection closed without a close frame", wasClean: false });
  }

  void run().catch((error: unknown) => {
    finish(error instanceof Error ? error : new Error(String(error)));
  });

  return {
    supportsDrain: true,
    send(data) {
      if (phase !== "open") throw new Error(`The WebSocket is not open (${phase})`);
      if (typeof data === "string") return write(encodeFrame(OPCODE.text, encoder.encode(data)));
      const payload = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
      return write(encodeFrame(OPCODE.binary, payload));
    },
    close(code, reason) {
      if (phase === "connecting") {
        finish({ code: sendableCloseCode(code), reason: reason ?? "", wasClean: false });
        return;
      }
      if (phase !== "open") return;
      phase = "closing";
      sendClose(sendableCloseCode(code), reason ?? "");
      closeTimer = setTimeout(() => {
        finish({ code: sendableCloseCode(code), reason: reason ?? "", wasClean: false });
      }, CLOSE_WAIT_MS);
    },
    onMessage(handler) {
      messageHandlers.add(handler);
      return () => messageHandlers.delete(handler);
    },
    onOpen(handler) {
      openHandlers.add(handler);
      return () => openHandlers.delete(handler);
    },
    onClose(handler) {
      closeHandlers.add(handler);
      return () => closeHandlers.delete(handler);
    },
    // Every failure closes the transport with its Error, so there is nothing else to report.
    onError() {
      return () => undefined;
    },
  };
}
