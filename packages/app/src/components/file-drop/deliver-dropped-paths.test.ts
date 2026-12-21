import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocalFileAttachmentStore } from "@/attachments/local-file-attachment-store";
import { readDesktopFileBytes } from "@/attachments/read-desktop-file-bytes.gpui";
import { __setAttachmentStoreForTests } from "@/attachments/store";
import { createTestAttachmentFileSystem } from "@/attachments/test-attachment-file-system";
import type { ComposerAttachment } from "@/attachments/types";
import { uploadFileAttachments } from "@/composer/actions";
import { droppedItemsToSelectedFiles } from "@/composer/attachments/drop";
import type { ImageAttachment } from "@/composer/types";
import { deliverDroppedPaths } from "./deliver-dropped-paths";
import type { DroppedItem } from "./types";

afterEach(() => {
  __setAttachmentStoreForTests(null);
});

function fakeAttachment(input: {
  uri: string;
  mimeType: string;
  fileName?: string | null;
}): ImageAttachment {
  return {
    id: `att:${input.uri}`,
    mimeType: input.mimeType,
    storageType: "native-file",
    storageKey: input.uri,
    fileName: input.fileName ?? null,
    byteSize: 42,
    createdAt: 1,
  };
}

describe("deliverDroppedPaths", () => {
  it("routes mixed raster images, generic files, and directories to the captured sink", async () => {
    const genericBatches: DroppedItem[][] = [];
    const imageBatches: ImageAttachment[][] = [];
    const persistedInputs: Array<{ uri: string; mimeType: string; fileName: string | null }> = [];

    await deliverDroppedPaths({
      items: [
        { path: "/Users/mo/Desktop/shot.png" },
        { path: "/Users/mo/Desktop/notes.md" },
        { path: "/Users/mo/Desktop/folder.png", isDirectory: true },
        { path: "   " },
      ],
      sink: {
        onGenericFiles: (items) => {
          genericBatches.push(items);
        },
        onFiles: (images) => {
          imageBatches.push(images);
        },
      },
      persistImage: async (input) => {
        persistedInputs.push({
          uri: input.uri,
          mimeType: input.mimeType,
          fileName: input.fileName ?? null,
        });
        return fakeAttachment(input);
      },
    });

    expect(genericBatches).toEqual([
      [
        { kind: "desktop-path", path: "/Users/mo/Desktop/shot.png" },
        { kind: "desktop-path", path: "/Users/mo/Desktop/notes.md" },
        { kind: "desktop-path", path: "/Users/mo/Desktop/folder.png", isDirectory: true },
      ],
    ]);
    // Directories are never persisted as raster images even if their name ends in .png.
    expect(persistedInputs).toEqual([
      {
        uri: "/Users/mo/Desktop/shot.png",
        mimeType: "image/png",
        fileName: "shot.png",
      },
    ]);
    expect(imageBatches).toHaveLength(1);
    expect(imageBatches[0]?.map((img) => img.fileName)).toEqual(["shot.png"]);
  });

  it("skips image persistence when the sink does not accept image attachments", async () => {
    const persistImage = vi.fn(async (input) => fakeAttachment(input));
    const genericBatches: DroppedItem[][] = [];

    await deliverDroppedPaths({
      items: [{ path: "/Users/mo/Desktop/shot.png" }],
      sink: {
        onGenericFiles: (items) => {
          genericBatches.push(items);
        },
      },
      persistImage,
    });

    expect(genericBatches).toEqual([
      [{ kind: "desktop-path", path: "/Users/mo/Desktop/shot.png" }],
    ]);
    expect(persistImage).not.toHaveBeenCalled();
  });

  it("reports persistence errors without rejecting the caller", async () => {
    const onError = vi.fn();

    await deliverDroppedPaths({
      items: [{ path: "/Users/mo/Desktop/shot.png" }],
      sink: {
        onFiles: vi.fn(),
      },
      persistImage: async () => {
        throw new Error("disk full");
      },
      onError,
    });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
  });

  it("queues both persisted images and GPUI-read uploaded files into the composer attachment list", async () => {
    const fs = createTestAttachmentFileSystem();
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const specBytes = new Uint8Array([115, 112, 101, 99]);
    fs.setFile("file:///Users/mo/Desktop/screenshot.png", pngBytes);
    fs.setFile("file:///Users/mo/Desktop/spec.md", specBytes);
    fs.setDirectory("file:///Users/mo/Desktop/ignored-folder");

    __setAttachmentStoreForTests(
      createLocalFileAttachmentStore({
        storageType: "native-file",
        baseDirectoryName: "paseo-native-attachments",
        fileSystem: fs,
        resolvePreviewUrl: async (attachment) => `file://${attachment.storageKey}`,
      }),
    );

    const uploadedPayloads: Array<{ fileName: string; mimeType: string; bytes: Uint8Array }> = [];
    const composerQueue: ComposerAttachment[] = [];
    let pendingUpload: Promise<void> = Promise.resolve();

    await deliverDroppedPaths({
      items: [
        { path: "/Users/mo/Desktop/screenshot.png" },
        { path: "/Users/mo/Desktop/spec.md" },
        { path: "/Users/mo/Desktop/ignored-folder", isDirectory: true },
      ],
      sink: {
        onFiles: (images) => {
          composerQueue.push(...images.map((metadata) => ({ kind: "image" as const, metadata })));
        },
        onGenericFiles: (items) => {
          const selected = droppedItemsToSelectedFiles(items, {
            readDesktopFileBytes: (path) => readDesktopFileBytes(path, fs),
          });
          pendingUpload = uploadFileAttachments({
            client: {
              uploadFile: async (input) => {
                uploadedPayloads.push(input);
                return {
                  requestId: "req-1",
                  file: {
                    type: "uploaded_file",
                    id: "upload-1",
                    path: `/daemon/uploads/${input.fileName}`,
                    fileName: input.fileName,
                    mimeType: input.mimeType,
                    size: input.bytes.byteLength,
                  },
                  error: null,
                };
              },
            },
            files: selected,
          }).then((uploaded) => {
            composerQueue.push(...uploaded);
            return undefined;
          });
        },
      },
    });
    await pendingUpload;

    const imageEntry = composerQueue.find((entry) => entry.kind === "image");
    const fileEntry = composerQueue.find((entry) => entry.kind === "file");

    expect(composerQueue).toHaveLength(2);
    expect(imageEntry?.kind).toBe("image");
    if (imageEntry?.kind === "image") {
      expect(imageEntry.metadata.fileName).toBe("screenshot.png");
      expect(imageEntry.metadata.mimeType).toBe("image/png");
      expect(imageEntry.metadata.byteSize).toBe(pngBytes.byteLength);
    }
    expect(fileEntry?.kind).toBe("file");
    if (fileEntry?.kind === "file") {
      expect(fileEntry.attachment.fileName).toBe("spec.md");
      expect(fileEntry.attachment.size).toBe(specBytes.byteLength);
    }
    expect(uploadedPayloads).toHaveLength(1);
    expect(uploadedPayloads[0]?.bytes).toEqual(specBytes);
  });
});
