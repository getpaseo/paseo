import { describe, expect, it } from "vitest";
import type { AttachmentMetadata } from "@/attachments/types";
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

  async readFile(cwd: string, path: string) {
    this.reads.push({ cwd, path });
    if (this.readHook) {
      await this.readHook(cwd, path);
    }
    return {
      kind: "image" as const,
      path,
      mime: "image/png",
      size: this.bytes.byteLength,
      modifiedAt: this.modifiedAt,
      bytes: this.bytes,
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

  it("bounds concurrent readFile calls per host", async () => {
    const coordinator = createWorkspaceImageReadCoordinator({
      maxConcurrentPerHost: 2,
      yieldTurn: async () => {},
    });
    const port = new MemoryFileAcquisitionPort();
    let active = 0;
    let maxObserved = 0;
    const resolvers: Array<() => void> = [];
    port.readHook = () => {
      active += 1;
      maxObserved = Math.max(maxObserved, active);
      return new Promise<void>((resolve) => {
        resolvers.push(() => {
          active -= 1;
          resolve();
        });
      });
    };

    const promises = ["a.png", "b.png", "c.png", "d.png"].map((file) =>
      createAssistantImageFileAcquisition({
        port,
        resolution: { kind: "file_rpc", cwd: "/srv/game", path: file },
        serverId: "srv_1",
        occurrenceKey: `agent:${file}`,
        unavailableMessage: "Image unavailable",
        coordinator,
      })!.locate(),
    );

    await Promise.resolve();
    expect(maxObserved).toBe(2);
    expect(resolvers).toHaveLength(2);

    const status = { done: false };
    const allDone = (async () => {
      await Promise.all(promises);
      status.done = true;
    })();
    while (!status.done) {
      while (resolvers.length > 0) {
        resolvers.shift()!();
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    await allDone;
    expect(port.reads).toHaveLength(4);
    expect(maxObserved).toBe(2);
  });
});
