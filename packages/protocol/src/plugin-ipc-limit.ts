import { JSONL_PROVIDER_LINE_BYTES } from "./provider-line-reader.js";

/** Maximum estimated byte size for a single plugin-to-daemon IPC message before V8 serialization. */
export const MAX_PLUGIN_IPC_MESSAGE_BYTES = JSONL_PROVIDER_LINE_BYTES;

export class PluginIpcLimitError extends Error {
  readonly code = "PLUGIN_IPC_MESSAGE_TOO_LARGE";

  constructor(readonly limitBytes: number = MAX_PLUGIN_IPC_MESSAGE_BYTES) {
    super(
      `Plugin IPC message exceeds ${limitBytes} bytes. Start a new thread or reduce the provider response size.`,
    );
    this.name = "PluginIpcLimitError";
  }
}

function pushObjectBytes(current: object, stack: unknown[], remainingBytes: number): number | null {
  if (Array.isArray(current)) {
    for (let index = current.length - 1; index >= 0; index -= 1) {
      stack.push(current[index]);
    }
    return 4;
  }
  if (current instanceof Date || current instanceof RegExp) return 32;
  if (current instanceof Map) {
    for (const [key, entry] of current) stack.push(entry, key);
    return 4;
  }
  if (current instanceof Set) {
    for (const entry of current) stack.push(entry);
    return 4;
  }
  let bytes = 4;
  for (const [key, entry] of Object.entries(current)) {
    if (key.length > remainingBytes - bytes) return null;
    bytes += Buffer.byteLength(key, "utf8") + 2;
    if (bytes > remainingBytes) return null;
    stack.push(entry);
  }
  return bytes;
}

function estimatePrimitiveBytes(current: unknown, remainingBytes: number): number | null {
  if (current === null || current === undefined) return 1;
  if (typeof current === "string") {
    if (current.length > remainingBytes) return null;
    const byteLength = Buffer.byteLength(current, "utf8");
    return byteLength > remainingBytes ? null : byteLength;
  }
  if (ArrayBuffer.isView(current) || current instanceof ArrayBuffer) {
    return current.byteLength > remainingBytes ? null : current.byteLength;
  }
  return 8;
}

/**
 * Estimates whether serializing `value` over Node IPC would exceed `limitBytes`,
 * returning `true` early without flattening or stringifying the full payload.
 */
export function exceedsIpcByteLimit(
  value: unknown,
  limitBytes: number = MAX_PLUGIN_IPC_MESSAGE_BYTES,
): boolean {
  let bytes = 0;
  const seen = new Set<object>();
  const stack: unknown[] = [value];

  while (stack.length > 0) {
    const current = stack.pop();
    const remaining = limitBytes - bytes;
    if (typeof current === "object" && current !== null) {
      if (ArrayBuffer.isView(current) || current instanceof ArrayBuffer) {
        const added = estimatePrimitiveBytes(current, remaining);
        if (added === null) return true;
        bytes += added;
        continue;
      }
      if (seen.has(current)) continue;
      seen.add(current);
      const added = pushObjectBytes(current, stack, remaining);
      if (added === null) return true;
      bytes += added;
    } else {
      const added = estimatePrimitiveBytes(current, remaining);
      if (added === null) return true;
      bytes += added;
    }
    if (bytes > limitBytes) return true;
  }

  return false;
}

export function assertPluginIpcMessageSize(
  message: unknown,
  limitBytes: number = MAX_PLUGIN_IPC_MESSAGE_BYTES,
): void {
  if (exceedsIpcByteLimit(message, limitBytes)) {
    throw new PluginIpcLimitError(limitBytes);
  }
}
