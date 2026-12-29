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
 * Byte-level scanner checking whether a raw `packed-refs` Buffer contains any ref whose name
 * starts with `prefix` (e.g. `refs/replace/`). Reuses the same `#` / `^` skipping and CRLF-safe
 * trimming as `scanPackedRefsBufferForRef` without allocating UTF-8 strings.
 */
export function bufferHasPackedRefWithPrefix(buf: Buffer, prefix: string): boolean {
  const prefixBytes = Buffer.from(prefix, "utf8");
  const len = buf.length;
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

/**
 * Scans a raw `packed-refs` Buffer for `targetRef` without decoding or splitting the whole file.
 * Skips `#` header/comment lines and `^` peeled-tag lines at the byte level, handles CRLF line
 * endings safely while preserving trailing non-ASCII bytes (such as UTF-8 NBSP), and applies
 * last-match-wins semantics.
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
  if (!oid) {
    return { kind: "invalid_format" };
  }
  return { kind: "oid", oid };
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
