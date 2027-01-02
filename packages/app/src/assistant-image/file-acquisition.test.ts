import { describe, expect, it, vi } from "vitest";
import { collectRetainedAttachmentIds } from "@/attachments/gc-retention";
import { createLocalFileAttachmentStore } from "@/attachments/local-file-attachment-store";
import { createTestAttachmentFileSystem } from "@/attachments/test-attachment-file-system";
import type { AttachmentMetadata } from "@/attachments/types";
import {
  createWorkspaceFileCache,
  type WorkspaceFileCacheStorage,
} from "@/attachments/workspace-file-cache";
import {
  createAssistantImageFileAcquisition,
  createWorkspaceImageReadCoordinator,
  type AssistantImageFileAcquisitionPort,
} from "./file-acquisition";

function makeMinimalPng(width: number, height: number, fillByte = 0): Uint8Array {
  const bytes = new Uint8Array(45).fill(fillByte);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13, false);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  bytes.set([0x49, 0x45, 0x4e, 0x44], 37);
  return bytes;
}

class MemoryFileAcquisitionPort implements AssistantImageFileAcquisitionPort {
  readonly reads: Array<{ cwd: string; path: string }> = [];
  readonly persistedIds: string[] = [];
  bytes: Uint8Array = new Uint8Array([1, 2, 3, 4]);
  modifiedAt = "1";
  readHook: ((cwd: string, path: string) => Promise<void>) | null = null;

  async readFileConditional(cwd: string, path: string, _options?: { ifRevision?: string }) {
    this.reads.push({ cwd, path });
    const bytes = this.bytes;
    const modifiedAt = this.modifiedAt;
    if (this.readHook) {
      await this.readHook(cwd, path);
    }
    return {
      status: "modified" as const,
      kind: "image" as const,
      path,
      mime: "image/png",
      size: bytes.byteLength,
      modifiedAt,
      bytes,
    };
  }

  async persist(input: { id: string; mimeType: string; fileName: string | null }) {
    this.persistedIds.push(input.id);
    return {
      id: input.id,
      mimeType: input.mimeType,
      storageType: "web-indexeddb" as const,
      storageKey: input.id,
      fileName: input.fileName,
      byteSize: this.bytes.byteLength,
      createdAt: 1,
    } satisfies AttachmentMetadata;
  }
}

describe("assistant image file acquisition", () => {
  it("recreates the same acquisition with a live port after reconnect", async () => {
    const coordinator = createWorkspaceImageReadCoordinator();
    const common = {
      resolution: { kind: "file_rpc" as const, cwd: "/workspace", path: "reconnect.png" },
      serverId: "server",
      occurrenceKey: "agent:message:reconnect-image",
      unavailableMessage: "Image unavailable",
      coordinator,
    };
    const disconnected = createAssistantImageFileAcquisition({ ...common, port: null });
    const connectedPort = new MemoryFileAcquisitionPort();
    const connected = createAssistantImageFileAcquisition({ ...common, port: connectedPort });

    expect(disconnected?.key).toBe(connected?.key);
    await expect(disconnected?.locate()).rejects.toThrow("Image unavailable");
    await expect(connected?.locate()).resolves.toMatchObject({
      attachment: { mimeType: "image/png" },
      preDecoded: false,
    });
    expect(connectedPort.reads).toEqual([{ cwd: "/workspace", path: "reconnect.png" }]);
  });

  it("coalesces concurrent in-flight reads for the same host file across occurrences", async () => {
    const coordinator = createWorkspaceImageReadCoordinator();
    const port = new MemoryFileAcquisitionPort();
    port.bytes = makeMinimalPng(1024, 1024);
    let releaseRead!: () => void;
    port.readHook = () =>
      new Promise<void>((resolve) => {
        releaseRead = resolve;
      });

    const first = createAssistantImageFileAcquisition({
      port,
      resolution: { kind: "file_rpc", cwd: "/srv/game", path: "scene.png" },
      serverId: "srv_1",
      occurrenceKey: "agent:msg-1",
      unavailableMessage: "Image unavailable",
      coordinator,
    })!;
    const second = createAssistantImageFileAcquisition({
      port,
      resolution: { kind: "file_rpc", cwd: "/srv/game", path: "scene.png" },
      serverId: "srv_1",
      occurrenceKey: "agent:msg-2",
      unavailableMessage: "Image unavailable",
      coordinator,
    })!;

    const p1 = first.locate();
    const p2 = second.locate();
    await vi.waitFor(() => {
      expect(releaseRead).toBeTypeOf("function");
    });
    releaseRead();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(port.reads).toHaveLength(1);
    expect(r1.attachment.id).toBe(r2.attachment.id);
    expect(r1.preDecoded).toBe(true);
  });

  it("reuses snapshots for older completed history messages while reading fresh for newer replies", async () => {
    const coordinator = createWorkspaceImageReadCoordinator();
    const port = new MemoryFileAcquisitionPort();
    port.bytes = makeMinimalPng(512, 512, 1);

    const recentHistory = createAssistantImageFileAcquisition({
      port,
      resolution: { kind: "file_rpc", cwd: "/srv/game", path: "chart.png" },
      serverId: "srv_1",
      occurrenceKey: "agent:msg-2",
      itemTimestampMs: 1_500,
      unavailableMessage: "Image unavailable",
      coordinator,
    })!;
    const olderHistory = createAssistantImageFileAcquisition({
      port,
      resolution: { kind: "file_rpc", cwd: "/srv/game", path: "chart.png" },
      serverId: "srv_1",
      occurrenceKey: "agent:msg-1",
      itemTimestampMs: 1_000,
      unavailableMessage: "Image unavailable",
      coordinator,
    })!;

    const firstResult = await recentHistory.locate();
    const reusedResult = await olderHistory.locate();
    expect(port.reads).toHaveLength(1);
    expect(reusedResult.attachment.id).toBe(firstResult.attachment.id);

    // Later reply after the file is rewritten on disk must read fresh and produce a new preview ID.
    port.bytes = makeMinimalPng(512, 512, 2);
    port.modifiedAt = "2";
    const newerReply = createAssistantImageFileAcquisition({
      port,
      resolution: { kind: "file_rpc", cwd: "/srv/game", path: "chart.png" },
      serverId: "srv_1",
      occurrenceKey: "agent:msg-3",
      itemTimestampMs: 2_000,
      unavailableMessage: "Image unavailable",
      coordinator,
    })!;
    const freshResult = await newerReply.locate();
    expect(port.reads).toHaveLength(2);
    expect(freshResult.attachment.id).not.toBe(firstResult.attachment.id);
  });

  it("does not share an older in-flight read with a newer reply after a file rewrite", async () => {
    const coordinator = createWorkspaceImageReadCoordinator();
    const port = new MemoryFileAcquisitionPort();
    port.bytes = makeMinimalPng(256, 256, 1);
    const resolvers: Array<() => void> = [];
    port.readHook = () =>
      new Promise<void>((resolve) => {
        resolvers.push(resolve);
      });

    const olderTurn = createAssistantImageFileAcquisition({
      port,
      resolution: { kind: "file_rpc", cwd: "/srv/game", path: "chart.png" },
      serverId: "srv_1",
      occurrenceKey: "agent:msg-1",
      itemTimestampMs: 1_000,
      unavailableMessage: "Image unavailable",
      coordinator,
    })!;
    const olderPromise = olderTurn.locate();
    await vi.waitFor(() => {
      expect(resolvers).toHaveLength(1);
    });

    // File is rewritten on disk while the older turn's read is still in flight.
    port.bytes = makeMinimalPng(256, 256, 2);
    port.modifiedAt = "2";
    const newerTurn = createAssistantImageFileAcquisition({
      port,
      resolution: { kind: "file_rpc", cwd: "/srv/game", path: "chart.png" },
      serverId: "srv_1",
      occurrenceKey: "agent:msg-2",
      itemTimestampMs: 2_000,
      unavailableMessage: "Image unavailable",
      coordinator,
    })!;
    const newerPromise = newerTurn.locate();
    await vi.waitFor(() => {
      expect(resolvers).toHaveLength(2);
    });

    // Resolve newer turn BEFORE older turn to verify out-of-order completion also preserves newer snapshot.
    resolvers[1]!();
    const newerResult = await newerPromise;
    resolvers[0]!();
    const olderResult = await olderPromise;

    expect(port.reads).toHaveLength(2);
    expect(newerResult.attachment.id).not.toBe(olderResult.attachment.id);

    // A subsequent history read older than msg-2 should reuse msg-2's snapshot, not msg-1's.
    const middleTurn = createAssistantImageFileAcquisition({
      port,
      resolution: { kind: "file_rpc", cwd: "/srv/game", path: "chart.png" },
      serverId: "srv_1",
      occurrenceKey: "agent:msg-1b",
      itemTimestampMs: 1_500,
      unavailableMessage: "Image unavailable",
      coordinator,
    })!;
    const middleResult = await middleTurn.locate();
    expect(port.reads).toHaveLength(2);
    expect(middleResult.attachment.id).toBe(newerResult.attachment.id);
    coordinator.clear();
  });

  it("bounds concurrent readFile calls per host even when new requests arrive during yield", async () => {
    const yieldResolvers: Array<() => void> = [];
    const coordinator = createWorkspaceImageReadCoordinator({
      maxConcurrentPerHost: 2,
      yieldTurn: () =>
        new Promise<void>((resolve) => {
          yieldResolvers.push(resolve);
        }),
    });
    const port = new MemoryFileAcquisitionPort();
    let active = 0;
    let maxObserved = 0;
    const readResolvers: Array<() => void> = [];
    port.readHook = () => {
      active += 1;
      maxObserved = Math.max(maxObserved, active);
      return new Promise<void>((resolve) => {
        readResolvers.push(() => {
          active -= 1;
          resolve();
        });
      });
    };

    const startRead = (file: string) =>
      createAssistantImageFileAcquisition({
        port,
        resolution: { kind: "file_rpc", cwd: "/srv/game", path: file },
        serverId: "srv_1",
        occurrenceKey: `agent:${file}`,
        unavailableMessage: "Image unavailable",
        coordinator,
      })!.locate();

    const pA = startRead("a.png");
    const pB = startRead("b.png");
    const pC = startRead("c.png");
    await vi.waitFor(() => {
      expect(readResolvers).toHaveLength(2);
    });
    expect(maxObserved).toBe(2);

    // Finish a.png so c.png is handed the reserved slot across yieldTurn.
    readResolvers.shift()!();
    await pA;
    await vi.waitFor(() => {
      expect(yieldResolvers).toHaveLength(1);
    });

    // A new request arriving while c.png is yielding must queue instead of exceeding the cap.
    const pD = startRead("d.png");
    expect(readResolvers).toHaveLength(1);
    expect(maxObserved).toBe(2);

    // Release yield for c.png, then finish b.png -> yield for d.png -> finish c.png and d.png.
    yieldResolvers.shift()!();
    await vi.waitFor(() => {
      expect(readResolvers).toHaveLength(2);
    });
    expect(maxObserved).toBe(2);

    readResolvers.shift()!();
    await pB;
    yieldResolvers.shift()!();
    await vi.waitFor(() => {
      expect(readResolvers).toHaveLength(2);
    });

    readResolvers.shift()!();
    readResolvers.shift()!();
    await Promise.all([pC, pD]);

    expect(port.reads).toHaveLength(4);
    expect(maxObserved).toBe(2);
  });

  it("retains cached snapshot attachments across GC and releases them on eviction or clear", async () => {
    const fileSystem = createTestAttachmentFileSystem();
    const store = createLocalFileAttachmentStore({
      storageType: "native-file",
      baseDirectoryName: "preview-assets",
      fileSystem,
      resolvePreviewUrl: async (attachment) => `file://${attachment.storageKey}`,
    });
    const coordinator = createWorkspaceImageReadCoordinator({ snapshotCapacity: 1 });
    const reads: string[] = [];
    const bytesByPath: Record<string, Uint8Array> = {
      "scene-a.png": makeMinimalPng(256, 256, 1),
      "scene-b.png": makeMinimalPng(256, 256, 2),
    };
    const port: AssistantImageFileAcquisitionPort = {
      async readFileConditional(_cwd, path) {
        reads.push(path);
        const bytes = bytesByPath[path]!;
        return {
          status: "modified",
          kind: "image",
          path,
          mime: "image/png",
          size: bytes.byteLength,
          modifiedAt: "1",
          bytes,
        };
      },
      async persist(input) {
        return await store.save({
          id: input.id,
          mimeType: input.mimeType,
          fileName: input.fileName,
          source: { kind: "bytes", bytes: input.bytes },
        });
      },
    };

    try {
      const recentA = createAssistantImageFileAcquisition({
        port,
        resolution: { kind: "file_rpc", cwd: "/srv/game", path: "scene-a.png" },
        serverId: "srv_1",
        occurrenceKey: "agent:msg-2",
        itemTimestampMs: 2_000,
        unavailableMessage: "Image unavailable",
        coordinator,
      })!;
      const olderA = createAssistantImageFileAcquisition({
        port,
        resolution: { kind: "file_rpc", cwd: "/srv/game", path: "scene-a.png" },
        serverId: "srv_1",
        occurrenceKey: "agent:msg-1",
        itemTimestampMs: 1_000,
        unavailableMessage: "Image unavailable",
        coordinator,
      })!;

      const first = await recentA.locate();
      // Run attachment GC with no external references: snapshot retention must keep the file alive.
      await store.garbageCollect({ referencedIds: collectRetainedAttachmentIds() });
      expect(fileSystem.files.has(`file://${first.attachment.storageKey}`)).toBe(true);

      // Older turn reuses the retained snapshot and can still read the live attachment bytes.
      const reused = await olderA.locate();
      expect(reads).toEqual(["scene-a.png"]);
      expect(reused.attachment.id).toBe(first.attachment.id);
      await expect(store.readBytes({ attachment: reused.attachment })).resolves.toEqual(
        bytesByPath["scene-a.png"],
      );

      // Acquiring scene-b evicts scene-a (snapshotCapacity = 1), releasing its GC retention.
      const recentB = createAssistantImageFileAcquisition({
        port,
        resolution: { kind: "file_rpc", cwd: "/srv/game", path: "scene-b.png" },
        serverId: "srv_1",
        occurrenceKey: "agent:msg-3",
        itemTimestampMs: 3_000,
        unavailableMessage: "Image unavailable",
        coordinator,
      })!;
      const second = await recentB.locate();
      await store.garbageCollect({ referencedIds: collectRetainedAttachmentIds() });
      expect(fileSystem.files.has(`file://${first.attachment.storageKey}`)).toBe(false);
      expect(fileSystem.files.has(`file://${second.attachment.storageKey}`)).toBe(true);

      // Scrolling back to scene-a after eviction re-reads fresh from host and restores the file.
      const recovered = await olderA.locate();
      expect(reads).toEqual(["scene-a.png", "scene-b.png", "scene-a.png"]);
      await expect(store.readBytes({ attachment: recovered.attachment })).resolves.toEqual(
        bytesByPath["scene-a.png"],
      );
    } finally {
      coordinator.clear();
      await store.garbageCollect({ referencedIds: collectRetainedAttachmentIds() });
      expect(fileSystem.files.size).toBe(0);
    }
  });

  it("reuses snapshots on equal-timestamp occurrences and post-eviction remounts", async () => {
    const coordinator = createWorkspaceImageReadCoordinator();
    const port = new MemoryFileAcquisitionPort();
    port.bytes = makeMinimalPng(256, 256, 7);

    const first = createAssistantImageFileAcquisition({
      port,
      resolution: { kind: "file_rpc", cwd: "/synthetic/repo", path: "shots/equal.png" },
      serverId: "srv_1",
      occurrenceKey: "agent-1:msg-1",
      itemTimestampMs: 5_000,
      unavailableMessage: "Image unavailable",
      coordinator,
    })!;
    const sameTurnOtherAgent = createAssistantImageFileAcquisition({
      port,
      resolution: { kind: "file_rpc", cwd: "/synthetic/repo", path: "shots/equal.png" },
      serverId: "srv_1",
      occurrenceKey: "agent-2:msg-1",
      itemTimestampMs: 5_000,
      unavailableMessage: "Image unavailable",
      coordinator,
    })!;

    const firstResult = await first.locate();
    const secondResult = await first.locate();
    const thirdResult = await sameTurnOtherAgent.locate();

    expect(port.reads).toHaveLength(1);
    expect(secondResult.attachment.id).toBe(firstResult.attachment.id);
    expect(thirdResult.attachment.id).toBe(firstResult.attachment.id);
  });

  it("seeds snapshots when a live-streamed acquisition completes so older history hits cache", async () => {
    const coordinator = createWorkspaceImageReadCoordinator();
    const port = new MemoryFileAcquisitionPort();
    port.bytes = makeMinimalPng(256, 256, 9);

    const live = createAssistantImageFileAcquisition({
      port,
      resolution: { kind: "file_rpc", cwd: "/synthetic/repo", path: "shots/live.png" },
      serverId: "srv_1",
      occurrenceKey: "agent-1:msg-live",
      itemTimestampMs: undefined,
      unavailableMessage: "Image unavailable",
      coordinator,
    })!;

    const liveResult = await live.locate();
    expect(port.reads).toHaveLength(1);

    live.seedSnapshot?.(liveResult, 10_000);

    const older = createAssistantImageFileAcquisition({
      port,
      resolution: { kind: "file_rpc", cwd: "/synthetic/repo", path: "shots/live.png" },
      serverId: "srv_1",
      occurrenceKey: "agent-1:msg-older",
      itemTimestampMs: 5_000,
      unavailableMessage: "Image unavailable",
      coordinator,
    })!;
    const olderResult = await older.locate();

    expect(port.reads).toHaveLength(1);
    expect(olderResult.attachment.id).toBe(liveResult.attachment.id);
  });

  it("does not let late live-stream snapshot seeding replace a newer file read", async () => {
    const coordinator = createWorkspaceImageReadCoordinator();
    const port = new MemoryFileAcquisitionPort();
    const v1 = makeMinimalPng(256, 256, 1);
    const v2 = makeMinimalPng(256, 256, 2);
    port.bytes = v1;

    const live = createAssistantImageFileAcquisition({
      port,
      resolution: { kind: "file_rpc", cwd: "/synthetic/repo", path: "shots/race.png" },
      serverId: "srv_1",
      occurrenceKey: "agent-1:msg-live",
      itemTimestampMs: undefined,
      unavailableMessage: "Image unavailable",
      coordinator,
    })!;
    const liveResult = await live.locate();

    // Rewrite occurs on disk and a newer message reads v2 at t=2_000 before live completes at t=2_500.
    port.bytes = v2;
    port.modifiedAt = "2";
    const newer = createAssistantImageFileAcquisition({
      port,
      resolution: { kind: "file_rpc", cwd: "/synthetic/repo", path: "shots/race.png" },
      serverId: "srv_1",
      occurrenceKey: "agent-1:msg-newer",
      itemTimestampMs: 2_000,
      unavailableMessage: "Image unavailable",
      coordinator,
    })!;
    const newerResult = await newer.locate();
    expect(newerResult.attachment.id).not.toBe(liveResult.attachment.id);

    // Late completion of the earlier live read must not clobber v2 in snapshots.
    live.seedSnapshot?.(liveResult, 2_500);

    const history = createAssistantImageFileAcquisition({
      port,
      resolution: { kind: "file_rpc", cwd: "/synthetic/repo", path: "shots/race.png" },
      serverId: "srv_1",
      occurrenceKey: "agent-1:msg-history",
      itemTimestampMs: 1_500,
      unavailableMessage: "Image unavailable",
      coordinator,
    })!;
    const historyResult = await history.locate();

    expect(historyResult.attachment.id).toBe(newerResult.attachment.id);
  });

  it("validates unchanged files via ifRevision/notModified and falls back to full read if local file is missing", async () => {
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

    const pngV1 = makeMinimalPng(800, 600, 3);
    const pngV2 = makeMinimalPng(800, 600, 4);
    let currentBytes = pngV1;
    let currentRevision = "rev-v1";
    const conditionalCalls: Array<{ path: string; ifRevision?: string }> = [];
    const fullPayloadsTransferred: string[] = [];

    const port: AssistantImageFileAcquisitionPort = {
      async readFileConditional(_cwd, path, options) {
        conditionalCalls.push({ path, ifRevision: options?.ifRevision });
        if (options?.ifRevision && options.ifRevision === currentRevision) {
          return {
            status: "not_modified",
            path,
            mime: "image/png",
            size: currentBytes.byteLength,
            kind: "image",
            modifiedAt: "2026-12-10T00:00:00.000Z",
            revision: currentRevision,
          };
        }
        fullPayloadsTransferred.push(path);
        return {
          status: "modified",
          kind: "image",
          path,
          mime: "image/png",
          size: currentBytes.byteLength,
          modifiedAt: "2026-12-10T00:00:00.000Z",
          revision: currentRevision,
          bytes: currentBytes,
        };
      },
      async findAttachment(input) {
        return (await store.find?.(input)) ?? null;
      },
      async persist(input) {
        return await store.save({
          id: input.id,
          mimeType: input.mimeType,
          fileName: input.fileName,
          source: { kind: "bytes", bytes: input.bytes },
        });
      },
    };

    const coordinator1 = createWorkspaceImageReadCoordinator();
    const turn1 = createAssistantImageFileAcquisition({
      port,
      resolution: { kind: "file_rpc", cwd: "/synthetic/repo", path: "shots/mockup.png" },
      serverId: "srv_1",
      occurrenceKey: "agent-1:msg-1",
      itemTimestampMs: 1_000,
      unavailableMessage: "Image unavailable",
      coordinator: coordinator1,
      fileCache,
    })!;
    const res1 = await turn1.locate();
    expect(fullPayloadsTransferred).toHaveLength(1);
    await fileCache.flush();

    // Simulate newer turn (t=2000) and app reload (fresh coordinator + restored persistent cache):
    const coordinator2 = createWorkspaceImageReadCoordinator();
    const restoredCache = createWorkspaceFileCache({ storage, persistDelayMs: 0 });
    const turn2 = createAssistantImageFileAcquisition({
      port,
      resolution: { kind: "file_rpc", cwd: "/synthetic/repo", path: "shots/mockup.png" },
      serverId: "srv_1",
      occurrenceKey: "agent-1:msg-2",
      itemTimestampMs: 2_000,
      unavailableMessage: "Image unavailable",
      coordinator: coordinator2,
      fileCache: restoredCache,
    })!;
    const res2 = await turn2.locate();
    expect(conditionalCalls).toEqual([
      { path: "shots/mockup.png", ifRevision: undefined },
      { path: "shots/mockup.png", ifRevision: "rev-v1" },
    ]);
    expect(fullPayloadsTransferred).toHaveLength(1);
    expect(res2.attachment.id).toBe(res1.attachment.id);
    expect(res2.preDecoded).toBe(true);

    // Delete local attachment file -> must fall back to unconditional full read without trusting notModified!
    await store.delete({ attachment: res2.attachment });
    const coordinator3 = createWorkspaceImageReadCoordinator();
    const turn3 = createAssistantImageFileAcquisition({
      port,
      resolution: { kind: "file_rpc", cwd: "/synthetic/repo", path: "shots/mockup.png" },
      serverId: "srv_1",
      occurrenceKey: "agent-2:msg-1",
      itemTimestampMs: 3_000,
      unavailableMessage: "Image unavailable",
      coordinator: coordinator3,
      fileCache: restoredCache,
    })!;
    const res3 = await turn3.locate();
    expect(fullPayloadsTransferred).toHaveLength(2);
    expect(conditionalCalls).toHaveLength(3);
    expect(conditionalCalls[2]).toEqual({ path: "shots/mockup.png", ifRevision: undefined });
    expect(res3.attachment.id).toBe(res1.attachment.id);

    // Modify file on server -> ifRevision misses -> downloads new bytes and updates revision!
    currentBytes = pngV2;
    currentRevision = "rev-v2";
    const coordinator4 = createWorkspaceImageReadCoordinator();
    const turn4 = createAssistantImageFileAcquisition({
      port,
      resolution: { kind: "file_rpc", cwd: "/synthetic/repo", path: "shots/mockup.png" },
      serverId: "srv_1",
      occurrenceKey: "agent-1:msg-4",
      itemTimestampMs: 4_000,
      unavailableMessage: "Image unavailable",
      coordinator: coordinator4,
      fileCache: restoredCache,
    })!;
    const res4 = await turn4.locate();
    expect(fullPayloadsTransferred).toHaveLength(3);
    expect(conditionalCalls[3]).toEqual({ path: "shots/mockup.png", ifRevision: "rev-v1" });
    expect(res4.attachment.id).not.toBe(res1.attachment.id);
  });

  it("rejects non-raster MIME types when rasterOnly is enabled and exposes parsed dimensions", async () => {
    const coordinator = createWorkspaceImageReadCoordinator();
    const pngBytes = makeMinimalPng(320, 180, 3);
    const rasterPort: AssistantImageFileAcquisitionPort = {
      async readFileConditional(_cwd, path) {
        if (path.endsWith("svg-disguised")) {
          return {
            status: "modified",
            kind: "image",
            path,
            mime: "image/svg+xml",
            size: 12,
            modifiedAt: "2026-12-09T00:00:00.000Z",
            bytes: new TextEncoder().encode("<svg></svg>"),
          };
        }
        return {
          status: "modified",
          kind: "image",
          path,
          mime: "image/png",
          size: pngBytes.byteLength,
          modifiedAt: "2026-12-09T00:00:00.000Z",
          bytes: pngBytes,
        };
      },
      async persist(input) {
        return {
          id: input.id,
          mimeType: input.mimeType,
          storageType: "native-file",
          storageKey: `/tmp/${input.id}`,
          fileName: input.fileName,
          byteSize: input.bytes.byteLength,
          createdAt: 1,
        };
      },
    };

    const valid = createAssistantImageFileAcquisition({
      port: rasterPort,
      resolution: { kind: "file_rpc", cwd: "/repo", path: "shot.png" },
      serverId: "srv_raster",
      occurrenceKey: "agent:tool-1",
      unavailableMessage: "Image unavailable",
      rasterOnly: true,
      coordinator,
    })!;
    const located = await valid.locate();
    expect(located.preDecoded).toBe(true);
    expect(located.dimensions).toEqual({ width: 320, height: 180 });

    const svgDisguised = createAssistantImageFileAcquisition({
      port: rasterPort,
      resolution: { kind: "file_rpc", cwd: "/repo", path: "svg-disguised" },
      serverId: "srv_raster",
      occurrenceKey: "agent:tool-2",
      unavailableMessage: "Image unavailable",
      rasterOnly: true,
      coordinator,
    })!;
    await expect(svgDisguised.locate()).rejects.toThrow("Image unavailable");
  });
});
