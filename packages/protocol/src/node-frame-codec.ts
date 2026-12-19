import { deflateRaw, deflateRawSync, inflateRaw, inflateRawSync } from "node:zlib";
import { FRAME_CODEC_DEFLATE_RAW, type FrameCodec } from "./frame-transport.js";

/** Default byte threshold above which Node zlib runs asynchronously on libuv worker threads. */
export const DEFAULT_NODE_ASYNC_CODEC_THRESHOLD_BYTES = 256 * 1024;

export interface NodeDeflateRawCodecOptions {
  /** Zlib deflate compression level (1-9). Defaults to 4 (near-L6 ratio at < half L6 CPU). */
  level?: number;
  /** Raw frames larger than this run via async `node:zlib` instead of blocking the event loop. */
  asyncThresholdBytes?: number;
}

function exceededOutputLimit(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "ERR_BUFFER_TOO_LARGE";
}

function asUint8Array(buf: Buffer): Uint8Array {
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/**
 * Node.js `node:zlib` stateless per-frame deflate-raw codec with hard `maxOutputLength` cap.
 * Main-thread work stays within `asyncThresholdBytes` of input and output: encode runs synchronously
 * when the raw input is at most that, and decode of input at most that first inflates synchronously
 * capped at the threshold. Larger frames, including small high-ratio payloads and padded streams
 * that inflate to almost nothing, finish on libuv worker threads under the full cap.
 */
export function createNodeDeflateRawCodec(options?: NodeDeflateRawCodecOptions): FrameCodec {
  const level = options?.level ?? 4;
  const asyncThresholdBytes =
    options?.asyncThresholdBytes ?? DEFAULT_NODE_ASYNC_CODEC_THRESHOLD_BYTES;

  return {
    id: FRAME_CODEC_DEFLATE_RAW,
    encode(input: Uint8Array): Uint8Array | Promise<Uint8Array> {
      if (input.byteLength <= asyncThresholdBytes) {
        return asUint8Array(deflateRawSync(input, { level }));
      }
      return new Promise<Uint8Array>((resolve, reject) => {
        deflateRaw(input, { level }, (err, out) => {
          if (err) reject(err);
          else resolve(asUint8Array(out));
        });
      });
    },
    decode(input: Uint8Array, maxOutputBytes: number): Uint8Array | Promise<Uint8Array> {
      if (input.byteLength === 0) {
        throw new Error("Empty deflate-raw payload");
      }
      if (input.byteLength <= asyncThresholdBytes) {
        try {
          return asUint8Array(
            inflateRawSync(input, {
              maxOutputLength: Math.min(maxOutputBytes, asyncThresholdBytes),
            }),
          );
        } catch (error) {
          if (maxOutputBytes <= asyncThresholdBytes || !exceededOutputLimit(error)) throw error;
        }
      }
      return new Promise<Uint8Array>((resolve, reject) => {
        inflateRaw(input, { maxOutputLength: maxOutputBytes }, (err, out) => {
          if (err) reject(err);
          else resolve(asUint8Array(out));
        });
      });
    },
  };
}
