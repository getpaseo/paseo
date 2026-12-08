import type { FileHandle } from "expo-file-system";
import { FileSizeLimitError } from "./upload-limit";

export type ReadableFileHandle = Pick<FileHandle, "size" | "readBytes" | "close">;

// expo-file-system's File.bytes() builds the whole file in the Android Java heap,
// which runs out of memory on files of a few dozen MB.
const CHUNK_BYTES = 1024 * 1024;

export async function readFileHandleBytes(
  handle: ReadableFileHandle,
  maxBytes?: number,
): Promise<Uint8Array> {
  try {
    const size = handle.size;
    if (size === null) throw new Error("File handle is closed.");
    if (maxBytes !== undefined && size > maxBytes) throw new FileSizeLimitError();
    const bytes = new Uint8Array(size);
    let offset = 0;
    while (offset < size) {
      const chunk = handle.readBytes(Math.min(CHUNK_BYTES, size - offset));
      if (chunk.byteLength === 0) {
        throw new Error(`File ended after ${offset} of ${size} bytes.`);
      }
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    return bytes;
  } finally {
    handle.close();
  }
}
