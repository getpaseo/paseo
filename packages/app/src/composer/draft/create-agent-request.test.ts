import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AttachmentMetadata, AttachmentStore } from "@/attachments/types";
import { __setAttachmentStoreForTests } from "@/attachments/store";
import type { AgentSnapshotPayload, CreationSnapshot } from "@getpaseo/protocol/messages";
import { requestWorkspaceDraftAgent, trackAgentCreation } from "./create-agent-request";

function agentPayload(id: string): AgentSnapshotPayload {
  return { id } as unknown as AgentSnapshotPayload;
}

function creationEvent(
  phase: CreationSnapshot["phase"],
  agent?: AgentSnapshotPayload,
): CreationSnapshot {
  return {
    kind: "agent",
    idempotencyKey: "draft-key",
    revision: 1,
    phase,
    workspaceId: "ws-1",
    agentId: "agent-new",
    ...(agent ? { agent } : {}),
    error: null,
  };
}

function controlledCreation() {
  let emit!: (snapshot: CreationSnapshot) => void;
  let finish!: (agent: AgentSnapshotPayload) => void;
  let fail!: (error: Error) => void;
  const creation = trackAgentCreation((onEvent) => {
    emit = onEvent;
    return new Promise<AgentSnapshotPayload>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
  });
  return { creation, emit, finish, fail };
}

describe("trackAgentCreation", () => {
  it("hands over the agent when the host registers it, before the initial prompt has started", async () => {
    const { creation, emit } = controlledCreation();
    emit(creationEvent("accepted"));
    emit(creationEvent("agent_ready", agentPayload("agent-new")));

    await expect(creation.ready).resolves.toEqual(agentPayload("agent-new"));
  });

  it("waits for the result from a host that sends no creation events", async () => {
    const { creation, finish } = controlledCreation();
    finish(agentPayload("agent-legacy"));

    await expect(creation.ready).resolves.toEqual(agentPayload("agent-legacy"));
  });

  it("fails when creation fails before the agent exists", async () => {
    const { creation, emit, fail } = controlledCreation();
    emit(creationEvent("accepted"));
    fail(new Error("provider unavailable"));

    await expect(creation.ready).rejects.toThrow("provider unavailable");
  });

  it("leaves no unhandled rejection when a caller awaits only the result", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const { creation, fail } = controlledCreation();
      fail(new Error("workspace provisioning failed"));

      await expect(creation.result).rejects.toThrow("workspace provisioning failed");
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("keeps the handed-over agent when creation fails after it", async () => {
    const { creation, emit, fail } = controlledCreation();
    emit(creationEvent("agent_ready", agentPayload("agent-new")));
    fail(new Error("initial prompt failed"));

    await expect(creation.ready).resolves.toEqual(agentPayload("agent-new"));
    await expect(creation.result).rejects.toThrow("initial prompt failed");
  });
});

function createFakeStore(
  bytesById: Record<string, Uint8Array>,
  options: { allowEncodeBase64?: boolean } = {},
): AttachmentStore {
  return {
    storageType: "web-indexeddb",
    async save() {
      throw new Error("not used");
    },
    async encodeBase64({ attachment }) {
      if (!options.allowEncodeBase64) {
        throw new Error("encodeBase64 must not be called when uploading images");
      }
      const bytes = bytesById[attachment.id];
      if (!bytes) throw new Error(`missing ${attachment.id}`);
      return Buffer.from(bytes).toString("base64");
    },
    async readBytes({ attachment }) {
      const bytes = bytesById[attachment.id];
      if (!bytes) throw new Error(`missing ${attachment.id}`);
      return bytes;
    },
    async resolvePreviewUrl() {
      return "blob:test";
    },
    async delete() {},
    async garbageCollect() {},
  };
}

describe("requestWorkspaceDraftAgent", () => {
  afterEach(() => {
    __setAttachmentStoreForTests(null);
  });

  it("uploads draft images sequentially via uploadFile and sends them in attachments with role='image' instead of inline base64", async () => {
    const firstBytes = new Uint8Array([1, 2, 3, 4]);
    const secondBytes = new Uint8Array([5, 6, 7]);
    __setAttachmentStoreForTests(createFakeStore({ img1: firstBytes, img2: secondBytes }));

    const uploadFile = vi.fn(
      async (input: { fileName: string; mimeType: string; bytes: Uint8Array }) => ({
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
      }),
    );
    const createAgent = vi.fn(async (input: Record<string, unknown>) => ({
      id: "agent-new",
      ...input,
    }));
    const client = {
      uploadFile,
      createAgent,
      getLastServerInfoMessage: () => ({ features: { uploadedImageAttachments: true } }),
    } as unknown as DaemonClient;

    const images: AttachmentMetadata[] = [
      {
        id: "img1",
        mimeType: "image/jpeg",
        storageType: "web-indexeddb",
        storageKey: "img1",
        fileName: "first.jpg",
        byteSize: firstBytes.byteLength,
        createdAt: 1,
      },
      {
        id: "img2",
        mimeType: "image/png",
        storageType: "web-indexeddb",
        storageKey: "img2",
        fileName: "second.png",
        byteSize: secondBytes.byteLength,
        createdAt: 2,
      },
    ];

    await requestWorkspaceDraftAgent(client, {
      workspaceId: "ws-1",
      config: { provider: "claude", cwd: "/repo" },
      text: "Look at these two photos",
      clientMessageId: "draft:initial-message",
      images,
    });

    expect(uploadFile).toHaveBeenCalledTimes(2);
    expect(createAgent).toHaveBeenCalledTimes(1);
    const createCall = createAgent.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(createCall.images).toBeUndefined();
    expect(createCall.attachments).toEqual([
      {
        type: "uploaded_file",
        id: "upload_first.jpg",
        fileName: "first.jpg",
        mimeType: "image/jpeg",
        size: 4,
        path: "/home/user/.paseo/uploads/upload_first.jpg/first.jpg",
        role: "image",
      },
      {
        type: "uploaded_file",
        id: "upload_second.png",
        fileName: "second.png",
        mimeType: "image/png",
        size: 3,
        path: "/home/user/.paseo/uploads/upload_second.png/second.png",
        role: "image",
      },
    ]);
  });

  it("falls back to inline base64 images when the daemon does not advertise uploadedImageAttachments", async () => {
    const photoBytes = new Uint8Array([9, 8, 7, 6]);
    __setAttachmentStoreForTests(
      createFakeStore({ imgLegacy: photoBytes }, { allowEncodeBase64: true }),
    );

    const uploadFile = vi.fn(async () => {
      throw new Error("uploadFile must not be called against legacy daemons");
    });
    const createAgent = vi.fn(async (input: Record<string, unknown>) => ({
      id: "agent-legacy",
      ...input,
    }));
    const client = {
      uploadFile,
      createAgent,
      getLastServerInfoMessage: () => ({ features: {} }),
    } as unknown as DaemonClient;

    await requestWorkspaceDraftAgent(client, {
      workspaceId: "ws-legacy",
      config: { provider: "claude", cwd: "/repo" },
      text: "Inspect legacy photo",
      clientMessageId: "draft:legacy-image",
      images: [
        {
          id: "imgLegacy",
          mimeType: "image/png",
          storageType: "web-indexeddb",
          storageKey: "imgLegacy",
          fileName: "legacy.png",
          byteSize: photoBytes.byteLength,
          createdAt: 1,
        },
      ],
    });

    expect(uploadFile).not.toHaveBeenCalled();
    expect(createAgent).toHaveBeenCalledTimes(1);
    const createCall = createAgent.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(createCall.attachments).toBeUndefined();
    expect(createCall.images).toEqual([
      { data: Buffer.from(photoBytes).toString("base64"), mimeType: "image/png" },
    ]);
  });
});
