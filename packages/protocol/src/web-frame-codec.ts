import { FRAME_CODEC_DEFLATE_RAW, type FrameCodec } from "./frame-transport.js";

type CompressionStreamCtor = new (format: "deflate-raw") => TransformStream<Uint8Array, Uint8Array>;

function getWebStreamConstructors(): {
  CompressionStream: CompressionStreamCtor;
  DecompressionStream: CompressionStreamCtor;
} | null {
  const g = globalThis as {
    CompressionStream?: CompressionStreamCtor;
    DecompressionStream?: CompressionStreamCtor;
  };
  if (typeof g.CompressionStream !== "function" || typeof g.DecompressionStream !== "function") {
    return null;
  }
  try {
    // Verify the runtime supports "deflate-raw" specifically (not only gzip/deflate).
    const probeEncode = new g.CompressionStream("deflate-raw");
    const probeDecode = new g.DecompressionStream("deflate-raw");
    if (!probeEncode || !probeDecode) return null;
    return {
      CompressionStream: g.CompressionStream,
      DecompressionStream: g.DecompressionStream,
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
export function createWebDeflateRawCodec(): FrameCodec | null {
  const ctors = getWebStreamConstructors();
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
      const stream = new ctors.DecompressionStream("deflate-raw");
      const writer = stream.writable.getWriter();
      const reader = stream.readable.getReader();
      let abortedForLimit = false;
      let writeError: unknown;
      const writeDone = writer
        .write(input)
        .then(() => writer.close())
        .catch((err) => {
          if (!abortedForLimit) writeError = err;
        });

      const chunks: Uint8Array[] = [];
      let total = 0;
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
        await writeDone;
        throw err instanceof Error && err.message ? err : new Error("Invalid deflate-raw payload");
      } finally {
        reader.releaseLock();
      }
      await writeDone;
      if (writeError !== undefined) {
        throw writeError instanceof Error && writeError.message
          ? writeError
          : new Error("Invalid deflate-raw payload");
      }
      return concatChunks(chunks, total);
    },
  };
}
