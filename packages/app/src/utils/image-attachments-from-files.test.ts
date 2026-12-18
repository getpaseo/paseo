import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  collectImageFilesFromClipboardData,
  collectNonImageFilesFromClipboardData,
  filesToImageAttachments,
} from "./image-attachments-from-files";
import { __setAttachmentStoreForTests } from "@/attachments/store";
import type { AttachmentStore } from "@/attachments/types";

function createClipboardItem(params: { kind: string; type: string; file?: File | null }) {
  return {
    kind: params.kind,
    type: params.type,
    getAsFile: () => params.file ?? null,
  };
}

function createTestStore(): AttachmentStore {
  let sequence = 0;
  return {
    storageType: "web-indexeddb",
    async save(input) {
      sequence += 1;
      const id = input.id ?? `att-${sequence}`;
      const mimeType = input.mimeType ?? "image/jpeg";
      const fileName = input.fileName ?? null;
      let byteSize = 0;
      if (input.source.kind === "blob") {
        byteSize = input.source.blob.size;
      } else if (input.source.kind === "data_url") {
        byteSize = input.source.dataUrl.length;
      } else if (input.source.kind === "file_uri") {
        byteSize = input.source.uri.length;
      } else {
        byteSize = input.source.bytes.byteLength;
      }
      return {
        id,
        mimeType,
        storageType: "web-indexeddb",
        storageKey: id,
        fileName,
        byteSize,
        createdAt: 1700000000000 + sequence,
      };
    },
    async encodeBase64() {
      throw new Error("not used in this test");
    },
    async readBytes() {
      throw new Error("not used in this test");
    },
    async resolvePreviewUrl() {
      throw new Error("not used in this test");
    },
    async delete() {},
    async garbageCollect() {},
  };
}

beforeEach(() => {
  __setAttachmentStoreForTests(createTestStore());
});

afterEach(() => {
  __setAttachmentStoreForTests(null);
});

describe("collectImageFilesFromClipboardData", () => {
  it("returns only image files from clipboard items", () => {
    const imagePng = new File([new Uint8Array([0, 1, 2, 3])], "paste.png", {
      type: "image/png",
    });
    const textFile = new File(["not image"], "notes.txt", {
      type: "text/plain",
    });

    const files = collectImageFilesFromClipboardData({
      items: [
        createClipboardItem({ kind: "string", type: "text/plain" }),
        createClipboardItem({
          kind: "file",
          type: "text/plain",
          file: textFile,
        }),
        createClipboardItem({
          kind: "file",
          type: "image/png",
          file: imagePng,
        }),
        createClipboardItem({
          kind: "file",
          type: "image/jpeg",
          file: null,
        }),
      ],
    });

    expect(files).toEqual([{ file: imagePng, mimeType: "image/png" }]);
  });

  it("ignores SVG clipboard files", () => {
    const svgFile = new File(["<svg />"], "logo.svg", {
      type: "image/svg+xml",
    });

    const files = collectImageFilesFromClipboardData({
      items: [
        createClipboardItem({
          kind: "file",
          type: "image/svg+xml",
          file: svgFile,
        }),
      ],
    });

    expect(files).toEqual([]);
  });

  it("returns an empty array when clipboard data is missing", () => {
    expect(collectImageFilesFromClipboardData(undefined)).toEqual([]);
  });
});

describe("collectNonImageFilesFromClipboardData", () => {
  it("returns non-image files from clipboard items while excluding raster images and strings", () => {
    const xlsxFile = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], "report.xlsx", {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    const textFile = new File(["notes"], "notes.txt", {
      type: "text/plain",
    });
    const pngFile = new File([new Uint8Array([0, 1, 2, 3])], "chart.png", {
      type: "image/png",
    });

    const files = collectNonImageFilesFromClipboardData({
      items: [
        createClipboardItem({ kind: "string", type: "text/plain" }),
        createClipboardItem({ kind: "file", type: "image/png", file: pngFile }),
        createClipboardItem({
          kind: "file",
          type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          file: xlsxFile,
        }),
        createClipboardItem({ kind: "file", type: "text/plain", file: textFile }),
        createClipboardItem({ kind: "file", type: "application/pdf", file: null }),
      ],
    });

    expect(files).toEqual([xlsxFile, textFile]);
  });

  it("skips directory entries while keeping sibling regular files", () => {
    const folderPlaceholder = new File([], "folder", { type: "" });
    const xlsxFile = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], "report.xlsx", {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });

    const files = collectNonImageFilesFromClipboardData({
      items: [
        {
          kind: "file",
          type: "",
          getAsFile: () => folderPlaceholder,
          webkitGetAsEntry: () => ({ isDirectory: true }),
        },
        {
          kind: "file",
          type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          getAsFile: () => xlsxFile,
          webkitGetAsEntry: () => ({ isDirectory: false }),
        },
      ],
      files: [folderPlaceholder, xlsxFile],
    });

    expect(files).toEqual([xlsxFile]);
  });

  it("excludes raster image clipboard items even when getAsFile returns a typeless extensionless file", () => {
    const clipboardImage = new File([new Uint8Array([0, 1, 2, 3])], "clipboard-image", {
      type: "",
    });

    const files = collectNonImageFilesFromClipboardData({
      items: [
        createClipboardItem({
          kind: "file",
          type: "image/png",
          file: clipboardImage,
        }),
      ],
    });

    expect(files).toEqual([]);
  });

  it("returns an empty array for directory-only items without falling back to files", () => {
    const folderPlaceholder = new File([], "folder", { type: "" });
    const fallbackFile = new File(["notes"], "notes.txt", { type: "text/plain" });

    const files = collectNonImageFilesFromClipboardData({
      items: [
        {
          kind: "file",
          type: "",
          getAsFile: () => folderPlaceholder,
          webkitGetAsEntry: () => ({ isDirectory: true }),
        },
      ],
      files: [fallbackFile],
    });

    expect(files).toEqual([]);
  });

  it("falls back to clipboard files when items is absent or empty", () => {
    const xlsxFile = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], "report.xlsx", {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    const pngFile = new File([new Uint8Array([0, 1, 2, 3])], "chart.png", {
      type: "image/png",
    });

    expect(
      collectNonImageFilesFromClipboardData({
        files: [xlsxFile, pngFile],
      }),
    ).toEqual([xlsxFile]);

    expect(
      collectNonImageFilesFromClipboardData({
        items: [],
        files: [xlsxFile, pngFile],
      }),
    ).toEqual([xlsxFile]);
  });

  it("returns an empty array when clipboard data is undefined or null", () => {
    expect(collectNonImageFilesFromClipboardData(undefined)).toEqual([]);
    expect(collectNonImageFilesFromClipboardData(null)).toEqual([]);
  });
});

describe("filesToImageAttachments", () => {
  it("persists files as attachment metadata in order", async () => {
    const pngFile = new File([new Uint8Array([0, 1, 2, 3])], "first.png", {
      type: "image/png",
    });
    const typeLessFile = new File([new Uint8Array([4, 5, 6, 7])], "second", {
      type: "",
    });

    const attachments = await filesToImageAttachments([
      { file: pngFile, mimeType: "image/png" },
      { file: typeLessFile, mimeType: "image/png" },
    ]);

    expect(attachments).toEqual([
      {
        id: "att-1",
        mimeType: "image/png",
        storageType: "web-indexeddb",
        storageKey: "att-1",
        fileName: "first.png",
        byteSize: 4,
        createdAt: 1700000000001,
      },
      {
        id: "att-2",
        mimeType: "image/png",
        storageType: "web-indexeddb",
        storageKey: "att-2",
        fileName: "second",
        byteSize: 4,
        createdAt: 1700000000002,
      },
    ]);
  });

  it("handles large files without creating data URLs", async () => {
    const large = new File([new Uint8Array(4 * 1024 * 1024)], "large.png", {
      type: "image/png",
    });

    const [attachment] = await filesToImageAttachments([{ file: large, mimeType: "image/png" }]);

    expect(attachment?.storageType).toBe("web-indexeddb");
    expect(attachment?.byteSize).toBe(4 * 1024 * 1024);
  });
});
