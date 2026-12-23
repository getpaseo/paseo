import { describe, expect, it } from "vitest";
import type { SelectedFile } from "@/attachments/selected-file";
import { FileUploadTooLargeError, RELAY_UPLOAD_MAX_BYTES } from "@/attachments/upload-limit";
import {
  firstPickedFile,
  type PickedFileAccess,
  selectedFileFromPickerAsset,
} from "./use-file-picker";

const LIMIT = RELAY_UPLOAD_MAX_BYTES;

function fakeFiles(cachedSize: number): PickedFileAccess & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    size: () => cachedSize,
    bytes: async (uri) => {
      reads.push(uri);
      return new Uint8Array([1, 2, 3]);
    },
  };
}

function pick(input: { size: number | undefined; files: PickedFileAccess }) {
  return selectedFileFromPickerAsset({
    asset: {
      name: "video.mp4",
      mimeType: "video/mp4",
      size: input.size,
      uri: "file:///cache/video.mp4",
    },
    files: input.files,
  });
}

describe("native document picker files", () => {
  it("rejects a pick over the upload limit without reading it", async () => {
    const files = fakeFiles(0);

    await expect(pick({ size: LIMIT + 1, files }).readBytes(LIMIT)).rejects.toThrow(
      FileUploadTooLargeError,
    );
    expect(files.reads).toEqual([]);
  });

  it.each([undefined, 0])(
    "rejects an oversized pick the picker reported as %s without reading it",
    async (size) => {
      const files = fakeFiles(LIMIT + 1);

      await expect(pick({ size, files }).readBytes(LIMIT)).rejects.toThrow(FileUploadTooLargeError);
      expect(files.reads).toEqual([]);
    },
  );

  it("reads a pick the picker did not size when its cached copy is within the limit", async () => {
    const files = fakeFiles(LIMIT);

    await expect(pick({ size: undefined, files }).readBytes(LIMIT)).resolves.toEqual(
      new Uint8Array([1, 2, 3]),
    );
    expect(files.reads).toEqual(["file:///cache/video.mp4"]);
  });

  it("reads a pick at the upload limit", async () => {
    const files = fakeFiles(0);

    await expect(pick({ size: LIMIT, files }).readBytes(LIMIT)).resolves.toEqual(
      new Uint8Array([1, 2, 3]),
    );
    expect(files.reads).toEqual(["file:///cache/video.mp4"]);
  });

  it("reads an oversized pick when the connection has no limit", async () => {
    const files = fakeFiles(0);

    await expect(pick({ size: LIMIT + 1, files }).readBytes(null)).resolves.toEqual(
      new Uint8Array([1, 2, 3]),
    );
  });
});

describe("firstPickedFile", () => {
  const file = (fileName: string): SelectedFile => ({
    fileName,
    mimeType: "text/plain",
    readBytes: async () => new Uint8Array([0x61]),
  });

  it("returns the first picked file", () => {
    const first = file("prompt.md");
    expect(firstPickedFile([first, file("other.md")])).toBe(first);
  });

  it("returns null when the picker is cancelled or returns nothing", () => {
    expect(firstPickedFile(null)).toBeNull();
    expect(firstPickedFile([])).toBeNull();
  });
});
