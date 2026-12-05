import { StringDecoder } from "node:string_decoder";

/**
 * UTF-8 across byte boundaries. A CJK character is 3 bytes and an emoji 4, so a chunk read from a
 * pipe or a cut at a byte budget can land inside one. Decoding that half on its own yields
 * U+FFFD; these helpers hold the partial bytes back or cut at a character boundary instead.
 */

function isContinuationByte(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

/** The longest prefix of at most `maxBytes` bytes that ends on a character boundary. */
export interface Utf8ByteBudget {
  bytes: Uint8Array;
  maxBytes: number;
}

export interface Utf8TextBudget {
  text: string;
  maxBytes: number;
}

export function utf8SafePrefix({ bytes, maxBytes }: Utf8ByteBudget): Buffer {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (maxBytes >= buffer.length) return buffer;
  let end = Math.max(maxBytes, 0);
  // The cut is inside a character when the first byte dropped continues one.
  while (end > 0 && isContinuationByte(buffer[end])) end -= 1;
  return buffer.subarray(0, end);
}

/** The longest suffix of at most `maxBytes` bytes that starts on a character boundary. */
export function utf8SafeSuffix({ bytes, maxBytes }: Utf8ByteBudget): Buffer {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (maxBytes >= buffer.length) return buffer;
  let start = buffer.length - Math.max(maxBytes, 0);
  while (start < buffer.length && isContinuationByte(buffer[start])) start += 1;
  return buffer.subarray(start);
}

export function sliceUtf8Prefix({ text, maxBytes }: Utf8TextBudget): string {
  return utf8SafePrefix({ bytes: Buffer.from(text, "utf8"), maxBytes }).toString("utf8");
}

export function sliceUtf8Suffix({ text, maxBytes }: Utf8TextBudget): string {
  return utf8SafeSuffix({ bytes: Buffer.from(text, "utf8"), maxBytes }).toString("utf8");
}

export interface Utf8TextSubscription {
  stream: NodeJS.ReadableStream;
  onText: (text: string) => void;
}

/**
 * Text from a byte stream, with characters split across chunks put back together. Bytes still
 * held when the stream ends are flushed, as U+FFFD if they never completed.
 *
 * This is not `stream.setEncoding("utf8")`: that switches every other `data` listener on the
 * stream to strings too, and the SDKs and line readers that share these pipes expect Buffers.
 */
export function onUtf8Text({ stream, onText }: Utf8TextSubscription): void {
  const decoder = new StringDecoder("utf8");
  function emit(text: string): void {
    if (text) onText(text);
  }
  stream.on("data", (chunk: Buffer | string) => emit(decoder.write(chunk as Buffer)));
  stream.once("end", () => emit(decoder.end()));
}
