import { describe, expect, it } from "vitest";
import { type ChunkSource, readInChunks } from "./read-in-chunks";

/** A file handle that returns at most what is asked for, from where it last stopped. */
function handleOver(content: Uint8Array, size = content.byteLength) {
  const requested: number[] = [];
  let offset = 0;
  const source: ChunkSource = {
    size,
    readBytes(length) {
      requested.push(length);
      const chunk = content.subarray(offset, offset + length);
      offset += chunk.byteLength;
      return chunk;
    },
  };
  return { source, requested };
}

describe("readInChunks", () => {
  it("returns the whole file while never asking for more than one chunk", async () => {
    const { source, requested } = handleOver(new Uint8Array([1, 2, 3, 4, 5]));

    await expect(readInChunks(source, 2)).resolves.toEqual(new Uint8Array([1, 2, 3, 4, 5]));
    expect(requested).toEqual([2, 2, 1]);
  });

  it("returns nothing for an empty file", async () => {
    const { source } = handleOver(new Uint8Array());

    await expect(readInChunks(source, 2)).resolves.toEqual(new Uint8Array());
  });

  it("rejects a file whose size is unknown instead of returning it empty", async () => {
    const { source } = handleOver(new Uint8Array([1, 2]));

    await expect(readInChunks({ ...source, size: null }, 2)).rejects.toThrow("size is unavailable");
  });

  it("rejects a file that ends early instead of returning it padded", async () => {
    const { source } = handleOver(new Uint8Array([1, 2]), 4);

    await expect(readInChunks(source, 2)).rejects.toThrow("ended before it was fully read");
  });
});
