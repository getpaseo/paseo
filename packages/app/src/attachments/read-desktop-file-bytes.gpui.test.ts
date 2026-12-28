import { describe, expect, it } from "vitest";
import { createTestAttachmentFileSystem } from "@/attachments/test-attachment-file-system";
import { RELAY_UPLOAD_MAX_BYTES, FileUploadTooLargeError } from "@/attachments/upload-limit";
import { readDesktopFileBytes } from "./read-desktop-file-bytes.gpui";

describe("readDesktopFileBytes (GPUI)", () => {
  it("reads local filesystem bytes directly without Electron IPC", async () => {
    const fs = createTestAttachmentFileSystem();
    const expected = new Uint8Array([104, 101, 108, 108, 111]);
    fs.setFile("file:///Users/mo/Desktop/report.txt", expected);

    const bytes = await readDesktopFileBytes(
      "/Users/mo/Desktop/report.txt",
      RELAY_UPLOAD_MAX_BYTES,
      fs,
    );

    expect(bytes).toEqual(expected);
  });

  it("rejects missing files", async () => {
    const fs = createTestAttachmentFileSystem();

    await expect(
      readDesktopFileBytes("/Users/mo/Desktop/missing.txt", RELAY_UPLOAD_MAX_BYTES, fs),
    ).rejects.toThrow(/not found|does not exist/i);
  });

  it("rejects directories instead of attempting to read them as files", async () => {
    const fs = createTestAttachmentFileSystem();
    fs.setDirectory("file:///Users/mo/Desktop/project");

    await expect(
      readDesktopFileBytes("/Users/mo/Desktop/project", RELAY_UPLOAD_MAX_BYTES, fs),
    ).rejects.toThrow(/directory/i);
  });

  it("rejects oversized files before reading their bytes into memory", async () => {
    const fs = createTestAttachmentFileSystem();
    let didReadBytes = false;
    const oversizedFs = {
      ...fs,
      async getInfo() {
        return { exists: true as const, isDirectory: false, size: RELAY_UPLOAD_MAX_BYTES + 1 };
      },
      async readBytes() {
        didReadBytes = true;
        return new Uint8Array();
      },
    };

    await expect(
      readDesktopFileBytes("/Users/mo/Desktop/huge.bin", RELAY_UPLOAD_MAX_BYTES, oversizedFs),
    ).rejects.toThrow(FileUploadTooLargeError);
    expect(didReadBytes).toBe(false);
  });
});
