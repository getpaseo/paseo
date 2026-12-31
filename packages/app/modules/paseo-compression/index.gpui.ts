import { FRAME_CODEC_DEFLATE_RAW, type FrameCodec } from "@getpaseo/protocol/frame-transport";
import type { Spec as PaseoDesktopSpec } from "../../gpui/desktop/src/NativePaseoDesktop";

export type PaseoDesktopCompressionModule = Pick<PaseoDesktopSpec, "deflateRaw" | "inflateRaw">;

function resolvePaseoDesktopCompressionModule(
  candidate: unknown,
): PaseoDesktopCompressionModule | null {
  if (!candidate || typeof candidate !== "object") {
    return null;
  }
  const module = candidate as Partial<PaseoDesktopCompressionModule>;
  if (typeof module.deflateRaw !== "function" || typeof module.inflateRaw !== "function") {
    return null;
  }
  return module as PaseoDesktopCompressionModule;
}

function getDefaultPaseoDesktopModule(): unknown {
  // oxlint-disable-next-line @typescript-eslint/no-require-imports -- Lazy lookup keeps this seam importable in Node/Vitest without mocking react-native-web.
  const { TurboModuleRegistry } = require("react-native") as typeof import("react-native");
  return TurboModuleRegistry?.get<PaseoDesktopSpec>("PaseoDesktop") ?? null;
}

function toExactArrayBuffer(input: Uint8Array): ArrayBuffer {
  if (
    input.buffer instanceof ArrayBuffer &&
    input.byteOffset === 0 &&
    input.byteLength === input.buffer.byteLength
  ) {
    return input.buffer;
  }
  const copy = new Uint8Array(input.byteLength);
  copy.set(input);
  return copy.buffer;
}

/**
 * Returns `null` on GPUI so callers skip loading the mobile `PaseoCompression`
 * TurboModule Base64 bridge.
 */
export function getNativeBase64Decoder(): ((input: string) => Uint8Array) | null {
  return null;
}

/**
 * GPUI desktop deflate-raw codec backed by Rust `flate2` in `NativePaseoDesktop`.
 * Returns `null` when the native methods are absent so callers fall through
 * cleanly to uncompressed framing.
 */
export function createNativeDeflateRawCodec(
  _level?: number,
  nativeModule: Partial<PaseoDesktopCompressionModule> | null = getDefaultPaseoDesktopModule() as Partial<PaseoDesktopCompressionModule> | null,
): FrameCodec | null {
  const resolved = resolvePaseoDesktopCompressionModule(nativeModule);
  if (!resolved) return null;
  return {
    id: FRAME_CODEC_DEFLATE_RAW,
    encode: async (input: Uint8Array) =>
      new Uint8Array(await resolved.deflateRaw(toExactArrayBuffer(input))),
    decode: async (input: Uint8Array, maxOutputBytes: number) =>
      new Uint8Array(await resolved.inflateRaw(toExactArrayBuffer(input), maxOutputBytes)),
  };
}
