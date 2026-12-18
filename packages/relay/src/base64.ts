import { fromByteArray, toByteArray } from "base64-js";

interface NativeBufferInstance extends Uint8Array {
  toString(encoding?: "base64"): string;
}

interface NativeBufferConstructor {
  from(arrayBuffer: ArrayBuffer): NativeBufferInstance;
  from(input: string, encoding: "base64"): NativeBufferInstance;
}

const NATIVE_BUFFER: NativeBufferConstructor | undefined = (() => {
  const candidate = (globalThis as { Buffer?: unknown }).Buffer;
  if (
    typeof candidate === "function" &&
    typeof (candidate as { from?: unknown }).from === "function"
  ) {
    return candidate as unknown as NativeBufferConstructor;
  }
  return undefined;
})();

function toOwnedArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength &&
    bytes.buffer instanceof ArrayBuffer
  ) {
    return bytes.buffer;
  }
  const out = new Uint8Array(bytes.byteLength);
  out.set(bytes);
  return out.buffer;
}

export function arrayBufferToBase64Fallback(buffer: ArrayBuffer): string {
  return fromByteArray(new Uint8Array(buffer));
}

export function base64ToArrayBufferFallback(base64: string): ArrayBuffer {
  const trimmed = base64.trim();
  const standard = trimmed.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (standard.length % 4)) % 4;
  const normalized = padLen === 0 ? standard : standard + "=".repeat(padLen);

  return toOwnedArrayBuffer(toByteArray(normalized));
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  if (NATIVE_BUFFER) {
    return NATIVE_BUFFER.from(buffer).toString("base64");
  }
  return arrayBufferToBase64Fallback(buffer);
}

export function base64ToArrayBuffer(base64: string): ArrayBuffer {
  if (NATIVE_BUFFER) {
    return toOwnedArrayBuffer(NATIVE_BUFFER.from(base64, "base64"));
  }
  return base64ToArrayBufferFallback(base64);
}
