import { MAX_WEBSOCKET_MESSAGE_BYTES } from "../websocket-message-limit.js";
/** Routing adds a bounded header; the enclosed terminal/file frame is never re-encoded. */
export const HOST_ROUTE_OPCODE = 0x30;
export const MAX_HOST_ROUTE_ID_BYTES = 256;
export const MAX_HOST_ROUTE_HEADER_BYTES = 3 + MAX_HOST_ROUTE_ID_BYTES;
// A logical host channel crosses the 32 MiB route admission boundary. Text can
// expand sixfold when enclosed in JSON; binary adds the bounded route header.
export const MAX_HOST_CHANNEL_FRAME_BYTES = Math.floor(
  (32 * 1024 * 1024 - MAX_HOST_ROUTE_HEADER_BYTES) / 6,
);
export const MAX_ROUTED_PAYLOAD_BYTES = MAX_WEBSOCKET_MESSAGE_BYTES - MAX_HOST_ROUTE_HEADER_BYTES;
export interface HostRouteFrame {
  routeId: string;
  payload: Uint8Array;
}
const textEncoder = new TextEncoder();
const fatalUtf8Decoder = new TextDecoder("utf-8", { fatal: true });
const routeIdScratch = new Uint8Array(MAX_HOST_ROUTE_ID_BYTES);

export function encodeHostRouteFrame(routeId: string, payload: Uint8Array): Uint8Array {
  if (!routeId.length || routeId.length > MAX_HOST_ROUTE_ID_BYTES) {
    throw new Error("Invalid host route ID");
  }
  const { read, written } = textEncoder.encodeInto(routeId, routeIdScratch);
  if (read < routeId.length || !written) throw new Error("Invalid host route ID");
  if (payload.byteLength > MAX_ROUTED_PAYLOAD_BYTES) throw new Error("Host frame is too large");
  const frame = new Uint8Array(3 + written + payload.byteLength);
  frame[0] = HOST_ROUTE_OPCODE;
  frame[1] = (written >>> 8) & 0xff;
  frame[2] = written & 0xff;
  for (let i = 0; i < written; i += 1) {
    frame[3 + i] = routeIdScratch[i]!;
  }
  frame.set(payload, 3 + written);
  return frame;
}
export function decodeHostRouteFrame(bytes: Uint8Array): HostRouteFrame | null {
  if (bytes[0] !== HOST_ROUTE_OPCODE || bytes.length < 3) return null;
  const length = (bytes[1]! << 8) | bytes[2]!;
  if (!length || length > MAX_HOST_ROUTE_ID_BYTES || bytes.length < 3 + length) return null;
  if (bytes.length - 3 - length > MAX_ROUTED_PAYLOAD_BYTES) return null;
  try {
    const routeId = fatalUtf8Decoder.decode(bytes.subarray(3, 3 + length));
    return { routeId, payload: bytes.subarray(3 + length) };
  } catch {
    return null;
  }
}
