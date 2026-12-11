import { describe, expect, it } from "vitest";
import type { AttachmentMetadata } from "@/attachments/types";
import { createWorkspaceFileCache, type WorkspaceFileCacheStorage } from "./workspace-file-cache";

function createMemoryStorage(): WorkspaceFileCacheStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    async getItem(key) {
      return data.get(key) ?? null;
    },
    async setItem(key, value) {
      data.set(key, value);
    },
  };
}

function makeAttachment(id: string): AttachmentMetadata {
  return {
    id,
    mimeType: "image/png",
    storageType: "desktop-file",
    storageKey: `/managed/${id}.png`,
    fileName: `${id}.png`,
    byteSize: 64,
    createdAt: 1_000,
  };
}

describe("workspace file cache", () => {
  it("persists and restores entries across cache restarts", async () => {
    const storage = createMemoryStorage();
    const first = createWorkspaceFileCache({ storage, persistDelayMs: 0 });
    await first.set({
      serverId: "srv-1",
      cwd: "/repo",
      path: "shots/scene.png",
      revision: "rev-1",
      attachment: makeAttachment("att_1"),
      size: 64,
      mimeType: "image/png",
      width: 1024,
      height: 768,
    });
    await first.rememberProtectedAttachmentId("daemon-upload-srv-1-up-1");
    await first.flush();

    const restored = createWorkspaceFileCache({ storage, persistDelayMs: 0 });
    await expect(
      restored.get({ serverId: "srv-1", cwd: "/repo", path: "shots/scene.png" }),
    ).resolves.toMatchObject({
      revision: "rev-1",
      attachment: { id: "att_1" },
      width: 1024,
      height: 768,
    });
    await expect(restored.collectProtectedAttachmentIds()).resolves.toEqual(
      new Set(["att_1", "daemon-upload-srv-1-up-1"]),
    );
  });

  it("evicts least recently used entries past maxEntries", async () => {
    const storage = createMemoryStorage();
    const cache = createWorkspaceFileCache({
      storage,
      maxEntries: 2,
      maxUploadIds: 2,
      persistDelayMs: 0,
    });
    await cache.set({
      serverId: "srv-1",
      cwd: "/repo",
      path: "a.png",
      revision: "rev-a",
      attachment: makeAttachment("att_a"),
      size: 64,
      mimeType: "image/png",
    });
    await cache.set({
      serverId: "srv-1",
      cwd: "/repo",
      path: "b.png",
      revision: "rev-b",
      attachment: makeAttachment("att_b"),
      size: 64,
      mimeType: "image/png",
    });
    // Touch a.png so b.png becomes the LRU entry.
    await expect(
      cache.get({ serverId: "srv-1", cwd: "/repo", path: "a.png" }),
    ).resolves.not.toBeNull();
    await cache.set({
      serverId: "srv-1",
      cwd: "/repo",
      path: "c.png",
      revision: "rev-c",
      attachment: makeAttachment("att_c"),
      size: 64,
      mimeType: "image/png",
    });

    await expect(
      cache.get({ serverId: "srv-1", cwd: "/repo", path: "a.png" }),
    ).resolves.not.toBeNull();
    await expect(cache.get({ serverId: "srv-1", cwd: "/repo", path: "b.png" })).resolves.toBeNull();
    await expect(
      cache.get({ serverId: "srv-1", cwd: "/repo", path: "c.png" }),
    ).resolves.not.toBeNull();
  });

  it("ignores corrupt persisted payloads instead of crashing", async () => {
    const storage = createMemoryStorage();
    storage.data.set("@paseo:workspace-file-cache:v1", "{not-valid-json");
    const cache = createWorkspaceFileCache({ storage, persistDelayMs: 0 });
    await expect(cache.get({ serverId: "srv-1", cwd: "/repo", path: "a.png" })).resolves.toBeNull();
  });
});
