import { describe, expect, it } from "vitest";
import {
  arrayBufferToBase64,
  arrayBufferToBase64Fallback,
  base64ToArrayBuffer,
  base64ToArrayBufferFallback,
} from "./base64.js";

function makeDeterministicBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) {
    bytes[i] = (i * 131 + 17) & 0xff;
  }
  return bytes;
}

function expectBytesEqual(actual: Uint8Array, expected: Uint8Array): void {
  expect(actual.byteLength).toBe(expected.byteLength);
  for (let i = 0; i < expected.byteLength; i += 1) {
    if (actual[i] !== expected[i]) {
      throw new Error(`Byte mismatch at index ${i}: ${actual[i]} !== ${expected[i]}`);
    }
  }
}

describe("base64 native Buffer vs base64-js fallback equivalence", () => {
  it("matches on empty payloads", () => {
    const empty = new ArrayBuffer(0);
    const nativeEncoded = arrayBufferToBase64(empty);
    const fallbackEncoded = arrayBufferToBase64Fallback(empty);

    expect(nativeEncoded).toBe("");
    expect(nativeEncoded).toBe(fallbackEncoded);

    const nativeDecoded = base64ToArrayBuffer(nativeEncoded);
    const fallbackDecoded = base64ToArrayBufferFallback(fallbackEncoded);

    expect(nativeDecoded).toBeInstanceOf(ArrayBuffer);
    expect(fallbackDecoded).toBeInstanceOf(ArrayBuffer);
    expect(nativeDecoded.byteLength).toBe(0);
    expect(fallbackDecoded.byteLength).toBe(0);
  });

  it.each([1, 2, 3, 4, 5, 7, 13, 31, 32, 33, 63, 64, 65, 4095, 4096, 4097])(
    "matches on unaligned and boundary payload length %i",
    (length) => {
      const bytes = makeDeterministicBytes(length);
      const buffer = bytes.buffer.slice(0);

      const nativeEncoded = arrayBufferToBase64(buffer);
      const fallbackEncoded = arrayBufferToBase64Fallback(buffer);
      expect(nativeEncoded).toBe(fallbackEncoded);

      const nativeDecoded = base64ToArrayBuffer(nativeEncoded);
      const fallbackDecoded = base64ToArrayBufferFallback(fallbackEncoded);

      expect(nativeDecoded).toBeInstanceOf(ArrayBuffer);
      expect(fallbackDecoded).toBeInstanceOf(ArrayBuffer);
      expectBytesEqual(new Uint8Array(nativeDecoded), bytes);
      expectBytesEqual(new Uint8Array(fallbackDecoded), bytes);
    },
  );

  it("matches on full 0x00..0xff binary byte spectrum", () => {
    const allBytes = new Uint8Array(256);
    for (let i = 0; i < 256; i += 1) {
      allBytes[i] = i;
    }

    const nativeEncoded = arrayBufferToBase64(allBytes.buffer);
    const fallbackEncoded = arrayBufferToBase64Fallback(allBytes.buffer);
    expect(nativeEncoded).toBe(fallbackEncoded);

    const nativeDecoded = base64ToArrayBuffer(nativeEncoded);
    const fallbackDecoded = base64ToArrayBufferFallback(fallbackEncoded);
    expectBytesEqual(new Uint8Array(nativeDecoded), allBytes);
    expectBytesEqual(new Uint8Array(fallbackDecoded), allBytes);
  });

  it.each([64 * 1024, 1024 * 1024])("matches on large payload (%i bytes)", (length) => {
    const bytes = makeDeterministicBytes(length);
    const nativeEncoded = arrayBufferToBase64(bytes.buffer as ArrayBuffer);
    const fallbackEncoded = arrayBufferToBase64Fallback(bytes.buffer as ArrayBuffer);
    expect(nativeEncoded).toBe(fallbackEncoded);

    const nativeDecoded = base64ToArrayBuffer(nativeEncoded);
    const fallbackDecoded = base64ToArrayBufferFallback(fallbackEncoded);
    expectBytesEqual(new Uint8Array(nativeDecoded), bytes);
    expectBytesEqual(new Uint8Array(fallbackDecoded), bytes);
  });

  it.each([
    ["base64url padded", "-_8="],
    ["base64url unpadded", "-_8"],
    ["base64url full block", "ab-_"],
    ["unpadded 1-byte", "YQ"],
    ["unpadded 2-byte", "YWI"],
    ["leading and trailing whitespace", "  \t\nSGVsbG8= \n "],
    ["whitespace only", "   "],
  ])("matches on %s input", (_label, input) => {
    const nativeDecoded = base64ToArrayBuffer(input);
    const fallbackDecoded = base64ToArrayBufferFallback(input);

    expect(nativeDecoded).toBeInstanceOf(ArrayBuffer);
    expect(fallbackDecoded).toBeInstanceOf(ArrayBuffer);
    expect(new Uint8Array(nativeDecoded)).toEqual(new Uint8Array(fallbackDecoded));
  });
});
