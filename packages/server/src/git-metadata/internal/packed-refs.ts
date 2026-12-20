import { join } from "node:path";
import { parseObjectId } from "./ref-name.js";
import { MAX_PACKED_REFS_BYTES, readSafeFileBuffer } from "./safe-file-read.js";

export type PackedRefLookupResult =
  | { readonly kind: "oid"; readonly oid: string }
  | { readonly kind: "missing" }
  | {
      readonly kind: "fallback";
      readonly reason: "oversized_packed_refs" | "symlink_ref" | "unreadable" | "invalid_format";
    };

function isAsciiWhitespaceByte(byte: number): boolean {
  return byte === 0x20 || (byte >= 0x09 && byte <= 0x0d);
}

function bufferSliceEquals(buf: Buffer, start: number, end: number, expected: Buffer): boolean {
  const len = expected.length;
  if (end - start !== len) {
    return false;
  }
  for (let index = 0; index < len; index += 1) {
    if (buf[start + index] !== expected[index]) {
      return false;
    }
  }
  return true;
}

function bufferStartsWithAt(buf: Buffer, start: number, end: number, prefix: Buffer): boolean {
  const len = prefix.length;
  if (end - start < len) {
    return false;
  }
  for (let index = 0; index < len; index += 1) {
    if (buf[start + index] !== prefix[index]) {
      return false;
    }
  }
  return true;
}

function parsePackedRefLineRange(
  buf: Buffer,
  lineStart: number,
  lineEnd: number,
): { readonly separator: number; readonly refStart: number; readonly refEnd: number } | null {
  if (lineEnd <= lineStart) {
    return null;
  }
  const firstByte = buf[lineStart];
  // Skip '#' (0x23) comment/header lines and '^' (0x5e) peeled-tag lines.
  if (firstByte === 0x23 || firstByte === 0x5e) {
    return null;
  }
  const separator = buf.indexOf(0x20, lineStart);
  if (separator <= lineStart || separator >= lineEnd) {
    return null;
  }
  let refStart = separator + 1;
  let refEnd = lineEnd;
  while (refStart < refEnd && buf[refStart] <= 0x20) {
    refStart += 1;
  }
  while (refEnd > refStart && buf[refEnd - 1] <= 0x20) {
    refEnd -= 1;
  }
  return { separator, refStart, refEnd };
}

function matchPackedRefLine(
  buf: Buffer,
  lineStart: number,
  lineEnd: number,
  targetBytes: Buffer,
): number {
  const parsed = parsePackedRefLineRange(buf, lineStart, lineEnd);
  if (!parsed) {
    return -1;
  }
  return bufferSliceEquals(buf, parsed.refStart, parsed.refEnd, targetBytes)
    ? parsed.separator
    : -1;
}

/**
 * Verifies that `idx` is the exact `refStart` of a valid non-comment, non-peeled line in `buf`.
 * Returns `{ lineStart, separator }` when valid, or `null` otherwise.
 */
function matchPackedRefStartAt(
  buf: Buffer,
  idx: number,
  len: number,
): { readonly lineStart: number; readonly separator: number } | null {
  if (idx === 0) {
    return null;
  }
  const prevByte = buf[idx - 1];
  if (prevByte > 0x20 || prevByte === 0x0a) {
    return null;
  }
  const prevNewline = buf.lastIndexOf(0x0a, idx - 1);
  let lineStart = prevNewline === -1 ? 0 : prevNewline + 1;
  if (prevNewline === -1) {
    while (lineStart < len && isAsciiWhitespaceByte(buf[lineStart])) {
      lineStart += 1;
    }
  }
  if (lineStart >= idx) {
    return null;
  }
  const firstByte = buf[lineStart];
  // Skip '#' (0x23) comment/header lines and '^' (0x5e) peeled-tag lines.
  if (firstByte === 0x23 || firstByte === 0x5e) {
    return null;
  }
  const separator = buf.indexOf(0x20, lineStart);
  if (separator <= lineStart || separator >= idx) {
    return null;
  }
  for (let cursor = separator + 1; cursor < idx; cursor += 1) {
    if (buf[cursor] > 0x20) {
      return null;
    }
  }
  return { lineStart, separator };
}

/**
 * Byte-level scanner checking whether a raw `packed-refs` Buffer contains any ref whose name
 * starts with `prefix` (e.g. `refs/replace/`). Reuses the same `#` / `^` skipping and CRLF-safe
 * trimming as `scanPackedRefsBufferForRef` without allocating UTF-8 strings.
 */
export function bufferHasPackedRefWithPrefix(buf: Buffer, prefix: string): boolean {
  const prefixBytes = Buffer.from(prefix, "utf8");
  const len = buf.length;
  const prefixLen = prefixBytes.length;

  if (prefixLen === 0 || prefixBytes[0] <= 0x20 || prefixBytes[prefixLen - 1] <= 0x20) {
    let lineStart = 0;
    while (lineStart < len && isAsciiWhitespaceByte(buf[lineStart])) {
      lineStart += 1;
    }
    while (lineStart < len) {
      const nextNewline = buf.indexOf(0x0a, lineStart);
      const lineEnd = nextNewline === -1 ? len : nextNewline;
      const parsed = parsePackedRefLineRange(buf, lineStart, lineEnd);
      if (parsed && bufferStartsWithAt(buf, parsed.refStart, parsed.refEnd, prefixBytes)) {
        return true;
      }
      lineStart = nextNewline === -1 ? len : nextNewline + 1;
    }
    return false;
  }

  let searchFrom = 0;
  while (searchFrom < len) {
    const idx = buf.indexOf(prefixBytes, searchFrom);
    if (idx === -1) {
      return false;
    }
    if (matchPackedRefStartAt(buf, idx, len) !== null) {
      return true;
    }
    searchFrom = idx + 1;
  }

  return false;
}

/**
 * Scans a raw `packed-refs` Buffer for `targetRef` without decoding or splitting the whole file.
 * Skips `#` header/comment lines and `^` peeled-tag lines at the byte level, handles CRLF line
 * endings safely while preserving trailing non-ASCII bytes (such as UTF-8 NBSP), and applies
 * last-match-wins semantics via backward `lastIndexOf`.
 */
export function scanPackedRefsBufferForRef(
  buf: Buffer,
  targetRef: string,
):
  | { readonly kind: "oid"; readonly oid: string }
  | { readonly kind: "missing" }
  | { readonly kind: "invalid_format" } {
  const targetBytes = Buffer.from(targetRef, "utf8");
  const len = buf.length;
  const targetLen = targetBytes.length;

  if (targetLen === 0 || targetBytes[0] <= 0x20 || targetBytes[targetLen - 1] <= 0x20) {
    let lineStart = 0;
    while (lineStart < len && isAsciiWhitespaceByte(buf[lineStart])) {
      lineStart += 1;
    }
    let matchedOidStart = -1;
    let matchedOidEnd = -1;
    while (lineStart < len) {
      const nextNewline = buf.indexOf(0x0a, lineStart);
      const lineEnd = nextNewline === -1 ? len : nextNewline;
      const separator = matchPackedRefLine(buf, lineStart, lineEnd, targetBytes);
      if (separator !== -1) {
        matchedOidStart = lineStart;
        matchedOidEnd = separator;
      }
      lineStart = nextNewline === -1 ? len : nextNewline + 1;
    }
    if (matchedOidStart === -1) {
      return { kind: "missing" };
    }
    const oidText = buf.toString("ascii", matchedOidStart, matchedOidEnd);
    const oid = parseObjectId(oidText);
    return oid ? { kind: "oid", oid } : { kind: "invalid_format" };
  }

  let searchFrom = len - targetLen;
  while (searchFrom >= 0) {
    const idx = buf.lastIndexOf(targetBytes, searchFrom);
    if (idx === -1) {
      return { kind: "missing" };
    }
    searchFrom = idx - 1;

    // Trailing bytes up to '\n' or EOF must all be <= 0x20 (trimmed by parsePackedRefLineRange).
    let after = idx + targetLen;
    let trailingValid = true;
    while (after < len && buf[after] !== 0x0a) {
      if (buf[after] > 0x20) {
        trailingValid = false;
        break;
      }
      after += 1;
    }
    if (!trailingValid) {
      continue;
    }

    const matched = matchPackedRefStartAt(buf, idx, len);
    if (!matched) {
      continue;
    }

    const oidText = buf.toString("ascii", matched.lineStart, matched.separator);
    const oid = parseObjectId(oidText);
    if (!oid) {
      return { kind: "invalid_format" };
    }
    return { kind: "oid", oid };
  }

  return { kind: "missing" };
}

/**
 * Reads `<commonDir>/packed-refs` safely (64 MiB cap, `O_NONBLOCK | O_NOFOLLOW`) and resolves
 * `targetRef` using raw-Buffer byte scanning.
 */
export async function readPackedRefOid(
  commonDir: string,
  targetRef: string,
): Promise<PackedRefLookupResult> {
  const outcome = await readSafeFileBuffer(join(commonDir, "packed-refs"), {
    maxBytes: MAX_PACKED_REFS_BYTES,
    noFollow: true,
  });
  if (outcome.kind === "missing") {
    return { kind: "missing" };
  }
  if (outcome.kind === "too_large") {
    return { kind: "fallback", reason: "oversized_packed_refs" };
  }
  if (outcome.kind === "symlink") {
    return { kind: "fallback", reason: "symlink_ref" };
  }
  if (outcome.kind !== "ok") {
    return { kind: "fallback", reason: "unreadable" };
  }
  const scanned = scanPackedRefsBufferForRef(outcome.buffer, targetRef);
  if (scanned.kind === "invalid_format") {
    return { kind: "fallback", reason: "invalid_format" };
  }
  return scanned;
}
