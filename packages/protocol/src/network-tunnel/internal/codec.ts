export const NETWORK_TUNNEL_PROTOCOL_VERSION = 1;
export const NETWORK_TUNNEL_HEADER_BYTES = 16;
export const NETWORK_TUNNEL_MAX_DATA_PAYLOAD_BYTES = 64 * 1024;
export const NETWORK_TUNNEL_DEFAULT_INITIAL_STREAM_WINDOW_BYTES = 512 * 1024;
export const NETWORK_TUNNEL_DEFAULT_INITIAL_CONNECTION_WINDOW_BYTES = 4 * 1024 * 1024;
export const NETWORK_TUNNEL_MAX_CONCURRENT_STREAMS = 256;

const MAX_HOST_BYTES = 1024;
const MAX_CLOSE_MESSAGE_BYTES = 1024;
const MAX_PING_PAYLOAD_BYTES = 64;
const MAX_UINT16 = 0xffff;

export enum NetworkTunnelFrameType {
  Open = 1,
  Opened = 2,
  Data = 3,
  WindowUpdate = 4,
  HalfClose = 5,
  Close = 6,
  Ping = 7,
  Pong = 8,
}

export enum NetworkTunnelCloseReason {
  Normal = 0,
  RemoteClosed = 1,
  ConnectRefused = 2,
  HostUnreachable = 3,
  DnsFailed = 4,
  PolicyDenied = 5,
  Timeout = 6,
  StreamLimitExceeded = 7,
  FlowControlError = 8,
  ProtocolError = 9,
  InternalError = 10,
  Reset = 11,
}

export type NetworkTunnelCodecErrorCode =
  | "truncated_header"
  | "unsupported_version"
  | "unknown_frame_type"
  | "length_mismatch"
  | "payload_too_large"
  | "invalid_stream_id"
  | "invalid_flags"
  | "invalid_reserved"
  | "invalid_payload"
  | "invalid_utf8";

export class NetworkTunnelCodecError extends Error {
  readonly code: NetworkTunnelCodecErrorCode;

  constructor(code: NetworkTunnelCodecErrorCode, message: string) {
    super(message);
    this.name = "NetworkTunnelCodecError";
    this.code = code;
  }
}

export type NetworkTunnelFrame =
  | {
      type: "open";
      streamId: number;
      host: string;
      port: number;
      flags?: number;
    }
  | {
      type: "opened";
      streamId: number;
      initialWindowBytes: number;
      flags?: number;
    }
  | {
      type: "data";
      streamId: number;
      data: Uint8Array;
      flags?: number;
    }
  | {
      type: "window_update";
      streamId: number;
      creditBytes: number;
      flags?: number;
    }
  | {
      type: "half_close";
      streamId: number;
      flags?: number;
    }
  | {
      type: "close";
      streamId: number;
      reason: NetworkTunnelCloseReason;
      message?: string;
      flags?: number;
    }
  | {
      type: "ping";
      payload?: Uint8Array;
      flags?: number;
    }
  | {
      type: "pong";
      payload?: Uint8Array;
      flags?: number;
    };

export type DecodedNetworkTunnelFrame =
  | {
      type: "open";
      streamId: number;
      host: string;
      port: number;
      flags: number;
    }
  | {
      type: "opened";
      streamId: number;
      initialWindowBytes: number;
      flags: number;
    }
  | {
      type: "data";
      streamId: number;
      data: Uint8Array;
      flags: number;
    }
  | {
      type: "window_update";
      streamId: number;
      creditBytes: number;
      flags: number;
    }
  | {
      type: "half_close";
      streamId: number;
      flags: number;
    }
  | {
      type: "close";
      streamId: number;
      reason: NetworkTunnelCloseReason;
      message?: string;
      flags: number;
    }
  | {
      type: "ping";
      payload: Uint8Array;
      flags: number;
    }
  | {
      type: "pong";
      payload: Uint8Array;
      flags: number;
    };

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });
const EMPTY_BYTES = new Uint8Array(0);

function isValidCloseReason(value: number): value is NetworkTunnelCloseReason {
  return (
    Number.isInteger(value) &&
    value >= NetworkTunnelCloseReason.Normal &&
    value <= NetworkTunnelCloseReason.Reset
  );
}

function assertUint16(value: number, code: NetworkTunnelCodecErrorCode, name: string): void {
  if ((value & MAX_UINT16) !== value) {
    throw new NetworkTunnelCodecError(code, `Invalid ${name}: ${value}`);
  }
}

function assertUint32(value: number, code: NetworkTunnelCodecErrorCode, name: string): void {
  if (value >>> 0 !== value) {
    throw new NetworkTunnelCodecError(code, `Invalid ${name}: ${value}`);
  }
}

function assertPositiveStreamId(streamId: number): void {
  assertUint32(streamId, "invalid_stream_id", "streamId");
  if (streamId === 0) {
    throw new NetworkTunnelCodecError("invalid_stream_id", "Stream frame requires streamId >= 1");
  }
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

function writeUint16BE(out: Uint8Array, offset: number, value: number): void {
  out[offset] = (value >>> 8) & 0xff;
  out[offset + 1] = value & 0xff;
}

function writeUint32BE(out: Uint8Array, offset: number, value: number): void {
  out[offset] = (value >>> 24) & 0xff;
  out[offset + 1] = (value >>> 16) & 0xff;
  out[offset + 2] = (value >>> 8) & 0xff;
  out[offset + 3] = value & 0xff;
}

function writeHeader(
  out: Uint8Array,
  frameType: NetworkTunnelFrameType,
  flags: number,
  streamId: number,
  payloadLength: number,
): void {
  assertUint16(flags, "invalid_flags", "flags");
  assertUint32(streamId, "invalid_stream_id", "streamId");
  assertUint32(payloadLength, "invalid_payload", "payloadLength");
  out[0] = NETWORK_TUNNEL_PROTOCOL_VERSION;
  out[1] = frameType;
  out[2] = (flags >>> 8) & 0xff;
  out[3] = flags & 0xff;
  out[4] = (streamId >>> 24) & 0xff;
  out[5] = (streamId >>> 16) & 0xff;
  out[6] = (streamId >>> 8) & 0xff;
  out[7] = streamId & 0xff;
  out[8] = (payloadLength >>> 24) & 0xff;
  out[9] = (payloadLength >>> 16) & 0xff;
  out[10] = (payloadLength >>> 8) & 0xff;
  out[11] = payloadLength & 0xff;
  out[12] = 0;
  out[13] = 0;
  out[14] = 0;
  out[15] = 0;
}

function decodeUtf8Strict(bytes: Uint8Array, label: string): string {
  try {
    return textDecoder.decode(bytes);
  } catch {
    throw new NetworkTunnelCodecError("invalid_utf8", `Invalid UTF-8 in ${label}`);
  }
}

function encodeOpenFrame(
  frame: Extract<NetworkTunnelFrame, { type: "open" }>,
  flags: number,
): Uint8Array {
  assertPositiveStreamId(frame.streamId);
  if (!Number.isInteger(frame.port) || frame.port < 1 || frame.port > MAX_UINT16) {
    throw new NetworkTunnelCodecError("invalid_payload", `Invalid port: ${frame.port}`);
  }
  const hostBytes = textEncoder.encode(frame.host);
  if (hostBytes.byteLength === 0 || hostBytes.byteLength > MAX_HOST_BYTES) {
    throw new NetworkTunnelCodecError(
      "invalid_payload",
      `Invalid host length: ${hostBytes.byteLength}`,
    );
  }
  const payloadLength = 4 + hostBytes.byteLength;
  const out = new Uint8Array(NETWORK_TUNNEL_HEADER_BYTES + payloadLength);
  writeHeader(out, NetworkTunnelFrameType.Open, flags, frame.streamId, payloadLength);
  writeUint16BE(out, NETWORK_TUNNEL_HEADER_BYTES, frame.port);
  writeUint16BE(out, NETWORK_TUNNEL_HEADER_BYTES + 2, hostBytes.byteLength);
  out.set(hostBytes, NETWORK_TUNNEL_HEADER_BYTES + 4);
  return out;
}

function encodeCloseFrame(
  frame: Extract<NetworkTunnelFrame, { type: "close" }>,
  flags: number,
): Uint8Array {
  assertPositiveStreamId(frame.streamId);
  if (!isValidCloseReason(frame.reason)) {
    throw new NetworkTunnelCodecError("invalid_payload", `Invalid close reason: ${frame.reason}`);
  }
  const messageBytes =
    frame.message !== undefined && frame.message.length > 0
      ? textEncoder.encode(frame.message)
      : EMPTY_BYTES;
  if (messageBytes.byteLength > MAX_CLOSE_MESSAGE_BYTES) {
    throw new NetworkTunnelCodecError(
      "payload_too_large",
      `Close message length ${messageBytes.byteLength} exceeds max ${MAX_CLOSE_MESSAGE_BYTES}`,
    );
  }
  const payloadLength = 2 + messageBytes.byteLength;
  const out = new Uint8Array(NETWORK_TUNNEL_HEADER_BYTES + payloadLength);
  writeHeader(out, NetworkTunnelFrameType.Close, flags, frame.streamId, payloadLength);
  writeUint16BE(out, NETWORK_TUNNEL_HEADER_BYTES, frame.reason);
  if (messageBytes.byteLength > 0) {
    out.set(messageBytes, NETWORK_TUNNEL_HEADER_BYTES + 2);
  }
  return out;
}

function encodePingPongFrame(
  frame: Extract<NetworkTunnelFrame, { type: "ping" | "pong" }>,
  flags: number,
): Uint8Array {
  const payload = frame.payload ?? EMPTY_BYTES;
  if (payload.byteLength > MAX_PING_PAYLOAD_BYTES) {
    throw new NetworkTunnelCodecError(
      "payload_too_large",
      `${frame.type} payload length ${payload.byteLength} exceeds max ${MAX_PING_PAYLOAD_BYTES}`,
    );
  }
  const out = new Uint8Array(NETWORK_TUNNEL_HEADER_BYTES + payload.byteLength);
  writeHeader(
    out,
    frame.type === "ping" ? NetworkTunnelFrameType.Ping : NetworkTunnelFrameType.Pong,
    flags,
    0,
    payload.byteLength,
  );
  if (payload.byteLength > 0) {
    out.set(payload, NETWORK_TUNNEL_HEADER_BYTES);
  }
  return out;
}

export function encodeNetworkTunnelFrame(frame: NetworkTunnelFrame): Uint8Array {
  const flags = frame.flags ?? 0;

  switch (frame.type) {
    case "open":
      return encodeOpenFrame(frame, flags);

    case "opened": {
      assertPositiveStreamId(frame.streamId);
      assertUint32(frame.initialWindowBytes, "invalid_payload", "initialWindowBytes");
      const out = new Uint8Array(NETWORK_TUNNEL_HEADER_BYTES + 4);
      writeHeader(out, NetworkTunnelFrameType.Opened, flags, frame.streamId, 4);
      writeUint32BE(out, NETWORK_TUNNEL_HEADER_BYTES, frame.initialWindowBytes);
      return out;
    }

    case "data": {
      assertPositiveStreamId(frame.streamId);
      const dataLength = frame.data.byteLength;
      if (dataLength > NETWORK_TUNNEL_MAX_DATA_PAYLOAD_BYTES) {
        throw new NetworkTunnelCodecError(
          "payload_too_large",
          `Data payload ${dataLength} exceeds max ${NETWORK_TUNNEL_MAX_DATA_PAYLOAD_BYTES}`,
        );
      }
      const out = new Uint8Array(NETWORK_TUNNEL_HEADER_BYTES + dataLength);
      writeHeader(out, NetworkTunnelFrameType.Data, flags, frame.streamId, dataLength);
      if (dataLength > 0) {
        out.set(frame.data, NETWORK_TUNNEL_HEADER_BYTES);
      }
      return out;
    }

    case "window_update": {
      assertUint32(frame.streamId, "invalid_stream_id", "streamId");
      assertUint32(frame.creditBytes, "invalid_payload", "creditBytes");
      if (frame.creditBytes === 0) {
        throw new NetworkTunnelCodecError(
          "invalid_payload",
          "WindowUpdate creditBytes must be > 0",
        );
      }
      const out = new Uint8Array(NETWORK_TUNNEL_HEADER_BYTES + 4);
      writeHeader(out, NetworkTunnelFrameType.WindowUpdate, flags, frame.streamId, 4);
      writeUint32BE(out, NETWORK_TUNNEL_HEADER_BYTES, frame.creditBytes);
      return out;
    }

    case "half_close": {
      assertPositiveStreamId(frame.streamId);
      const out = new Uint8Array(NETWORK_TUNNEL_HEADER_BYTES);
      writeHeader(out, NetworkTunnelFrameType.HalfClose, flags, frame.streamId, 0);
      return out;
    }

    case "close":
      return encodeCloseFrame(frame, flags);

    case "ping":
    case "pong":
      return encodePingPongFrame(frame, flags);
  }
}

function decodeOpenFrame(
  bytes: Uint8Array,
  flags: number,
  streamId: number,
  payloadLength: number,
): DecodedNetworkTunnelFrame {
  if (streamId === 0) {
    throw new NetworkTunnelCodecError("invalid_stream_id", "Open requires streamId >= 1");
  }
  if (payloadLength < 4) {
    throw new NetworkTunnelCodecError("invalid_payload", "Open payload too short");
  }
  const port = readUint16BE(bytes, NETWORK_TUNNEL_HEADER_BYTES);
  const hostLength = readUint16BE(bytes, NETWORK_TUNNEL_HEADER_BYTES + 2);
  if (port < 1) {
    throw new NetworkTunnelCodecError("invalid_payload", `Invalid Open port: ${port}`);
  }
  if (hostLength === 0 || hostLength > MAX_HOST_BYTES) {
    throw new NetworkTunnelCodecError("invalid_payload", `Invalid Open host length: ${hostLength}`);
  }
  if (payloadLength !== 4 + hostLength) {
    throw new NetworkTunnelCodecError(
      "invalid_payload",
      `Open payload length ${payloadLength} does not match host length ${hostLength}`,
    );
  }
  const host = decodeUtf8Strict(
    bytes.subarray(NETWORK_TUNNEL_HEADER_BYTES + 4, NETWORK_TUNNEL_HEADER_BYTES + 4 + hostLength),
    "Open host",
  );
  return { type: "open", streamId, host, port, flags };
}

function decodeCloseFrame(
  bytes: Uint8Array,
  flags: number,
  streamId: number,
  payloadLength: number,
): DecodedNetworkTunnelFrame {
  if (streamId === 0) {
    throw new NetworkTunnelCodecError("invalid_stream_id", "Close requires streamId >= 1");
  }
  if (payloadLength < 2) {
    throw new NetworkTunnelCodecError("invalid_payload", "Close payload too short");
  }
  if (payloadLength - 2 > MAX_CLOSE_MESSAGE_BYTES) {
    throw new NetworkTunnelCodecError(
      "payload_too_large",
      `Close message exceeds max ${MAX_CLOSE_MESSAGE_BYTES} bytes`,
    );
  }
  const reason = readUint16BE(bytes, NETWORK_TUNNEL_HEADER_BYTES);
  if (!isValidCloseReason(reason)) {
    throw new NetworkTunnelCodecError("invalid_payload", `Unknown close reason: ${reason}`);
  }
  if (payloadLength === 2) {
    return { type: "close", streamId, reason, flags };
  }
  const message = decodeUtf8Strict(
    bytes.subarray(NETWORK_TUNNEL_HEADER_BYTES + 2),
    "Close message",
  );
  return { type: "close", streamId, reason, message, flags };
}

function decodePingPongFrame(
  type: "ping" | "pong",
  bytes: Uint8Array,
  flags: number,
  streamId: number,
  payloadLength: number,
): DecodedNetworkTunnelFrame {
  if (streamId !== 0) {
    throw new NetworkTunnelCodecError("invalid_stream_id", `${type} requires streamId === 0`);
  }
  if (payloadLength > MAX_PING_PAYLOAD_BYTES) {
    throw new NetworkTunnelCodecError(
      "payload_too_large",
      `${type} payload exceeds max ${MAX_PING_PAYLOAD_BYTES} bytes`,
    );
  }
  return {
    type,
    payload: payloadLength === 0 ? EMPTY_BYTES : bytes.slice(NETWORK_TUNNEL_HEADER_BYTES),
    flags,
  };
}

function decodeOpenedFrame(
  bytes: Uint8Array,
  flags: number,
  streamId: number,
  payloadLength: number,
): DecodedNetworkTunnelFrame {
  if (streamId === 0) {
    throw new NetworkTunnelCodecError("invalid_stream_id", "Opened requires streamId >= 1");
  }
  if (payloadLength !== 4) {
    throw new NetworkTunnelCodecError("invalid_payload", "Opened payload must be 4 bytes");
  }
  const initialWindowBytes = readUint32BE(bytes, NETWORK_TUNNEL_HEADER_BYTES);
  return {
    type: "opened",
    streamId,
    initialWindowBytes,
    flags,
  };
}

function decodeDataFrame(
  bytes: Uint8Array,
  flags: number,
  streamId: number,
  payloadLength: number,
): DecodedNetworkTunnelFrame {
  if (streamId === 0) {
    throw new NetworkTunnelCodecError("invalid_stream_id", "Data requires streamId >= 1");
  }
  if (payloadLength > NETWORK_TUNNEL_MAX_DATA_PAYLOAD_BYTES) {
    throw new NetworkTunnelCodecError(
      "payload_too_large",
      `Data payload ${payloadLength} exceeds max ${NETWORK_TUNNEL_MAX_DATA_PAYLOAD_BYTES}`,
    );
  }
  return {
    type: "data",
    streamId,
    data: payloadLength === 0 ? EMPTY_BYTES : bytes.slice(NETWORK_TUNNEL_HEADER_BYTES),
    flags,
  };
}

function decodeWindowUpdateFrame(
  bytes: Uint8Array,
  flags: number,
  streamId: number,
  payloadLength: number,
): DecodedNetworkTunnelFrame {
  if (payloadLength !== 4) {
    throw new NetworkTunnelCodecError("invalid_payload", "WindowUpdate payload must be 4 bytes");
  }
  const creditBytes = readUint32BE(bytes, NETWORK_TUNNEL_HEADER_BYTES);
  if (creditBytes === 0) {
    throw new NetworkTunnelCodecError("invalid_payload", "WindowUpdate creditBytes must be > 0");
  }
  return {
    type: "window_update",
    streamId,
    creditBytes,
    flags,
  };
}

function decodeHalfCloseFrame(
  flags: number,
  streamId: number,
  payloadLength: number,
): DecodedNetworkTunnelFrame {
  if (streamId === 0) {
    throw new NetworkTunnelCodecError("invalid_stream_id", "HalfClose requires streamId >= 1");
  }
  if (payloadLength !== 0) {
    throw new NetworkTunnelCodecError("invalid_payload", "HalfClose payload must be empty");
  }
  return { type: "half_close", streamId, flags };
}

export function decodeNetworkTunnelFrame(bytes: Uint8Array): DecodedNetworkTunnelFrame {
  if (bytes.byteLength < NETWORK_TUNNEL_HEADER_BYTES) {
    throw new NetworkTunnelCodecError(
      "truncated_header",
      `Expected at least ${NETWORK_TUNNEL_HEADER_BYTES} bytes, got ${bytes.byteLength}`,
    );
  }

  const version = bytes[0]!;
  if (version !== NETWORK_TUNNEL_PROTOCOL_VERSION) {
    throw new NetworkTunnelCodecError(
      "unsupported_version",
      `Unsupported network tunnel protocol version: ${version}`,
    );
  }

  const frameType = bytes[1]!;
  const flags = readUint16BE(bytes, 2);
  const streamId = readUint32BE(bytes, 4);
  const payloadLength = readUint32BE(bytes, 8);

  if ((bytes[12]! | bytes[13]! | bytes[14]! | bytes[15]!) !== 0) {
    throw new NetworkTunnelCodecError("invalid_reserved", "Reserved header bits must be 0");
  }

  const actualPayloadLength = bytes.byteLength - NETWORK_TUNNEL_HEADER_BYTES;
  if (payloadLength !== actualPayloadLength) {
    throw new NetworkTunnelCodecError(
      "length_mismatch",
      `Header payloadLength ${payloadLength} does not match buffer payload length ${actualPayloadLength}`,
    );
  }

  switch (frameType) {
    case NetworkTunnelFrameType.Open:
      return decodeOpenFrame(bytes, flags, streamId, payloadLength);
    case NetworkTunnelFrameType.Opened:
      return decodeOpenedFrame(bytes, flags, streamId, payloadLength);
    case NetworkTunnelFrameType.Data:
      return decodeDataFrame(bytes, flags, streamId, payloadLength);
    case NetworkTunnelFrameType.WindowUpdate:
      return decodeWindowUpdateFrame(bytes, flags, streamId, payloadLength);
    case NetworkTunnelFrameType.HalfClose:
      return decodeHalfCloseFrame(flags, streamId, payloadLength);
    case NetworkTunnelFrameType.Close:
      return decodeCloseFrame(bytes, flags, streamId, payloadLength);
    case NetworkTunnelFrameType.Ping:
      return decodePingPongFrame("ping", bytes, flags, streamId, payloadLength);
    case NetworkTunnelFrameType.Pong:
      return decodePingPongFrame("pong", bytes, flags, streamId, payloadLength);
    default:
      throw new NetworkTunnelCodecError(
        "unknown_frame_type",
        `Unknown network tunnel frame type: ${frameType}`,
      );
  }
}
