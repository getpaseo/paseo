import { describe, expect, it } from "vitest";
import type { UploadLimit } from "@/attachments/upload-limit";
import { type PickedFileAccess, selectedFileFromPickerAsset } from "./use-file-picker";

const LIMIT = 50 * 1024 * 1024;
const RELAY_LIMIT: UploadLimit = { reason: "relay", maxBytes: LIMIT };
const RELAY_MESSAGE =
  "video.mp4 is too large. Uploads over the relay are limited to 50MB. " +
  "Use a direct or Tailscale connection for larger files.";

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

    await expect(pick({ size: LIMIT + 1, files }).readBytes(RELAY_LIMIT)).rejects.toThrow(
      RELAY_MESSAGE,
    );
    expect(files.reads).toEqual([]);
  });

  it.each([undefined, 0])(
    "rejects an oversized pick the picker reported as %s without reading it",
    async (size) => {
      const files = fakeFiles(LIMIT + 1);

      await expect(pick({ size, files }).readBytes(RELAY_LIMIT)).rejects.toThrow(RELAY_MESSAGE);
      expect(files.reads).toEqual([]);
    },
  );

  it("reads a pick the picker did not size when its cached copy is within the limit", async () => {
    const files = fakeFiles(LIMIT);

    await expect(pick({ size: undefined, files }).readBytes(RELAY_LIMIT)).resolves.toEqual(
      new Uint8Array([1, 2, 3]),
    );
    expect(files.reads).toEqual(["file:///cache/video.mp4"]);
  });

  it("reads a pick at the upload limit", async () => {
    const files = fakeFiles(0);

    await expect(pick({ size: LIMIT, files }).readBytes(RELAY_LIMIT)).resolves.toEqual(
      new Uint8Array([1, 2, 3]),
    );
    expect(files.reads).toEqual(["file:///cache/video.mp4"]);
  });

  it("reads a pick over 50 MB when the connection has no upload limit", async () => {
    const files = fakeFiles(0);

    await expect(pick({ size: LIMIT + 1, files }).readBytes(null)).resolves.toEqual(
      new Uint8Array([1, 2, 3]),
    );
    expect(files.reads).toEqual(["file:///cache/video.mp4"]);
  });
});
