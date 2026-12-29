import { FRAME_CODEC_DEFLATE_RAW, type FrameCodec } from "@getpaseo/protocol/frame-transport";
import { requireOptionalNativeModule } from "expo-modules-core";

interface PaseoCompressionNativeModule {
  decodeBase64?: (input: string) => Uint8Array;
  deflateRaw(input: Uint8Array, level?: number): Promise<Uint8Array>;
  inflateRaw(input: Uint8Array, maxOutputBytes: number): Promise<Uint8Array>;
}

const nativeModule = requireOptionalNativeModule<PaseoCompressionNativeModule>("PaseoCompression");

/**
 * Synchronous native Base64 decoder backed by `android.util.Base64` on Android and
 * `Foundation.Data(base64Encoded:)` on iOS. Returns `null` when unavailable.
 */
export function getNativeBase64Decoder(): ((input: string) => Uint8Array) | null {
  if (!nativeModule || typeof nativeModule.decodeBase64 !== "function") {
    return null;
  }
  const decode = nativeModule.decodeBase64.bind(nativeModule);
  return (input: string) => decode(input);
}

/**
 * Native iOS (Compression.framework) / Android (java.util.zip / libz) deflate-raw codec.
 * Returns `null` when the native module is absent in the current binary so callers fall
 * through cleanly to uncompressed framing.
 */
export function createNativeDeflateRawCodec(level?: number): FrameCodec | null {
  if (!nativeModule) return null;
  return {
    id: FRAME_CODEC_DEFLATE_RAW,
    encode: (input: Uint8Array) => nativeModule.deflateRaw(input, level),
    decode: (input: Uint8Array, maxOutputBytes: number) =>
      nativeModule.inflateRaw(input, maxOutputBytes),
  };
}
