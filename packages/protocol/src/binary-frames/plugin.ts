import { MAX_ROUTED_PAYLOAD_BYTES } from "./host-route.js";

/**
 * Plugin values that are a `Uint8Array` travel as binary frames. Opcodes 0x20-0x2f are
 * reserved for plugin traffic. Every frame is `[opcode][id length u8][id]...` and the payload
 * is the rest of the frame, decoded as a view so no hop copies it.
 */
export const PluginFrameOpcode = {
  /** `[0x20][id length][subscriptionId][payload]`: a subscription event. */
  Event: 0x20,
  /** `[0x21][id length][requestId][payload]`: an RPC output; no JSON response follows. */
  Output: 0x21,
  /** `[0x22][id length][requestId][header length u16][header JSON][payload]`: an RPC input. */
  Input: 0x22,
} as const;

export type PluginFrameOpcode = (typeof PluginFrameOpcode)[keyof typeof PluginFrameOpcode];

/** The largest frame header: an input's opcode, ID and header JSON, each at its maximum length. */
const MAX_PLUGIN_FRAME_HEADER_BYTES = 2 + 0xff + 2 + 0xffff;

/** The largest `Uint8Array` a plugin value carries, so its frame fits in one routed message. */
export const MAX_PLUGIN_PAYLOAD_BYTES = MAX_ROUTED_PAYLOAD_BYTES - MAX_PLUGIN_FRAME_HEADER_BYTES;

export type PluginFrame =
  | { opcode: typeof PluginFrameOpcode.Event; subscriptionId: string; payload: Uint8Array }
  | { opcode: typeof PluginFrameOpcode.Output; requestId: string; payload: Uint8Array }
  | {
      opcode: typeof PluginFrameOpcode.Input;
      requestId: string;
      pluginId: string;
      method: string;
      payload: Uint8Array;
    };

export function isPluginFrameOpcode(value: number | undefined): value is PluginFrameOpcode {
  return (
    value === PluginFrameOpcode.Event ||
    value === PluginFrameOpcode.Output ||
    value === PluginFrameOpcode.Input
  );
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const idScratch = new Uint8Array(0xff);
const hasOwn = Object.prototype.hasOwnProperty;

export function encodePluginEventFrame(subscriptionId: string, payload: Uint8Array): Uint8Array {
  return encodeSimpleFrame(PluginFrameOpcode.Event, subscriptionId, payload);
}

export function encodePluginOutputFrame(requestId: string, payload: Uint8Array): Uint8Array {
  return encodeSimpleFrame(PluginFrameOpcode.Output, requestId, payload);
}

export function encodePluginInputFrame(input: {
  requestId: string;
  pluginId: string;
  method: string;
  payload: Uint8Array;
}): Uint8Array {
  const header = textEncoder.encode(
    JSON.stringify({ pluginId: input.pluginId, method: input.method }),
  );
  if (header.byteLength > 0xffff) throw new RangeError("Plugin input header is too long");
  const idLength = encodeIdIntoScratch(input.requestId);
  const headerLenOffset = 2 + idLength;
  const payloadOffset = headerLenOffset + 2 + header.byteLength;
  const frame = new Uint8Array(payloadOffset + input.payload.byteLength);
  frame[0] = PluginFrameOpcode.Input;
  frame[1] = idLength;
  for (let i = 0; i < idLength; i += 1) {
    frame[2 + i] = idScratch[i]!;
  }
  frame[headerLenOffset] = (header.byteLength >>> 8) & 0xff;
  frame[headerLenOffset + 1] = header.byteLength & 0xff;
  frame.set(header, headerLenOffset + 2);
  if (input.payload.byteLength > 0) {
    frame.set(input.payload, payloadOffset);
  }
  return frame;
}

export function decodePluginFrame(bytes: Uint8Array): PluginFrame | null {
  const opcode = bytes[0];
  if (bytes.byteLength < 2 || !isPluginFrameOpcode(opcode)) return null;
  const idLength = bytes[1]!;
  if (idLength === 0 || idLength > bytes.byteLength - 2) return null;
  const id = textDecoder.decode(bytes.subarray(2, 2 + idLength));
  const body = bytes.subarray(2 + idLength);
  if (opcode === PluginFrameOpcode.Event) return { opcode, subscriptionId: id, payload: body };
  if (opcode === PluginFrameOpcode.Output) return { opcode, requestId: id, payload: body };
  if (body.byteLength < 2) return null;
  const headerLength = (body[0]! << 8) | body[1]!;
  if (headerLength > body.byteLength - 2) return null;
  const header = decodeInputHeader(body.subarray(2, 2 + headerLength));
  if (!header) return null;
  return { opcode, requestId: id, ...header, payload: body.subarray(2 + headerLength) };
}

function encodeIdIntoScratch(id: string): number {
  if (id.length === 0) throw new RangeError("Plugin frame ID is required");
  if (id.length > 0xff) throw new RangeError("Plugin frame ID is too long");
  const { read, written } = textEncoder.encodeInto(id, idScratch);
  if (read < id.length) throw new RangeError("Plugin frame ID is too long");
  return written;
}

function encodeSimpleFrame(
  opcode: typeof PluginFrameOpcode.Event | typeof PluginFrameOpcode.Output,
  id: string,
  payload: Uint8Array,
): Uint8Array {
  const idLength = encodeIdIntoScratch(id);
  const headerLength = 2 + idLength;
  const frame = new Uint8Array(headerLength + payload.byteLength);
  frame[0] = opcode;
  frame[1] = idLength;
  for (let i = 0; i < idLength; i += 1) {
    frame[2 + i] = idScratch[i]!;
  }
  if (payload.byteLength > 0) {
    frame.set(payload, headerLength);
  }
  return frame;
}

function decodeInputHeader(bytes: Uint8Array): { pluginId: string; method: string } | null {
  try {
    const header: unknown = JSON.parse(textDecoder.decode(bytes));
    if (typeof header !== "object" || header === null) return null;
    const pluginId = Reflect.get(header, "pluginId");
    const method = Reflect.get(header, "method");
    if (typeof pluginId !== "string" || typeof method !== "string" || !pluginId || !method)
      return null;
    return { pluginId, method };
  } catch {
    return null;
  }
}

/**
 * The byte rule: a plugin value is either a `Uint8Array`, sent as a binary frame, or a JSON value
 * with no `Uint8Array` inside it. Checks object structure only; never reads the bytes.
 */
export function assertPluginWireValue(value: unknown, label: string): void {
  if (value instanceof Uint8Array) {
    if (value.byteLength > MAX_PLUGIN_PAYLOAD_BYTES)
      throw new RangeError(
        `${label} is ${value.byteLength} bytes; one value carries at most ${MAX_PLUGIN_PAYLOAD_BYTES} bytes`,
      );
    return;
  }
  const nested = findNestedBytes(value);
  if (nested !== null)
    throw new TypeError(
      `${label}${nested} is a Uint8Array. Bytes cross the wire only as the whole value: send the Uint8Array itself, or encode it into the value.`,
    );
}

function findNestedBytes(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  if (value instanceof Uint8Array) return "";
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = findNestedBytes(value[index]);
      if (found !== null) return `[${index}]${found}`;
    }
    return null;
  }
  const record = value as Record<string, unknown>;
  for (const key in record) {
    if (!hasOwn.call(record, key)) continue;
    const found = findNestedBytes(record[key]);
    if (found !== null) return `.${key}${found}`;
  }
  return null;
}
