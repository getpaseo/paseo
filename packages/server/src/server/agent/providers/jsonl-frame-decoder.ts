import {
  JSONL_PROVIDER_LINE_BYTES,
  ProviderLineReader,
  ProviderStreamLimitError,
} from "@getpaseo/protocol/provider-line-reader";

export { JSONL_PROVIDER_LINE_BYTES, ProviderLineReader, ProviderStreamLimitError };

const V2_FRAME_BYTES = 1024 * 1024;
const V2_REASSEMBLED_BYTES = 64 * 1024 * 1024;
const V2_CHUNK_BYTES = 256 * 1024;
const V2_BASE64_CHARS = Math.ceil(V2_CHUNK_BYTES / 3) * 4;
const V2_MAX_CHUNKS = Math.ceil(V2_REASSEMBLED_BYTES / V2_CHUNK_BYTES);

const BASE64_DECODE_TABLE = new Int8Array(128).fill(-1);
{
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  for (let i = 0; i < alphabet.length; i++) {
    BASE64_DECODE_TABLE[alphabet.charCodeAt(i)] = i;
  }
}

const fatalUtf8Decoder = new TextDecoder("utf-8", { fatal: true });

export type JsonlFrameProblem =
  | "line-too-large"
  | "invalid-json"
  | "invalid-chunk"
  | "invalid-base64"
  | "out-of-order-chunk"
  | "chunk-length-mismatch"
  | "invalid-chunk-payload";

interface ChunkHeader {
  id: string;
  index: number;
  count: number;
  byteLength: number;
  data: string;
}

interface ChunkAssembly {
  id: string;
  count: number;
  byteLength: number;
  parts: Buffer[];
  bytes: number;
}

export function supportsJsonlRpcProtocolV2(message: Record<string, unknown>): boolean {
  return (
    message.type === "ready" &&
    Array.isArray(message.supportedProtocolVersions) &&
    message.supportedProtocolVersions.includes(2) &&
    message.maxFrameBytes === V2_FRAME_BYTES &&
    message.maxReassembledFrameBytes === V2_REASSEMBLED_BYTES
  );
}

function objectFrame(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function chunkHeader(frame: Record<string, unknown>): ChunkHeader | null {
  const { chunkId, index, count, byteLength, data } = frame;
  if (
    typeof chunkId !== "string" ||
    chunkId.length === 0 ||
    chunkId.length > 128 ||
    typeof index !== "number" ||
    !Number.isSafeInteger(index) ||
    index < 0 ||
    typeof count !== "number" ||
    !Number.isSafeInteger(count) ||
    count < 2 ||
    count > V2_MAX_CHUNKS ||
    index >= count ||
    typeof byteLength !== "number" ||
    !Number.isSafeInteger(byteLength) ||
    byteLength < V2_FRAME_BYTES ||
    byteLength > V2_REASSEMBLED_BYTES ||
    typeof data !== "string" ||
    data.length === 0
  ) {
    return null;
  }
  return { id: chunkId, index, count, byteLength, data };
}

export function decodeCanonicalBase64(data: string, maxDecodedBytes?: number): Buffer | null {
  const len = data.length;
  if (len === 0) return Buffer.alloc(0);
  if ((len & 3) !== 0) return null;

  let pad = 0;
  if (data.charCodeAt(len - 1) === 61 /* '=' */) {
    pad = data.charCodeAt(len - 2) === 61 /* '=' */ ? 2 : 1;
  }

  const expectedBytes = (len >>> 2) * 3 - pad;
  if (maxDecodedBytes !== undefined && expectedBytes > maxDecodedBytes) return null;

  if (pad === 1) {
    const code = data.charCodeAt(len - 2);
    if (code > 127) return null;
    const value = BASE64_DECODE_TABLE[code]!;
    if (value < 0 || (value & 0x03) !== 0) return null;
  } else if (pad === 2) {
    const code = data.charCodeAt(len - 3);
    if (code > 127) return null;
    const value = BASE64_DECODE_TABLE[code]!;
    if (value < 0 || (value & 0x0f) !== 0) return null;
  }

  // Every non-ASCII code unit (including lone/paired surrogates) encodes to >1 UTF-8 byte per
  // UTF-16 code unit, so utf8 byteLength === len guarantees pure 7-bit ASCII.
  if (Buffer.byteLength(data, "utf8") !== len) return null;
  // Buffer.from(..., "base64") also accepts base64url '-' and '_'; reject them explicitly.
  if (data.includes("-") || data.includes("_")) return null;

  // For pure ASCII without '-'/'_', Buffer.from(..., "base64") skips invalid chars and stops at
  // the first '=', so bytes.byteLength === expectedBytes iff all (len - pad) prefix chars are
  // in [A-Za-z0-9+/].
  const bytes = Buffer.from(data, "base64");
  return bytes.byteLength === expectedBytes ? bytes : null;
}

export function isCanonicalBase64(data: string): boolean {
  return decodeCanonicalBase64(data) !== null;
}

function chunkBytes(data: string): Buffer | null {
  if (data.length > V2_BASE64_CHARS) return null;
  return decodeCanonicalBase64(data, V2_CHUNK_BYTES);
}

export class JsonlFrameDecoder {
  private readonly lines: ProviderLineReader;
  private assembly: ChunkAssembly | null = null;

  constructor(
    private readonly receiver: {
      frame(message: Record<string, unknown>): void;
      problem(problem: JsonlFrameProblem, detail?: unknown): void;
    },
  ) {
    this.lines = new ProviderLineReader(
      JSONL_PROVIDER_LINE_BYTES,
      (line) => {
        if (line.trim()) this.consumeLine(line);
      },
      (error) => {
        this.lines.close();
        this.drop("line-too-large", error);
      },
    );
  }

  write(chunk: Buffer | string): void {
    this.lines.write(chunk);
  }

  private consumeLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      this.receiver.problem("invalid-json", { error, line });
      return;
    }
    const frame = objectFrame(parsed);
    if (!frame) return;
    if (frame.type !== "rpc_chunk") {
      this.receiver.frame(frame);
      return;
    }
    this.consumeChunk(frame);
  }

  private consumeChunk(frame: Record<string, unknown>): void {
    const header = chunkHeader(frame);
    if (!header) {
      this.drop("invalid-chunk", frame);
      return;
    }
    const bytes = chunkBytes(header.data);
    if (!bytes) {
      this.drop("invalid-base64");
      return;
    }
    if (!this.assembly) {
      if (header.index !== 0) {
        this.receiver.problem("out-of-order-chunk");
        return;
      }
      this.assembly = {
        id: header.id,
        count: header.count,
        byteLength: header.byteLength,
        parts: [],
        bytes: 0,
      };
    }
    const assembly = this.assembly;
    if (
      assembly.id !== header.id ||
      assembly.count !== header.count ||
      assembly.byteLength !== header.byteLength ||
      assembly.parts.length !== header.index
    ) {
      this.drop("out-of-order-chunk");
      return;
    }
    assembly.parts.push(bytes);
    assembly.bytes += bytes.byteLength;
    if (assembly.bytes > assembly.byteLength) {
      this.drop("chunk-length-mismatch");
      return;
    }
    if (assembly.parts.length < assembly.count) return;
    this.assembly = null;
    if (assembly.bytes !== assembly.byteLength) {
      this.receiver.problem("chunk-length-mismatch");
      return;
    }
    this.finishAssembly(assembly.parts, assembly.byteLength);
  }

  private finishAssembly(parts: Buffer[], byteLength: number): void {
    try {
      const text = fatalUtf8Decoder.decode(Buffer.concat(parts, byteLength));
      const frame = objectFrame(JSON.parse(text));
      if (frame) this.receiver.frame(frame);
      else this.receiver.problem("invalid-chunk-payload");
    } catch (error) {
      this.receiver.problem("invalid-chunk-payload", error);
    }
  }

  private drop(problem: JsonlFrameProblem, detail?: unknown): void {
    this.assembly = null;
    this.receiver.problem(problem, detail);
  }
}
