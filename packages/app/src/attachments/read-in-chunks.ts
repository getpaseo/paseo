const CHUNK_BYTES = 1024 * 1024;

/** The part of an open file handle that sequential reading needs. */
export interface ChunkSource {
  size: number | null;
  readBytes(length: number): Uint8Array;
}

/**
 * Reads a whole file a chunk at a time, so the native side never holds more than one chunk.
 * Yields between chunks to keep the app responsive during a large read.
 */
export async function readInChunks(
  source: ChunkSource,
  chunkBytes = CHUNK_BYTES,
): Promise<Uint8Array> {
  if (source.size === null) {
    throw new Error("The file size is unavailable.");
  }
  const bytes = new Uint8Array(source.size);
  let offset = 0;
  while (offset < bytes.byteLength) {
    const chunk = source.readBytes(Math.min(chunkBytes, bytes.byteLength - offset));
    if (chunk.byteLength === 0) {
      throw new Error("The file ended before it was fully read.");
    }
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  return bytes;
}
