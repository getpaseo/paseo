import { highlightCodeInSteps } from "./highlighter.js";
import type { HighlightToken } from "./types.js";

// Full source, rather than patch size, bounds parser and token allocation work.
// Each token consumes a source code unit or an empty line: at most the byte cap + 1 records.
export const HIGHLIGHT_MAX_SOURCE_BYTES = 768 * 1024;
const SLICE_MS = 4;

/**
 * Returns null when source exceeds the budget or the request is cancelled.
 * The host supplies a real event-loop yield (setImmediate on the daemon).
 * Existing synchronous highlighting remains available for its existing consumers.
 */
export async function highlightCodeWithBudget(
  code: string,
  filename: string,
  options: {
    yieldToEventLoop: () => Promise<void>;
    /** Milliseconds on a monotonic clock, `performance.now` unless given. */
    now?: () => number;
    signal?: { readonly aborted: boolean };
  },
): Promise<HighlightToken[][] | null> {
  if (options.signal?.aborted || exceedsSourceBudget(code)) return null;
  const now = options.now ?? (() => performance.now());
  const steps = highlightCodeInSteps(code, filename);
  let sliceStarted = now();
  try {
    for (;;) {
      if (options.signal?.aborted) return null;
      const step = steps.next();
      if (step.done) return step.value;
      if (now() - sliceStarted >= SLICE_MS) {
        await options.yieldToEventLoop();
        sliceStarted = now();
      }
    }
  } finally {
    steps.return([]);
  }
}

interface NodeBufferLike {
  byteLength: (input: string, encoding: string) => number;
}

function getNodeBuffer(): NodeBufferLike | undefined {
  const candidate = (globalThis as { Buffer?: Partial<NodeBufferLike> }).Buffer;
  return typeof candidate?.byteLength === "function" ? (candidate as NodeBufferLike) : undefined;
}

const BUFFER_COUNTS_LONE_SURROGATE_AS_3 = getNodeBuffer()?.byteLength("\uD800", "utf8") === 3;

export function exceedsSourceBudget(
  code: string,
  maxBytes: number = HIGHLIGHT_MAX_SOURCE_BYTES,
): boolean {
  // Every UTF-16 code unit encodes to 1..3 UTF-8 bytes (a valid surrogate pair is
  // 2 UTF-16 code units -> 4 UTF-8 bytes = 2 bytes/unit; a lone surrogate encodes
  // to U+FFFD = 3 bytes). Thus: code.length <= utf8Bytes <= code.length * 3.
  if (code.length * 3 <= maxBytes) return false;
  if (code.length > maxBytes) return true;
  const nodeBuffer = getNodeBuffer();
  if (nodeBuffer !== undefined) {
    const byteLength = nodeBuffer.byteLength(code, "utf8");
    if (byteLength > maxBytes) return true;
    if (BUFFER_COUNTS_LONE_SURROGATE_AS_3) return false;
    // Some runtimes (e.g. Bun 1.2.x) count lone surrogates as 2 UTF-8 bytes instead of 3.
    // Every lone surrogate adds at most +1 byte over that count, and there are at most
    // (byteLength - code.length) lone surrogates, so trueBytes <= 2 * byteLength - code.length.
    if (byteLength * 2 - code.length <= maxBytes) return false;
    return utf8ExceedsBudget(code, maxBytes);
  }
  return utf8ExceedsBudget(code, maxBytes);
}

export function utf8ExceedsBudget(code: string, maxBytes: number): boolean {
  let bytes = 0;
  for (let i = 0, len = code.length; i < len; i++) {
    const unit = code.charCodeAt(i);
    if (unit < 0x80) {
      bytes += 1;
    } else if (unit < 0x800) {
      bytes += 2;
    } else if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < len) {
      const next = code.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
    if (bytes > maxBytes) return true;
  }
  return false;
}
