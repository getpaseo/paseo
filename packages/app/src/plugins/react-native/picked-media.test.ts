import { describe, expect, it, vi } from "vitest";
import {
  base64ByteLength,
  bytesToBase64,
  clampByteRange,
  inferFileMimeType,
  toPickedFile,
  toPickedImage,
} from "./picked-media";

const CONTENT = new TextEncoder().encode("hello, plugin");

function memorySource(fileName: string, mimeType?: string | null) {
  const readBytes = vi.fn(async (offset: number, length: number) =>
    CONTENT.subarray(offset, offset + length),
  );
  return { readBytes, source: { fileName, mimeType, byteLength: CONTENT.byteLength, readBytes } };
}

describe("picked media for plugins", () => {
  it("normalizes picked files, infers MIME types, clamps chunk reads, and surfaces read failures", async () => {
    const { source, readBytes } = memorySource("notes.txt", "text/markdown");
    const file = toPickedFile(source);
    expect(file).toMatchObject({
      fileName: "notes.txt",
      mimeType: "text/markdown",
      byteLength: 13,
    });
    expect(toPickedFile(memorySource("Report.PDF", null).source).mimeType).toBe("application/pdf");
    expect(toPickedFile(memorySource("photo.jpg", "").source).mimeType).toBe("image/jpeg");
    expect(toPickedFile(memorySource("archive.bin").source).mimeType).toBe(
      "application/octet-stream",
    );
    expect(inferFileMimeType("no-extension")).toBe("application/octet-stream");

    await expect(file.readBase64(0, 5)).resolves.toBe(bytesToBase64(CONTENT.subarray(0, 5)));
    await expect(file.readBase64(10, 256)).resolves.toBe(bytesToBase64(CONTENT.subarray(10, 13)));
    expect(readBytes).toHaveBeenLastCalledWith(10, 3);
    await expect(file.readBase64(13, 256)).resolves.toBe("");
    await expect(file.readBase64(0, 0)).resolves.toBe("");
    expect(readBytes).toHaveBeenCalledTimes(2);

    await expect(file.readBase64(-1, 4)).rejects.toThrow(RangeError);
    await expect(file.readBase64(0, 1.5)).rejects.toThrow(RangeError);
    await expect(file.readBase64(Number.NaN, 4)).rejects.toThrow(RangeError);
    await expect(
      toPickedFile({
        fileName: "gone.txt",
        mimeType: "text/plain",
        byteLength: 4,
        readBytes: async () => {
          throw new Error("File does not exist");
        },
      }).readBase64(0, 4),
    ).rejects.toThrow("File does not exist");

    expect(clampByteRange(0, 10, 4)).toEqual({ offset: 0, length: 4 });
    expect(clampByteRange(2, 10, 4)).toEqual({ offset: 2, length: 2 });
    expect(clampByteRange(4, 10, 4)).toEqual({ offset: 4, length: 0 });
    expect(bytesToBase64(new Uint8Array([0, 0, 97, 98, 99, 0]).subarray(2, 5))).toBe("YWJj");
  });

  it("normalizes picked images, computes decoded byteLength, infers MIME, and drops missing bytes", () => {
    expect([
      base64ByteLength(""),
      base64ByteLength("YQ=="),
      base64ByteLength("YWI="),
      base64ByteLength("YWJj"),
    ]).toEqual([0, 1, 2, 3]);
    expect(
      toPickedImage({
        uri: "file:///cache/IMG_1.png",
        base64: "YWJj",
        mimeType: "image/png",
        fileName: "IMG_1.png",
        width: 40,
        height: 30,
      }),
    ).toEqual({
      uri: "file:///cache/IMG_1.png",
      base64: "YWJj",
      mimeType: "image/png",
      fileName: "IMG_1.png",
      width: 40,
      height: 30,
      byteLength: 3,
    });
    expect(
      toPickedImage({
        uri: "file:///cache/ABC.JPG",
        base64: "YQ==",
        mimeType: null,
        fileName: null,
        width: 1,
        height: 1,
      }),
    ).toEqual({
      uri: "file:///cache/ABC.JPG",
      base64: "YQ==",
      mimeType: "image/jpeg",
      width: 1,
      height: 1,
      byteLength: 1,
    });
    expect(
      toPickedImage({ uri: "file:///cache/a.png", base64: null, width: 1, height: 1 }),
    ).toBeNull();
  });
});
