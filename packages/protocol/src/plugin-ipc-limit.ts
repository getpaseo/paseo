import { JSONL_PROVIDER_LINE_BYTES } from "./provider-line-reader.js";

/** Maximum estimated byte size for a single plugin-to-daemon IPC message before V8 serialization. */
export const MAX_PLUGIN_IPC_MESSAGE_BYTES = JSONL_PROVIDER_LINE_BYTES;

export interface IpcByteLimitOptions {
  /** Count repeated references to the same non-ancestor object (for JSON flattening paths). */
  countSharedObjects?: boolean;
}

export class PluginIpcLimitError extends Error {
  readonly code = "PLUGIN_IPC_MESSAGE_TOO_LARGE";

  constructor(readonly limitBytes: number = MAX_PLUGIN_IPC_MESSAGE_BYTES) {
    super(
      `Plugin IPC message exceeds ${limitBytes} bytes. Start a new thread or reduce the provider response size.`,
    );
    this.name = "PluginIpcLimitError";
  }
}

type WalkFrame =
  | { kind: "array"; object: object; items: unknown[]; index: number }
  | {
      kind: "object";
      object: object;
      record: Record<string, unknown>;
      keys: string[];
      index: number;
    }
  | { kind: "map"; object: object; iterator: MapIterator<[unknown, unknown]> }
  | { kind: "set"; object: object; iterator: SetIterator<unknown> };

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

function advanceContainerFrame(
  frame: WalkFrame,
  active: Set<object>,
  remainingBytes: number,
  pushValue: (next: unknown) => boolean,
): { done: boolean; addedBytes: number } | null {
  if (frame.kind === "array") {
    if (frame.index >= frame.items.length) {
      active.delete(frame.object);
      return { done: true, addedBytes: 0 };
    }
    const item = frame.items[frame.index];
    frame.index += 1;
    if (pushValue(item)) return null;
    return { done: false, addedBytes: 1 };
  }
  if (frame.kind === "object") {
    if (frame.index >= frame.keys.length) {
      active.delete(frame.object);
      return { done: true, addedBytes: 0 };
    }
    const key = frame.keys[frame.index]!;
    frame.index += 1;
    if (key.length > remainingBytes) return null;
    const keyBytes = Buffer.byteLength(key, "utf8") + 2;
    if (keyBytes > remainingBytes) return null;
    if (pushValue(frame.record[key])) return null;
    return { done: false, addedBytes: keyBytes };
  }
  if (frame.kind === "map") {
    const next = frame.iterator.next();
    if (next.done) {
      active.delete(frame.object);
      return { done: true, addedBytes: 0 };
    }
    if (pushValue(next.value[1]) || pushValue(next.value[0])) return null;
    return { done: false, addedBytes: 1 };
  }
  const next = frame.iterator.next();
  if (next.done) {
    active.delete(frame.object);
    return { done: true, addedBytes: 0 };
  }
  if (pushValue(next.value)) return null;
  return { done: false, addedBytes: 1 };
}

function openContainerFrame(
  current: object,
  remainingBytes: number,
): { frame: WalkFrame | null; addedBytes: number } | null {
  if (Array.isArray(current)) {
    if (current.length > remainingBytes) return null;
    return {
      frame: { kind: "array", object: current, items: current, index: 0 },
      addedBytes: 4,
    };
  }
  if (current instanceof Date || current instanceof RegExp) {
    return { frame: null, addedBytes: 32 };
  }
  if (current instanceof Map) {
    if (current.size > remainingBytes) return null;
    return {
      frame: { kind: "map", object: current, iterator: current.entries() },
      addedBytes: 4,
    };
  }
  if (current instanceof Set) {
    if (current.size > remainingBytes) return null;
    return {
      frame: { kind: "set", object: current, iterator: current.values() },
      addedBytes: 4,
    };
  }
  const keys = Object.keys(current);
  if (keys.length > remainingBytes) return null;
  return {
    frame: {
      kind: "object",
      object: current,
      record: current as Record<string, unknown>,
      keys,
      index: 0,
    },
    addedBytes: 4,
  };
}

/**
 * Estimates whether serializing `value` over Node IPC would exceed `limitBytes`,
 * returning `true` early without copying containers or stringifying the full payload.
 */
export function exceedsIpcByteLimit(
  value: unknown,
  limitBytes: number = MAX_PLUGIN_IPC_MESSAGE_BYTES,
  options: IpcByteLimitOptions = {},
): boolean {
  let bytes = 0;
  const countShared = options.countSharedObjects === true;
  const seen = countShared ? null : new Set<object>();
  const active = new Set<object>();
  const frames: WalkFrame[] = [];

  const inspectValue = (current: unknown): boolean => {
    const remaining = limitBytes - bytes;
    if (typeof current !== "object" || current === null) {
      const added = estimatePrimitiveBytes(current, remaining);
      if (added === null) return true;
      bytes += added;
      return bytes > limitBytes;
    }
    if (ArrayBuffer.isView(current) || current instanceof ArrayBuffer) {
      const added = estimatePrimitiveBytes(current, remaining);
      if (added === null) return true;
      bytes += added;
      return bytes > limitBytes;
    }
    if (active.has(current)) return false;
    if (seen) {
      if (seen.has(current)) return false;
      seen.add(current);
    }
    const opened = openContainerFrame(current, remaining);
    if (!opened) return true;
    bytes += opened.addedBytes;
    if (bytes > limitBytes) return true;
    if (opened.frame) {
      active.add(current);
      frames.push(opened.frame);
    }
    return false;
  };

  if (inspectValue(value)) return true;

  while (frames.length > 0) {
    const frame = frames[frames.length - 1]!;
    const step = advanceContainerFrame(frame, active, limitBytes - bytes, inspectValue);
    if (!step) return true;
    if (step.done) {
      frames.pop();
      continue;
    }
    bytes += step.addedBytes;
    if (bytes > limitBytes) return true;
  }

  return false;
}

export function assertPluginIpcMessageSize(
  message: unknown,
  limitBytes: number = MAX_PLUGIN_IPC_MESSAGE_BYTES,
  options: IpcByteLimitOptions = {},
): void {
  if (exceedsIpcByteLimit(message, limitBytes, options)) {
    throw new PluginIpcLimitError(limitBytes);
  }
}
