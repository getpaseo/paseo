import { describe, expect, it } from "vitest";
import { createLocalFileAttachmentStore } from "@/attachments/local-file-attachment-store";
import { createTestAttachmentFileSystem } from "@/attachments/test-attachment-file-system";
import {
  createWorkspaceFileCache,
  type WorkspaceFileCacheStorage,
} from "@/attachments/workspace-file-cache";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createDaemonFileSession } from "./daemon-session";
import { FileHandle } from "./handle";

function makeMinimalPng(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(45);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13, false);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  bytes.set([0x49, 0x45, 0x4e, 0x44], 37);
  return bytes;
}

describe("createDaemonFileSession conditional file cache", () => {
  it("reuses cached local image bytes on notModified when ImagePanel remounts after disposal", async () => {
    const storageData = new Map<string, string>();
    const storage: WorkspaceFileCacheStorage = {
      async getItem(key) {
        return storageData.get(key) ?? null;
      },
      async setItem(key, value) {
        storageData.set(key, value);
      },
    };
    const fileCache = createWorkspaceFileCache({ storage, persistDelayMs: 0 });
    const fileSystem = createTestAttachmentFileSystem();
    const store = createLocalFileAttachmentStore({
      storageType: "native-file",
      baseDirectoryName: "preview-assets",
      fileSystem,
      resolvePreviewUrl: async (attachment) => `file://${attachment.storageKey}`,
    });

    const imageBytes = makeMinimalPng(120, 80);
    let currentRevision = "rev-panel-1";
    const conditionalCalls: Array<{ cwd: string; path: string; ifRevision?: string }> = [];
    const fullTransfers: string[] = [];

    const fakeClient = {
      async readFile(cwd: string, path: string) {
        fullTransfers.push(path);
        return {
          kind: "image" as const,
          path,
          mime: "image/png",
          size: imageBytes.byteLength,
          modifiedAt: "2026-12-10T00:00:00.000Z",
          revision: currentRevision,
          bytes: imageBytes,
        };
      },
      async readFileConditional(cwd: string, path: string, options?: { ifRevision?: string }) {
        conditionalCalls.push({ cwd, path, ifRevision: options?.ifRevision });
        if (options?.ifRevision === currentRevision) {
          return {
            status: "not_modified" as const,
            path,
            mime: "image/png",
            size: imageBytes.byteLength,
            kind: "image" as const,
            modifiedAt: "2026-12-10T00:00:00.000Z",
            revision: currentRevision,
          };
        }
        fullTransfers.push(path);
        return {
          status: "modified" as const,
          kind: "image" as const,
          path,
          mime: "image/png",
          size: imageBytes.byteLength,
          modifiedAt: "2026-12-10T00:00:00.000Z",
          revision: currentRevision,
          bytes: imageBytes,
        };
      },
    } as unknown as DaemonClient;

    const features = { workspaceFileEditing: true, fileByteWrites: true };
    const sessionOptions = {
      serverId: "srv-panel",
      fileCache,
      findAttachment: (input: Parameters<NonNullable<typeof store.find>>[0]) => store.find!(input),
      readAttachmentBytes: (attachment: Parameters<typeof store.readBytes>[0]["attachment"]) =>
        store.readBytes({ attachment }),
      persistAttachment: (input: {
        id?: string;
        bytes: Uint8Array;
        mimeType?: string;
        fileName?: string | null;
      }) =>
        store.save({
          id: input.id,
          mimeType: input.mimeType,
          fileName: input.fileName,
          source: { kind: "bytes", bytes: input.bytes },
        }),
      resolvePreviewUrl: (
        attachment: Parameters<typeof store.resolvePreviewUrl>[0]["attachment"],
      ) => store.resolvePreviewUrl({ attachment }),
      releasePreviewUrl: async () => undefined,
      retainAttachment: () => () => undefined,
    };

    const session1 = createDaemonFileSession(fakeClient, features, sessionOptions);
    const handle1 = new FileHandle(
      session1,
      { cwd: "/synthetic/repo", path: "shots/panel.png" },
      "/synthetic/repo/shots/panel.png",
    );
    const url1 = await handle1.file.url();
    expect(url1).toMatch(/^file:\/\//);
    expect(fullTransfers).toHaveLength(1);
    await expect(
      fileCache.get({ serverId: "srv-panel", cwd: "/synthetic/repo", path: "shots/panel.png" }),
    ).resolves.toMatchObject({ width: 120, height: 80 });
    handle1.dispose();

    // User opened >3 tabs and returned to panel.png -> new FileHandle created
    const session2 = createDaemonFileSession(fakeClient, features, sessionOptions);
    const handle2 = new FileHandle(
      session2,
      { cwd: "/synthetic/repo", path: "shots/panel.png" },
      "/synthetic/repo/shots/panel.png",
    );
    const url2 = await handle2.file.url();
    expect(url2).toBe(url1);
    expect(fullTransfers).toHaveLength(1); // ZERO binary bytes transferred on return!
    expect(conditionalCalls).toEqual([
      { cwd: "/synthetic/repo", path: "shots/panel.png", ifRevision: undefined },
      { cwd: "/synthetic/repo", path: "shots/panel.png", ifRevision: "rev-panel-1" },
    ]);
    handle2.dispose();
  });
});
