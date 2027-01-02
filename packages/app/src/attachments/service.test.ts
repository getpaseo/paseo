import { afterEach, describe, expect, it } from "vitest";
import type { AttachmentMetadata, AttachmentStore, SaveAttachmentInput } from "@/attachments/types";
import { __setAttachmentStoreForTests } from "./store";
import { FileUploadTooLargeError, RELAY_UPLOAD_MAX_BYTES } from "./upload-limit";
import {
  encodeAttachmentsForSend,
  garbageCollectAttachments,
  holdSavedAttachments,
  persistAttachmentFromBytes,
  prepareImageAttachmentsForSend,
  uploadImageAttachments,
} from "./service";

function createAttachment(input: Partial<AttachmentMetadata> = {}): AttachmentMetadata {
  return {
    id: input.id ?? "att_1",
    mimeType: input.mimeType ?? "image/png",
    storageType: input.storageType ?? "web-indexeddb",
    storageKey: input.storageKey ?? "att_1",
    fileName: input.fileName,
    byteSize: input.byteSize,
    createdAt: input.createdAt ?? 1700000000000,
  };
}

function createRecordingStore(): AttachmentStore & {
  savedSources: SaveAttachmentInput[];
  releasedUrls: string[];
} {
  const savedSources: SaveAttachmentInput[] = [];
  const releasedUrls: string[] = [];

  return {
    storageType: "web-indexeddb",
    savedSources,
    releasedUrls,
    async save(input) {
      savedSources.push(input);
      return createAttachment({
        id: input.id,
        mimeType: input.mimeType,
        fileName: input.fileName,
        byteSize: 4,
      });
    },
    async encodeBase64({ attachment }) {
      return `${attachment.id}:base64`;
    },
    async readBytes({ attachment }) {
      return new TextEncoder().encode(`${attachment.id}:bytes`);
    },
    async resolvePreviewUrl({ attachment }) {
      return `blob:${attachment.id}`;
    },
    async releasePreviewUrl({ url }) {
      releasedUrls.push(url);
    },
    async delete() {},
    async garbageCollect() {},
  };
}

describe("attachment service", () => {
  afterEach(() => {
    __setAttachmentStoreForTests(null);
  });

  it.each(["succeeds", "throws"])("releases saved images after a batch %s", async (outcome) => {
    const stored = new Set<string>();
    const store = createRecordingStore();
    __setAttachmentStoreForTests({
      ...store,
      async save(input) {
        const attachment = await store.save(input);
        stored.add(attachment.id);
        return attachment;
      },
      async garbageCollect({ referencedIds }) {
        for (const id of stored) {
          if (!referencedIds.has(id)) stored.delete(id);
        }
      },
    });
    const save = (id: string) =>
      persistAttachmentFromBytes({ id, bytes: new Uint8Array([1]), mimeType: "image/png" });
    const collect = () => garbageCollectAttachments({ referencedIds: new Set() });

    const batch = holdSavedAttachments(async () => {
      await save("first");
      await collect();
      expect(stored).toEqual(new Set(["first"]));
      await save("second");
      if (outcome === "throws") throw new Error("delivery failed");
    });
    if (outcome === "throws") {
      await expect(batch).rejects.toThrow("delivery failed");
    } else {
      await batch;
    }

    await save("later");
    await collect();
    expect(stored).toEqual(new Set());
  });

  it("persists raw bytes without requiring a base64 wrapper", async () => {
    const store = createRecordingStore();
    __setAttachmentStoreForTests(store);
    const bytes = new Uint8Array([0, 1, 2, 3]);

    const attachment = await persistAttachmentFromBytes({
      id: "att_bytes",
      bytes,
      mimeType: "image/png",
      fileName: "image.png",
    });

    expect(attachment).toEqual({
      id: "att_bytes",
      mimeType: "image/png",
      storageType: "web-indexeddb",
      storageKey: "att_1",
      fileName: "image.png",
      byteSize: 4,
      createdAt: 1700000000000,
    });
    expect(store.savedSources).toEqual([
      {
        id: "att_bytes",
        mimeType: "image/png",
        fileName: "image.png",
        source: { kind: "bytes", bytes },
      },
    ]);
  });

  it("keeps provider send output byte-compatible", async () => {
    const store = createRecordingStore();
    __setAttachmentStoreForTests(store);
    const attachment = createAttachment({ id: "att_send", mimeType: "image/jpeg" });

    await expect(encodeAttachmentsForSend([attachment])).resolves.toEqual([
      { data: "att_send:base64", mimeType: "image/jpeg" },
    ]);
  });

  it("does not collect an attachment persisted while garbage collection is starting", async () => {
    let releaseSave: () => void = () => undefined;
    let reportSaveStarted: () => void = () => undefined;
    const saveStarted = new Promise<void>((resolve) => {
      reportSaveStarted = resolve;
    });
    const saveGate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    const garbageCollections: string[][] = [];
    const store: AttachmentStore = {
      ...createRecordingStore(),
      async save(input) {
        reportSaveStarted();
        await saveGate;
        return createAttachment({ id: input.id });
      },
      async garbageCollect({ referencedIds }) {
        garbageCollections.push([...referencedIds]);
      },
    };
    __setAttachmentStoreForTests(store);

    const persist = persistAttachmentFromBytes({
      id: "assistant-preview",
      bytes: new Uint8Array([1, 2, 3]),
      mimeType: "image/png",
    });
    await saveStarted;
    const collect = garbageCollectAttachments({ referencedIds: new Set() });

    try {
      await Promise.resolve();
      expect(garbageCollections).toEqual([]);
    } finally {
      releaseSave();
      await Promise.all([persist, collect]);
    }

    expect(garbageCollections).toEqual([["assistant-preview"]]);
  });

  it("uploads image attachments sequentially via uploadFile without inlining base64", async () => {
    const store = createRecordingStore();
    __setAttachmentStoreForTests(store);

    const events: string[] = [];
    const firstGate = (() => {
      let release: () => void = () => {};
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { promise, release };
    })();
    const client = {
      isRelayed: false,
      uploadFile: async (input: { fileName: string; mimeType: string; bytes: Uint8Array }) => {
        events.push(`start:${input.fileName}`);
        if (input.fileName === "first.jpg") {
          await firstGate.promise;
        }
        events.push(`end:${input.fileName}`);
        return {
          requestId: `req-${input.fileName}`,
          file: {
            type: "uploaded_file" as const,
            id: `upload_${input.fileName}`,
            fileName: input.fileName,
            mimeType: input.mimeType,
            size: input.bytes.byteLength,
            path: `/home/user/.paseo/uploads/upload_${input.fileName}/${input.fileName}`,
          },
          error: null,
        };
      },
    };

    const uploadPromise = uploadImageAttachments({
      client,
      images: [
        createAttachment({ id: "img-1", fileName: "first.jpg", mimeType: "image/jpeg" }),
        createAttachment({ id: "img-2", fileName: "second.png", mimeType: "image/png" }),
      ],
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    // Second photo must NOT start uploading until first photo's response has resolved.
    expect(events).toEqual(["start:first.jpg"]);
    firstGate.release();

    const uploaded = await uploadPromise;
    expect(events).toEqual([
      "start:first.jpg",
      "end:first.jpg",
      "start:second.png",
      "end:second.png",
    ]);
    expect(uploaded).toEqual([
      {
        type: "uploaded_file",
        id: "upload_first.jpg",
        fileName: "first.jpg",
        mimeType: "image/jpeg",
        size: new TextEncoder().encode("img-1:bytes").byteLength,
        path: "/home/user/.paseo/uploads/upload_first.jpg/first.jpg",
        role: "image",
      },
      {
        type: "uploaded_file",
        id: "upload_second.png",
        fileName: "second.png",
        mimeType: "image/png",
        size: new TextEncoder().encode("img-2:bytes").byteLength,
        path: "/home/user/.paseo/uploads/upload_second.png/second.png",
        role: "image",
      },
    ]);
  });

  it("uses file.upload.request when daemon advertises uploadedImageAttachments and falls back to inline base64 images on legacy daemons", async () => {
    const store = createRecordingStore();
    __setAttachmentStoreForTests(store);
    const attachment = createAttachment({
      id: "img-compat",
      fileName: "photo.jpg",
      mimeType: "image/jpeg",
    });

    const uploadCalls: string[] = [];
    const modernClient = {
      isRelayed: false,
      getLastServerInfoMessage: () => ({ features: { uploadedImageAttachments: true } }),
      uploadFile: async (input: { fileName: string; mimeType: string; bytes: Uint8Array }) => {
        uploadCalls.push(input.fileName);
        return {
          requestId: "req-modern",
          file: {
            type: "uploaded_file" as const,
            id: "upload_photo",
            fileName: input.fileName,
            mimeType: input.mimeType,
            size: input.bytes.byteLength,
            path: "/home/user/.paseo/uploads/upload_photo/photo.jpg",
          },
          error: null,
        };
      },
    };

    const modernResult = await prepareImageAttachmentsForSend({
      client: modernClient,
      images: [attachment],
    });
    expect(uploadCalls).toEqual(["photo.jpg"]);
    expect(modernResult).toEqual({
      attachments: [
        {
          type: "uploaded_file",
          id: "upload_photo",
          fileName: "photo.jpg",
          mimeType: "image/jpeg",
          size: new TextEncoder().encode("img-compat:bytes").byteLength,
          path: "/home/user/.paseo/uploads/upload_photo/photo.jpg",
          role: "image",
        },
      ],
    });

    const retried = await prepareImageAttachmentsForSend({
      client: modernClient,
      images: [attachment],
      reuseUpload: async (image) => {
        expect(image).toBe(attachment);
        return modernResult.attachments![0]!;
      },
    });
    expect(retried).toEqual(modernResult);
    expect(uploadCalls).toEqual(["photo.jpg"]);

    const legacyUploadCalls: string[] = [];
    const legacyClient = {
      isRelayed: false,
      getLastServerInfoMessage: () => ({ features: {} }),
      uploadFile: async (input: { fileName: string }) => {
        legacyUploadCalls.push(input.fileName);
        throw new Error("uploadFile must not be called for legacy daemon image sends");
      },
    };

    const legacyResult = await prepareImageAttachmentsForSend({
      client: legacyClient,
      images: [attachment],
      reuseUpload: async () => {
        throw new Error("Legacy inline images do not reuse uploaded descriptors");
      },
    });
    expect(legacyUploadCalls).toEqual([]);
    expect(legacyResult).toEqual({
      images: [{ data: "img-compat:base64", mimeType: "image/jpeg" }],
    });
  });

  it("refuses an image over the relay limit on a relayed client only", async () => {
    const store = createRecordingStore();
    __setAttachmentStoreForTests({
      ...store,
      readBytes: async () => new Uint8Array(RELAY_UPLOAD_MAX_BYTES + 1),
    });
    const images = [createAttachment({ id: "huge", fileName: "huge.png" })];
    const uploaded: string[] = [];
    const client = (isRelayed: boolean) => ({
      isRelayed,
      getLastServerInfoMessage: () => ({ features: { uploadedImageAttachments: true } }),
      uploadFile: async (input: { fileName: string }) => {
        uploaded.push(input.fileName);
        return { requestId: "req", file: null, error: "stop after sending" };
      },
    });

    await expect(prepareImageAttachmentsForSend({ client: client(true), images })).rejects.toThrow(
      FileUploadTooLargeError,
    );
    expect(uploaded).toEqual([]);

    await expect(prepareImageAttachmentsForSend({ client: client(false), images })).rejects.toThrow(
      "stop after sending",
    );
    expect(uploaded).toEqual(["huge.png"]);
  });

  describe("an attachment whose file is gone from disk", () => {
    function createStoreMissingFile(missingId: string): AttachmentStore {
      const store = createRecordingStore();
      return {
        ...store,
        async readBytes(input) {
          if (input.attachment.id === missingId) {
            throw new Error(`ENOENT: no such file or directory, open '${missingId}.png'`);
          }
          return await store.readBytes(input);
        },
      };
    }

    function fileNamesOf(attachments: Array<{ fileName: string }> | undefined) {
      return attachments?.map((attachment) => attachment.fileName);
    }

    function createUploadClient(uploadedFileNames: string[]) {
      return {
        isRelayed: false,
        getLastServerInfoMessage: () => ({ features: { uploadedImageAttachments: true } }),
        uploadFile: async (input: { fileName: string; mimeType: string; bytes: Uint8Array }) => {
          uploadedFileNames.push(input.fileName);
          return {
            requestId: `req-${input.fileName}`,
            file: {
              type: "uploaded_file" as const,
              id: `upload_${input.fileName}`,
              fileName: input.fileName,
              mimeType: input.mimeType,
              size: input.bytes.byteLength,
              path: `/uploads/${input.fileName}`,
            },
            error: null,
          };
        },
      };
    }

    it("is dropped from an uploaded send while the readable images still upload", async () => {
      __setAttachmentStoreForTests(createStoreMissingFile("img-gone"));
      const uploadedFileNames: string[] = [];

      const result = await prepareImageAttachmentsForSend({
        client: createUploadClient(uploadedFileNames),
        images: [
          createAttachment({ id: "img-1", fileName: "one.png" }),
          createAttachment({ id: "img-gone", fileName: "gone.png" }),
          createAttachment({ id: "img-2", fileName: "two.png" }),
        ],
      });

      expect(uploadedFileNames).toEqual(["one.png", "two.png"]);
      expect(fileNamesOf(result.attachments)).toEqual(["one.png", "two.png"]);
    });

    it("leaves an uploaded send with no image payload when every file is gone", async () => {
      __setAttachmentStoreForTests(createStoreMissingFile("img-gone"));
      const uploadedFileNames: string[] = [];

      const result = await prepareImageAttachmentsForSend({
        client: createUploadClient(uploadedFileNames),
        images: [createAttachment({ id: "img-gone", fileName: "gone.png" })],
      });

      expect(uploadedFileNames).toEqual([]);
      expect(result).toEqual({});
    });
  });
});
