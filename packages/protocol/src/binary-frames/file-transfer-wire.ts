import { asUint8Array } from "./terminal-wire.js";

export const FileTransferOpcode = {
  FileBegin: 0x10,
  FileChunk: 0x11,
  FileEnd: 0x12,
} as const;

export type FileTransferOpcode = (typeof FileTransferOpcode)[keyof typeof FileTransferOpcode];

export interface FileBeginMetadata {
  mime: string;
  size: number;
  encoding: "utf-8" | "binary";
  modifiedAt: string;
  revision?: string;
  fileName?: string;
}

export interface FileBegin {
  opcode: typeof FileTransferOpcode.FileBegin;
  requestId: string;
  metadata: FileBeginMetadata;
  payload: Uint8Array;
}

export interface FileChunk {
  opcode: typeof FileTransferOpcode.FileChunk;
  requestId: string;
  payload: Uint8Array;
}

export interface FileEnd {
  opcode: typeof FileTransferOpcode.FileEnd;
  requestId: string;
  payload: Uint8Array;
}

export type FileTransferFrame = FileBegin | FileChunk | FileEnd;

type FileTransferFrameInput =
  | {
      opcode: typeof FileTransferOpcode.FileBegin;
      requestId: string;
      metadata: FileBeginMetadata;
    }
  | {
      opcode: typeof FileTransferOpcode.FileChunk;
      requestId: string;
      payload?: Uint8Array | ArrayBuffer | string;
    }
  | {
      opcode: typeof FileTransferOpcode.FileEnd;
      requestId: string;
    };

function parseFileBeginMetadata(input: unknown): FileBeginMetadata | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return null;
  }
  const record = input as Record<string, unknown>;
  if (typeof record.mime !== "string" || record.mime.length === 0) return null;
  if (typeof record.size !== "number" || !Number.isInteger(record.size) || record.size < 0) {
    return null;
  }
  if (record.encoding !== "utf-8" && record.encoding !== "binary") return null;
  if (typeof record.modifiedAt !== "string") return null;
  if (record.revision !== undefined && typeof record.revision !== "string") return null;
  if (record.fileName !== undefined && typeof record.fileName !== "string") return null;

  return {
    mime: record.mime,
    size: record.size,
    encoding: record.encoding,
    modifiedAt: record.modifiedAt,
    ...(record.revision !== undefined ? { revision: record.revision } : {}),
    ...(record.fileName !== undefined ? { fileName: record.fileName } : {}),
  };
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const EMPTY_BYTES = new Uint8Array(0);
const requestIdScratch = new Uint8Array(0xff);

export function encodeFileTransferFrame(input: FileTransferFrameInput): Uint8Array {
  const requestIdLength = encodeRequestIdIntoScratch(input.requestId);

  if (input.opcode === FileTransferOpcode.FileBegin) {
    const metadata = encodeJsonPayload(input.metadata);
    if (metadata.byteLength > 0xffff) {
      throw new RangeError("FileBegin metadata is too long");
    }
    const metadataOffset = 2 + requestIdLength;
    const bytes = new Uint8Array(metadataOffset + 2 + metadata.byteLength);
    bytes[0] = input.opcode;
    bytes[1] = requestIdLength;
    for (let i = 0; i < requestIdLength; i += 1) {
      bytes[2 + i] = requestIdScratch[i]!;
    }
    bytes[metadataOffset] = (metadata.byteLength >>> 8) & 0xff;
    bytes[metadataOffset + 1] = metadata.byteLength & 0xff;
    bytes.set(metadata, metadataOffset + 2);
    return bytes;
  }

  const payload =
    input.opcode === FileTransferOpcode.FileChunk && input.payload !== undefined
      ? (asUint8Array(input.payload) ?? EMPTY_BYTES)
      : EMPTY_BYTES;
  const bytes = new Uint8Array(2 + requestIdLength + payload.byteLength);
  bytes[0] = input.opcode;
  bytes[1] = requestIdLength;
  for (let i = 0; i < requestIdLength; i += 1) {
    bytes[2 + i] = requestIdScratch[i]!;
  }
  if (payload.byteLength > 0) {
    bytes.set(payload, 2 + requestIdLength);
  }
  return bytes;
}

export function decodeFileTransferFrame(bytes: Uint8Array): FileTransferFrame | null {
  if (bytes.byteLength < 2) {
    return null;
  }
  const opcode = bytes[0]!;
  if (!isFileTransferOpcode(opcode)) {
    return null;
  }
  const requestIdLength = bytes[1]!;
  if (requestIdLength === 0 || requestIdLength > bytes.byteLength - 2) {
    return null;
  }

  const requestId = decodeRequestId(bytes.subarray(2, 2 + requestIdLength));
  const body = bytes.subarray(2 + requestIdLength);

  if (opcode === FileTransferOpcode.FileBegin) {
    if (body.byteLength < 2) {
      return null;
    }
    const metadataLength = (body[0]! << 8) | body[1]!;
    if (metadataLength !== body.byteLength - 2) {
      return null;
    }
    const metadataBytes = body.subarray(2);
    const metadata = parseFileBeginMetadata(decodeJsonPayload(metadataBytes));
    return metadata ? { opcode, requestId, metadata, payload: EMPTY_BYTES } : null;
  }

  if (opcode === FileTransferOpcode.FileChunk) {
    return { opcode, requestId, payload: body };
  }

  if (body.byteLength !== 0) {
    return null;
  }
  return { opcode, requestId, payload: EMPTY_BYTES };
}

function isFileTransferOpcode(value: number): value is FileTransferOpcode {
  return value >= FileTransferOpcode.FileBegin && value <= FileTransferOpcode.FileEnd;
}

function encodeJsonPayload(value: unknown): Uint8Array {
  return textEncoder.encode(JSON.stringify(value));
}

function encodeRequestIdIntoScratch(requestId: string): number {
  if (requestId.length === 0) {
    throw new RangeError("File transfer requestId is required");
  }
  if (requestId.length > 0xff) {
    throw new RangeError("File transfer requestId is too long");
  }
  const { read, written } = textEncoder.encodeInto(requestId, requestIdScratch);
  if (read < requestId.length) {
    throw new RangeError("File transfer requestId is too long");
  }
  return written;
}

function decodeRequestId(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

function decodeJsonPayload(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(textDecoder.decode(bytes));
  } catch {
    return null;
  }
}
