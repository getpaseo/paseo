import { getNativeBase64Decoder } from "../../modules/paseo-compression";

const NATIVE_DECODE_MIN_CHARS = 1024;

export interface Base64JsModule {
  toByteArray: (b64: string) => Uint8Array;
}

export function installNativeBase64IntoModule(
  target: Base64JsModule,
  decodeNative: (input: string) => Uint8Array,
): void {
  const fallback = target.toByteArray;
  target.toByteArray = function nativeAcceleratedToByteArray(b64: string): Uint8Array {
    if (b64.length < NATIVE_DECODE_MIN_CHARS) {
      return fallback(b64);
    }
    try {
      const decoded = decodeNative(b64);
      if (decoded.byteOffset !== 0 || decoded.byteLength !== decoded.buffer.byteLength) {
        return decoded.slice();
      }
      return decoded;
    } catch {
      return fallback(b64);
    }
  };
}

/**
 * Accelerates React Native's WebSocket binary frame decoding (`WebSocket.js` -> `base64-js`)
 * using the native Base64 decoder in `PaseoCompression` for large frames (>= 1 KiB).
 * Falls back cleanly to pure JS when the native method is absent (e.g. older dev clients).
 */
export function polyfillNativeBase64(): void {
  const decodeNative = getNativeBase64Decoder();
  // COMPAT(nativeBase64Decoder): added in v0.20.4, remove after 2027-06-01.
  if (!decodeNative) {
    return;
  }
  try {
    // oxlint-disable-next-line @typescript-eslint/no-require-imports -- Patch CJS export shared with RN WebSocket.js.
    const base64Module = require("base64-js") as Base64JsModule;
    if (typeof base64Module?.toByteArray === "function") {
      installNativeBase64IntoModule(base64Module, decodeNative);
    }
  } catch {
    // Keep pure-JS base64-js when module lookup is unavailable.
  }
}
