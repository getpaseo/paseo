// @vitest-environment jsdom
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileReadResult } from "@getpaseo/client/internal/daemon-client";
import { __setAttachmentStoreForTests } from "@/attachments/store";
import type { AttachmentStore } from "@/attachments/types";
import { useDaemonUploadedImage } from "./use-daemon-uploaded-image";

function createMemoryStore(): AttachmentStore {
  const records = new Map<
    string,
    { bytes: Uint8Array; mimeType: string; fileName: string | null; createdAt: number }
  >();
  return {
    storageType: "web-indexeddb",
    async save(input) {
      const id = input.id ?? "saved";
      const bytes = input.source.kind === "bytes" ? input.source.bytes : new Uint8Array();
      const mimeType = input.mimeType ?? "image/png";
      const fileName = input.fileName ?? null;
      const createdAt = 1;
      records.set(id, { bytes, mimeType, fileName, createdAt });
      return {
        id,
        mimeType,
        storageType: "web-indexeddb",
        storageKey: id,
        fileName,
        byteSize: bytes.byteLength,
        createdAt,
      };
    },
    async find(input) {
      const entry = records.get(input.storageKey ?? input.id);
      if (!entry) return null;
      return {
        id: input.id,
        mimeType: entry.mimeType,
        storageType: "web-indexeddb",
        storageKey: input.id,
        fileName: entry.fileName,
        byteSize: entry.bytes.byteLength,
        createdAt: entry.createdAt,
      };
    },
    async encodeBase64() {
      return "";
    },
    async readBytes({ attachment }) {
      return records.get(attachment.id)?.bytes ?? new Uint8Array();
    },
    async resolvePreviewUrl({ attachment }) {
      return `blob:${attachment.id}`;
    },
    async delete({ attachment }) {
      records.delete(attachment.id);
    },
    async garbageCollect() {},
  };
}

describe("useDaemonUploadedImage", () => {
  beforeEach(() => {
    __setAttachmentStoreForTests(createMemoryStore());
  });

  afterEach(() => {
    cleanup();
    __setAttachmentStoreForTests(null);
  });

  it("loads an uploaded image from the daemon via readFile and persists local AttachmentMetadata", async () => {
    const readFile = vi.fn(
      async (cwd: string, path: string): Promise<FileReadResult> => ({
        kind: "image",
        path,
        mime: "image/jpeg",
        size: 4,
        modifiedAt: "2026-11-28T00:00:00.000Z",
        bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      }),
    );

    const { result } = renderHook(() =>
      useDaemonUploadedImage({
        image: {
          storageType: "daemon-upload",
          id: "upload_reload_1",
          fileName: "photo.jpg",
          mimeType: "image/jpeg",
          size: 4,
          path: "/home/user/.paseo/uploads/upload_reload_1/photo.jpg",
        },
        client: { readFile },
        serverId: "srv-1",
      }),
    );

    await waitFor(() => {
      expect(result.current).not.toBeNull();
    });
    expect(readFile).toHaveBeenCalledWith(
      "/",
      "/home/user/.paseo/uploads/upload_reload_1/photo.jpg",
    );
    expect(result.current).toMatchObject({
      mimeType: "image/jpeg",
      fileName: "photo.jpg",
      byteSize: 4,
      storageType: "web-indexeddb",
    });
  });

  it("reuses persisted daemon upload from local AttachmentStore without calling readFile", async () => {
    const store = createMemoryStore();
    __setAttachmentStoreForTests(store);
    await store.save({
      id: "daemon-upload-srv-local-upload_cached_1",
      mimeType: "image/png",
      fileName: "cached.png",
      source: { kind: "bytes", bytes: new Uint8Array([1, 2, 3, 4, 5, 6]) },
    });

    const readFile = vi.fn(
      async (cwd: string, path: string): Promise<FileReadResult> => ({
        kind: "image",
        path,
        mime: "image/png",
        size: 6,
        modifiedAt: "2026-11-28T00:00:00.000Z",
        bytes: new Uint8Array([1, 2, 3, 4, 5, 6]),
      }),
    );

    const { result } = renderHook(() =>
      useDaemonUploadedImage({
        image: {
          storageType: "daemon-upload",
          id: "upload_cached_1",
          fileName: "cached.png",
          mimeType: "image/png",
          size: 6,
          path: "/home/user/.paseo/uploads/upload_cached_1/cached.png",
        },
        client: { readFile },
        serverId: "srv-local",
      }),
    );

    await waitFor(() => {
      expect(result.current).not.toBeNull();
    });
    expect(readFile).not.toHaveBeenCalled();
    expect(result.current).toMatchObject({
      id: "daemon-upload-srv-local-upload_cached_1",
      byteSize: 6,
      fileName: "cached.png",
    });
  });

  it("re-downloads daemon upload if persisted local attachment size does not match", async () => {
    const store = createMemoryStore();
    __setAttachmentStoreForTests(store);
    await store.save({
      id: "daemon-upload-srv-local-upload_stale_1",
      mimeType: "image/png",
      fileName: "stale.png",
      source: { kind: "bytes", bytes: new Uint8Array([1, 2]) },
    });

    const readFile = vi.fn(
      async (cwd: string, path: string): Promise<FileReadResult> => ({
        kind: "image",
        path,
        mime: "image/png",
        size: 5,
        modifiedAt: "2026-11-28T00:00:00.000Z",
        bytes: new Uint8Array([1, 2, 3, 4, 5]),
      }),
    );

    const { result } = renderHook(() =>
      useDaemonUploadedImage({
        image: {
          storageType: "daemon-upload",
          id: "upload_stale_1",
          fileName: "stale.png",
          mimeType: "image/png",
          size: 5,
          path: "/home/user/.paseo/uploads/upload_stale_1/stale.png",
        },
        client: { readFile },
        serverId: "srv-local",
      }),
    );

    await waitFor(() => {
      expect(result.current?.byteSize).toBe(5);
    });
    expect(readFile).toHaveBeenCalledTimes(1);
  });
});
