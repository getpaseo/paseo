import { FRAME_CODEC_DEFLATE_RAW, type FrameCodec } from "./frame-transport.js";

type CompressionStreamCtor = new (format: "deflate-raw") => TransformStream<Uint8Array, Uint8Array>;

export interface WebDeflateRawCodecOptions {
  CompressionStream?: CompressionStreamCtor;
  DecompressionStream?: CompressionStreamCtor;
  ReadableStream?: typeof ReadableStream;
}

// Cap compressed input fed per DecompressionStream Transform() call so a single
// slice cannot expand by more than ~1 MiB (RFC 1951 max ratio 1032:1) before the
// reader checks maxOutputBytes and cancels the stream.
const DECODE_INPUT_SLICE_BYTES = 1024;

function getWebStreamConstructors(options?: WebDeflateRawCodecOptions): {
  CompressionStream: CompressionStreamCtor;
  DecompressionStream: CompressionStreamCtor;
  ReadableStream: typeof ReadableStream;
} | null {
  const g = globalThis as {
    CompressionStream?: CompressionStreamCtor;
    DecompressionStream?: CompressionStreamCtor;
    ReadableStream?: typeof ReadableStream;
  };
  const CompressionStreamImpl = options?.CompressionStream ?? g.CompressionStream;
  const DecompressionStreamImpl = options?.DecompressionStream ?? g.DecompressionStream;
  const ReadableStreamImpl = options?.ReadableStream ?? g.ReadableStream;
  if (
    typeof CompressionStreamImpl !== "function" ||
    typeof DecompressionStreamImpl !== "function" ||
    typeof ReadableStreamImpl !== "function"
  ) {
    return null;
  }
  try {
    // Verify the runtime supports "deflate-raw" specifically (not only gzip/deflate).
    const probeEncode = new CompressionStreamImpl("deflate-raw");
    const probeDecode = new DecompressionStreamImpl("deflate-raw");
    if (!probeEncode || !probeDecode) return null;
    return {
      CompressionStream: CompressionStreamImpl,
      DecompressionStream: DecompressionStreamImpl,
      ReadableStream: ReadableStreamImpl,
    };
  } catch {
    return null;
  }
}

function concatChunks(chunks: Uint8Array[], totalLength: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Browser / Electron Web Streams `deflate-raw` codec (zero bundle weight).
 * Returns `null` on runtimes without `CompressionStream("deflate-raw")`.
 */
export function createWebDeflateRawCodec(options?: WebDeflateRawCodecOptions): FrameCodec | null {
  const ctors = getWebStreamConstructors(options);
  if (!ctors) return null;

  return {
    id: FRAME_CODEC_DEFLATE_RAW,
    async encode(input: Uint8Array): Promise<Uint8Array> {
      const stream = new ctors.CompressionStream("deflate-raw");
      const writer = stream.writable.getWriter();
      const reader = stream.readable.getReader();
      let writeError: unknown;
      const writeDone = writer
        .write(input)
        .then(() => writer.close())
        .catch((err) => {
          writeError = err;
        });

      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          chunks.push(value);
          total += value.byteLength;
        }
      } finally {
        reader.releaseLock();
      }
      await writeDone;
      if (writeError !== undefined) {
        throw writeError instanceof Error && writeError.message
          ? writeError
          : new Error("Failed to encode deflate-raw payload");
      }
      return concatChunks(chunks, total);
    },

    async decode(input: Uint8Array, maxOutputBytes: number): Promise<Uint8Array> {
      if (input.byteLength === 0) {
        throw new Error("Empty deflate-raw payload");
      }
      // Pull-driven slicing bounds Chromium's InflateTransformer allocation per
      // read cycle: each 1 KiB slice can expand to at most ~1 MiB before the
      // reader checks maxOutputBytes and cancels remaining input pulls.
      let offset = 0;
      const source = new ctors.ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset >= input.byteLength) {
            controller.close();
            return;
          }
          const end = Math.min(input.byteLength, offset + DECODE_INPUT_SLICE_BYTES);
          controller.enqueue(input.subarray(offset, end));
          offset = end;
        },
      });
      const reader = source.pipeThrough(new ctors.DecompressionStream("deflate-raw")).getReader();

      const chunks: Uint8Array[] = [];
      let total = 0;
      let abortedForLimit = false;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxOutputBytes) {
            abortedForLimit = true;
            await reader.cancel("Decompressed frame exceeded maxOutputBytes").catch(() => {});
            throw new Error(`Decompressed frame exceeded limit (${maxOutputBytes} bytes)`);
          }
          chunks.push(value);
        }
      } catch (err) {
        if (!abortedForLimit) {
          await reader.cancel().catch(() => {});
        }
        throw err instanceof Error && err.message ? err : new Error("Invalid deflate-raw payload");
      } finally {
        reader.releaseLock();
      }
      return concatChunks(chunks, total);
    },
  };
}
