import { describe, expect, it } from "vitest";
import { readFileHandleBytes, type ReadableFileHandle } from "./file-handle-bytes";

const MiB = 1024 * 1024;

function fileHandleOver(
  contents: Uint8Array,
  options: { truncateAt?: number; reportedSize?: number } = {},
) {
  const end = options.truncateAt ?? contents.byteLength;
  const reportedSize = options.reportedSize ?? contents.byteLength;
  const requestedLengths: number[] = [];
  let offset = 0;
  let open = true;
  const handle: ReadableFileHandle = {
    get size() {
      return open ? reportedSize : null;
    },
    readBytes(length) {
      if (!open) throw new Error("handle is closed");
      requestedLengths.push(length);
      const chunk = contents.slice(offset, Math.min(offset + length, end));
      offset += chunk.byteLength;
      return chunk;
    },
    close() {
      open = false;
    },
  };
  return { handle, requestedLengths, isOpen: () => open };
}

function patternedBytes(byteLength: number): Uint8Array {
  const bytes = new Uint8Array(byteLength);
  for (let i = 0; i < byteLength; i++) bytes[i] = (i * 31) % 251;
  return bytes;
}

describe("readFileHandleBytes", () => {
  it("reads a multi-megabyte file without asking the native side for more than 1 MiB at once", async () => {
    const contents = patternedBytes(5 * MiB + 123);
    const file = fileHandleOver(contents);

    const bytes = await readFileHandleBytes(file.handle);

    expect(bytes.byteLength).toBe(contents.byteLength);
    expect(Buffer.from(bytes).equals(Buffer.from(contents))).toBe(true);
    expect(Math.max(...file.requestedLengths)).toBeLessThanOrEqual(MiB);
    expect(file.isOpen()).toBe(false);
  });

  it("rejects an oversized file before requesting any bytes and closes the handle", async () => {
    const file = fileHandleOver(new Uint8Array(), { reportedSize: 4 * 1024 * MiB });

    await expect(readFileHandleBytes(file.handle, 50 * MiB)).rejects.toThrow(
      "File exceeds the read limit.",
    );
    expect(file.requestedLengths).toEqual([]);
    expect(file.isOpen()).toBe(false);
  });

  it("reads an empty file", async () => {
    const file = fileHandleOver(new Uint8Array());

    await expect(readFileHandleBytes(file.handle)).resolves.toEqual(new Uint8Array());
    expect(file.isOpen()).toBe(false);
  });

  it("returns the bytes present at open when the file grows while it is read", async () => {
    const contents = patternedBytes(3 * MiB);
    const file = fileHandleOver(contents, { reportedSize: 2 * MiB + 7 });

    const bytes = await readFileHandleBytes(file.handle);

    expect(Buffer.from(bytes).equals(Buffer.from(contents.subarray(0, 2 * MiB + 7)))).toBe(true);
  });

  it("fails and closes the handle when the file ends before its reported size", async () => {
    const file = fileHandleOver(patternedBytes(3 * MiB), { truncateAt: 2 * MiB });

    await expect(readFileHandleBytes(file.handle)).rejects.toThrow(
      `File ended after ${2 * MiB} of ${3 * MiB} bytes.`,
    );
    expect(file.isOpen()).toBe(false);
  });
});
