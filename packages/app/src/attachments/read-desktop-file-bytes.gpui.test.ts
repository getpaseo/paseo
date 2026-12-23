import { describe, expect, it } from "vitest";
import { createTestAttachmentFileSystem } from "@/attachments/test-attachment-file-system";
import { FileUploadTooLargeError, type UploadLimit } from "@/attachments/upload-limit";
import { readDesktopFileBytes } from "./read-desktop-file-bytes.gpui";

const RELAY_LIMIT: UploadLimit = { reason: "relay", maxBytes: 4 };

describe("readDesktopFileBytes (GPUI)", () => {
  it("reads local filesystem bytes directly without Electron IPC", async () => {
    const fs = createTestAttachmentFileSystem();
    const expected = new Uint8Array([104, 101, 108, 108, 111]);
    fs.setFile("file:///Users/mo/Desktop/report.txt", expected);

    const bytes = await readDesktopFileBytes("/Users/mo/Desktop/report.txt", null, fs);

    expect(bytes).toEqual(expected);
  });

  it("rejects missing files", async () => {
    const fs = createTestAttachmentFileSystem();

    await expect(readDesktopFileBytes("/Users/mo/Desktop/missing.txt", null, fs)).rejects.toThrow(
      /not found|does not exist/i,
    );
  });

  it("rejects directories instead of attempting to read them as files", async () => {
    const fs = createTestAttachmentFileSystem();
    fs.setDirectory("file:///Users/mo/Desktop/project");

    await expect(readDesktopFileBytes("/Users/mo/Desktop/project", null, fs)).rejects.toThrow(
      /directory/i,
    );
  });

  it("rejects oversized files before reading their bytes into memory", async () => {
    const fs = createTestAttachmentFileSystem();
    let didReadBytes = false;
    const oversizedFs = {
      ...fs,
      async getInfo() {
        return { exists: true as const, isDirectory: false, size: RELAY_LIMIT.maxBytes + 1 };
      },
      async readBytes() {
        didReadBytes = true;
        return new Uint8Array();
      },
    };

    await expect(
      readDesktopFileBytes("/Users/mo/Desktop/huge.bin", RELAY_LIMIT, oversizedFs),
    ).rejects.toThrow(FileUploadTooLargeError);
    expect(didReadBytes).toBe(false);
  });

  it("reads a file of any size when the connection has no upload limit", async () => {
    const fs = createTestAttachmentFileSystem();
    fs.setFile("file:///Users/mo/Desktop/video.bin", new Uint8Array(RELAY_LIMIT.maxBytes + 1));

    const bytes = await readDesktopFileBytes("/Users/mo/Desktop/video.bin", null, fs);

    expect(bytes.byteLength).toBe(RELAY_LIMIT.maxBytes + 1);
  });
});
