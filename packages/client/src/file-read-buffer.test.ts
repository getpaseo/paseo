import { expect, test } from "vitest";
import { appendFileChunk, type FileReadBuffer } from "./file-read-buffer.js";

test("empty chunks consume no storage even when the file is full", () => {
  const buffer: FileReadBuffer = { size: 1, receivedBytes: 0, chunks: [] };
  const byte = Uint8Array.of(42);
  appendFileChunk(buffer, new Uint8Array());
  appendFileChunk(buffer, byte);
  appendFileChunk(buffer, new Uint8Array());
  expect(buffer.chunks).toEqual([byte]);
  expect(buffer.receivedBytes).toBe(1);
});
