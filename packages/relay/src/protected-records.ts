/**
 * Authenticated application-frame framing over Noise transport messages.
 *
 * One application frame becomes one wire record. Every Noise transport message
 * (chunk) carries, inside its authenticated plaintext, the frame kind, FIRST
 * and FINAL flags, and the total frame length, so a relay cannot merge two
 * records, split one across WebSocket messages, truncate a final chunk, or
 * re-chunk a frame without an authentication failure or a framing violation.
 * Transport AD is always empty, as in Noise §5.
 *
 *   chunk plaintext = kind(1) || flags(1) || totalLength(u32 BE) || data
 *   wire record     = for each chunk: ciphertextLength(u16 BE) || ciphertext
 */
import {
  CipherState,
  NoiseProtocolError,
  NOISE_MAX_MESSAGE_BYTES,
  NOISE_TAG_BYTES,
} from "./noise/index.js";

export type FrameKind = "text" | "binary";

const KIND_TEXT = 0x00;
const KIND_BINARY = 0x01;
const FLAG_FIRST = 0x01;
const FLAG_FINAL = 0x02;
const HEADER_BYTES = 6;
const LENGTH_PREFIX_BYTES = 2;
const EMPTY_AD = new Uint8Array(0);

/** Largest data payload a single chunk carries. */
export const MAX_CHUNK_DATA_BYTES = NOISE_MAX_MESSAGE_BYTES - NOISE_TAG_BYTES - HEADER_BYTES;
/** Largest application frame a record may carry; bounds allocation before decryption. */
export const MAX_FRAME_BYTES = 0xffff_ffff;
const CHUNK_OVERHEAD_BYTES = LENGTH_PREFIX_BYTES + HEADER_BYTES + NOISE_TAG_BYTES;

export function chunkCount(frameBytes: number): number {
  return Math.max(1, Math.ceil(frameBytes / MAX_CHUNK_DATA_BYTES));
}

/** Wire bytes a frame of `frameBytes` occupies once protected. */
export function protectedRecordByteLength(frameBytes: number): number {
  return frameBytes + chunkCount(frameBytes) * CHUNK_OVERHEAD_BYTES;
}

export function encodeProtectedRecord(
  kind: FrameKind,
  frame: Uint8Array,
  sender: CipherState,
): Uint8Array {
  const totalLength = frame.byteLength;
  if (totalLength > MAX_FRAME_BYTES) throw new NoiseProtocolError("frame too large");
  const chunks = chunkCount(totalLength);
  const out = new Uint8Array(protectedRecordByteLength(totalLength));
  const kindByte = kind === "text" ? KIND_TEXT : KIND_BINARY;
  const hasKey = sender.hasKey();
  let offset = 0;
  for (let index = 0; index < chunks; index += 1) {
    const start = index * MAX_CHUNK_DATA_BYTES;
    const end = Math.min(totalLength, start + MAX_CHUNK_DATA_BYTES);
    const dataLength = end - start;
    const plaintextLength = HEADER_BYTES + dataLength;
    const ctStart = offset + LENGTH_PREFIX_BYTES;

    out[ctStart] = kindByte;
    out[ctStart + 1] = (index === 0 ? FLAG_FIRST : 0) | (index === chunks - 1 ? FLAG_FINAL : 0);
    writeU32(out, ctStart + 2, totalLength);
    if (dataLength > 0) {
      out.set(
        start === 0 && end === totalLength ? frame : frame.subarray(start, end),
        ctStart + HEADER_BYTES,
      );
    }

    const plaintext = out.subarray(ctStart, ctStart + plaintextLength);
    if (hasKey) {
      const ciphertextLength = plaintextLength + NOISE_TAG_BYTES;
      const ciphertextOut = out.subarray(ctStart, ctStart + ciphertextLength);
      sender.encryptWithAd(EMPTY_AD, plaintext, ciphertextOut);
      writeU16(out, offset, ciphertextLength);
      offset += LENGTH_PREFIX_BYTES + ciphertextLength;
    } else {
      writeU16(out, offset, plaintextLength);
      offset += LENGTH_PREFIX_BYTES + plaintextLength;
    }
  }
  return out;
}

export interface DecodedFrame {
  kind: FrameKind;
  data: Uint8Array;
}

/**
 * Decodes one wire record. Chunks are authenticated in order and the receive
 * counter advances per authenticated chunk; any framing violation throws and
 * nothing partial is returned. The caller must close the channel on error.
 */
export function decodeProtectedRecord(record: Uint8Array, receiver: CipherState): DecodedFrame {
  const recordByteLength = record.byteLength;
  if (recordByteLength === 0) throw new NoiseProtocolError("empty record");

  const first = decryptChunk(record, 0, receiver);
  const firstPlaintext = first.plaintext;
  const firstFlags = firstPlaintext[1];
  if ((firstFlags & ~(FLAG_FIRST | FLAG_FINAL)) !== 0) {
    throw new NoiseProtocolError("reserved flag set");
  }
  const kind = decodeKind(firstPlaintext[0]);
  if ((firstFlags & FLAG_FIRST) === 0) {
    throw new NoiseProtocolError("record does not start with FIRST");
  }
  const totalLength = readU32(firstPlaintext, 2);
  // The claimed frame length fixes the record's exact wire length. Check it
  // before allocating so a tiny authenticated header cannot demand gigabytes.
  if (protectedRecordByteLength(totalLength) !== recordByteLength) {
    throw new NoiseProtocolError("record length mismatch");
  }
  const expectedChunks = chunkCount(totalLength);
  const firstIsFinal = (firstFlags & FLAG_FINAL) !== 0;
  const firstDataLength = firstPlaintext.byteLength - HEADER_BYTES;

  if (expectedChunks === 1) {
    if (!firstIsFinal) throw new NoiseProtocolError("FINAL flag mismatch");
    if (firstDataLength !== totalLength) throw new NoiseProtocolError("chunk size mismatch");
    if (first.next < recordByteLength) {
      throw new NoiseProtocolError("unexpected chunk after final");
    }
    return { kind, data: firstPlaintext.subarray(HEADER_BYTES) };
  }

  if (firstIsFinal) throw new NoiseProtocolError("FINAL flag mismatch");
  if (firstDataLength !== MAX_CHUNK_DATA_BYTES) {
    throw new NoiseProtocolError("chunk size mismatch");
  }

  return {
    kind,
    data: decodeRemainingChunks(
      record,
      first.next,
      firstPlaintext,
      kind,
      totalLength,
      expectedChunks,
      receiver,
    ),
  };
}

function decodeRemainingChunks(
  record: Uint8Array,
  initialOffset: number,
  firstPlaintext: Uint8Array,
  kind: FrameKind,
  totalLength: number,
  expectedChunks: number,
  receiver: CipherState,
): Uint8Array {
  const recordByteLength = record.byteLength;
  const frame = new Uint8Array(totalLength);
  frame.set(firstPlaintext.subarray(HEADER_BYTES), 0);
  let written = MAX_CHUNK_DATA_BYTES;
  let index = 1;
  let offset = initialOffset;
  const scratchSize = HEADER_BYTES + Math.min(MAX_CHUNK_DATA_BYTES, totalLength - written);
  const scratch = new Uint8Array(scratchSize);

  while (offset < recordByteLength) {
    if (index >= expectedChunks) {
      throw new NoiseProtocolError("unexpected chunk after final");
    }
    const { plaintext, next } = decryptChunk(record, offset, receiver, scratch);
    offset = next;
    const flags = plaintext[1];
    if ((flags & ~(FLAG_FIRST | FLAG_FINAL)) !== 0) {
      throw new NoiseProtocolError("reserved flag set");
    }
    const chunkKind = decodeKind(plaintext[0]);
    if ((flags & FLAG_FIRST) !== 0) {
      throw new NoiseProtocolError("FIRST repeated inside record");
    }
    if (chunkKind !== kind) {
      throw new NoiseProtocolError("frame kind changed inside record");
    }
    if (readU32(plaintext, 2) !== totalLength) {
      throw new NoiseProtocolError("frame length changed inside record");
    }
    const isLastExpected = index === expectedChunks - 1;
    const isFinal = (flags & FLAG_FINAL) !== 0;
    if (isFinal !== isLastExpected) throw new NoiseProtocolError("FINAL flag mismatch");
    const expectedData = isLastExpected
      ? totalLength - index * MAX_CHUNK_DATA_BYTES
      : MAX_CHUNK_DATA_BYTES;
    const dataLength = plaintext.byteLength - HEADER_BYTES;
    if (dataLength !== expectedData) throw new NoiseProtocolError("chunk size mismatch");
    frame.set(plaintext.subarray(HEADER_BYTES), written);
    written += dataLength;
    index += 1;
  }

  if (index !== expectedChunks || written !== totalLength) {
    throw new NoiseProtocolError("record incomplete");
  }
  return frame;
}

function decryptChunk(
  record: Uint8Array,
  offset: number,
  receiver: CipherState,
  scratch?: Uint8Array,
): { plaintext: Uint8Array; next: number } {
  if (record.byteLength - offset < LENGTH_PREFIX_BYTES) {
    throw new NoiseProtocolError("record truncated");
  }
  const ciphertextLength = readU16(record, offset);
  const start = offset + LENGTH_PREFIX_BYTES;
  if (
    ciphertextLength < NOISE_TAG_BYTES + HEADER_BYTES ||
    ciphertextLength > NOISE_MAX_MESSAGE_BYTES
  ) {
    throw new NoiseProtocolError("invalid chunk length");
  }
  if (record.byteLength - start < ciphertextLength) {
    throw new NoiseProtocolError("record truncated");
  }
  const ciphertext = record.subarray(start, start + ciphertextLength);
  let output: Uint8Array | undefined;
  if (scratch !== undefined && receiver.hasKey()) {
    const plaintextLength = ciphertextLength - NOISE_TAG_BYTES;
    if (plaintextLength <= scratch.byteLength) {
      output = scratch.subarray(0, plaintextLength);
    }
  }
  const plaintext = receiver.decryptWithAd(EMPTY_AD, ciphertext, output);
  return { plaintext, next: start + ciphertextLength };
}

function decodeKind(byte: number): FrameKind {
  if (byte === KIND_TEXT) return "text";
  if (byte === KIND_BINARY) return "binary";
  throw new NoiseProtocolError("invalid frame kind");
}

function writeU16(target: Uint8Array, offset: number, value: number): void {
  target[offset] = (value >>> 8) & 0xff;
  target[offset + 1] = value & 0xff;
}

function readU16(source: Uint8Array, offset: number): number {
  return (source[offset] << 8) | source[offset + 1];
}

function writeU32(target: Uint8Array, offset: number, value: number): void {
  target[offset] = (value >>> 24) & 0xff;
  target[offset + 1] = (value >>> 16) & 0xff;
  target[offset + 2] = (value >>> 8) & 0xff;
  target[offset + 3] = value & 0xff;
}

function readU32(source: Uint8Array, offset: number): number {
  return (
    ((source[offset] << 24) >>> 0) +
    (source[offset + 1] << 16) +
    (source[offset + 2] << 8) +
    source[offset + 3]
  );
}
