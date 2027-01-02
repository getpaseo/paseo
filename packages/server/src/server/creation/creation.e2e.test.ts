import { execFileSync } from "node:child_process";
import type { z } from "zod";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { BUILTIN_PROVIDER_IDS } from "@getpaseo/protocol/provider-manifest";
import { WebSocket } from "ws";
import { SessionInboundMessageSchema, WSOutboundMessageSchema } from "@getpaseo/protocol/messages";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import pino from "pino";
import photon from "@silvia-odwyer/photon-node";
import type { CreationSnapshot, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import type { AgentClient, AgentPromptInput, AgentTimelineItem } from "../agent/agent-sdk-types.js";
import { MockLoadTestAgentClient } from "../agent/providers/mock-load-test-agent.js";
import { readImageDimensions } from "../agent/image-dimensions.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestAgentClient, createTestAgentClients } from "../test-utils/fake-agent-client.js";
import {
  LaunchWrapUnsupportedError,
  ProviderOptionsValidationError,
} from "../agent/provider-options.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

function createCreationDaemon(options: Parameters<typeof createTestPaseoDaemon>[0] = {}) {
  const agentClients = options.agentClients ?? createTestAgentClients();
  return createTestPaseoDaemon({
    ...options,
    agentClients,
    // Installed provider CLIs must not change when background naming starts.
    providerOverrides: Object.fromEntries(
      BUILTIN_PROVIDER_IDS.map((id) => [id, { enabled: id in agentClients }]),
    ),
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("creation progresses before agent readiness and continues after the disconnected Session is cleaned up", async () => {
  const provider = deferred<void>();
  const ready = deferred<CreationSnapshot>();
  const disconnected = deferred<void>();
  const cleaned = deferred<void>();
  const directory = await mkdtemp(join(tmpdir(), "creation-wire-"));
  let agents = 0;
  let prompts = 0;
  const daemon = await createCreationDaemon({
    logger: pino(
      { level: "trace" },
      {
        write(line) {
          const { msg } = JSON.parse(line);
          if (msg === "Client disconnected; waiting for reconnect") disconnected.resolve();
          if (msg === "agent.session.lifecycle.cleanup") cleaned.resolve();
        },
      },
    ),
    agentClients: createTestAgentClients({
      beforeCreateSession: async (config) => {
        if (config.internal) return;
        agents++;
        await provider.promise;
      },
      onStartTurn: (_prompt, config) => {
        if (config.internal) return;
        prompts++;
      },
    }),
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.7.2",
    clientId: "creation-subscriber",
  });
  const observer = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.7.2",
    clientId: "creation-independent-observer",
  });
  const observerMessages: SessionOutboundMessage[] = [];
  const unsubscribe = observer.subscribeRawMessages((message) => observerMessages.push(message));
  const workspaceId = "wks_0123456789abcdef";
  const agentId = randomUUID();
  const request = {
    idempotencyKey: "workspace-one",
    workspaceId,
    source: { kind: "directory" as const, path: directory },
    agent: {
      agentId,
      provider: "codex",
      cwd: directory,
      initialPrompt: "Create once",
      clientMessageId: "initial-one",
    },
  };
  try {
    await client.connect();
    await observer.connect();
    const first = client.createWorkspace({
      ...request,
      onEvent: (snapshot) => {
        if (snapshot.phase === "workspace_ready") ready.resolve(snapshot);
      },
    });
    void first.catch(() => undefined);
    const snapshot = await ready.promise;
    expect(snapshot).toMatchObject({ workspaceId, agentId, phase: "workspace_ready" });
    expect((await observer.fetchAgents()).entries).toHaveLength(0);
    expect(
      observerMessages.filter((message) => message.type === "workspace.create.update"),
    ).toHaveLength(0);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await client.close();
    await disconnected.promise;
    await vi.advanceTimersByTimeAsync(90_000);
    await cleaned.promise;
    vi.useRealTimers();
    await expect(first).rejects.toThrow("closed");
    // A disconnected form cannot prevent the provider or initial prompt from starting.
    provider.resolve();
    await expect.poll(() => prompts, { timeout: 10_000 }).toBe(1);
    const replay = await observer.createWorkspace(request);
    expect(replay.error).toBeNull();
    expect(replay.workspace?.id).toBe(workspaceId);
    expect(replay.agent?.id).toBe(agentId);
    expect(replay.agent?.title).toBe("Create once");
    expect(agents).toBe(1);
    expect(prompts).toBe(1);
    const conflict = await observer.createWorkspace({
      ...request,
      idempotencyKey: "another-intent",
    });
    expect(conflict.error).toBe("workspace_id_conflict");
    expect(agents).toBe(1);
  } finally {
    vi.useRealTimers();
    provider.resolve();
    unsubscribe();
    await client.close();
    await observer.close();
    await daemon.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}, 60000);

async function connectCreationPeer(port: number) {
  const timeout = 30_000;
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const frames: SessionOutboundMessage[] = [];
  socket.on("message", (data) => {
    const frame = WSOutboundMessageSchema.parse(JSON.parse(data.toString()));
    if (frame.type === "session") frames.push(frame.message);
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  socket.send(
    JSON.stringify({
      type: "hello",
      clientType: "browser",
      clientId: randomUUID(),
      protocolVersion: 1,
      appVersion: "0.8.0",
    }),
  );
  await expect
    .poll(() => frames.some((m) => m.type === "status" && m.payload.status === "server_info"), {
      timeout,
    })
    .toBe(true);
  return {
    close: () => socket.close(),
    request: async (
      message: z.input<typeof SessionInboundMessageSchema> & { requestId: string },
    ) => {
      socket.send(JSON.stringify({ type: "session", message }));
      const response = () =>
        frames.find(
          (m) =>
            "payload" in m && "requestId" in m.payload && m.payload.requestId === message.requestId,
        );
      await expect.poll(response, { timeout }).toBeDefined();
      return response()!;
    },
  };
}

test.each([false, true])(
  "workspace identity does not depend on subscribing (first subscribe=%s)",
  async (subscribe) => {
    const directory = await mkdtemp(join(tmpdir(), "creation-identity-"));
    const daemon = await createCreationDaemon();
    const peer = await connectCreationPeer(daemon.port);
    try {
      const request = {
        type: "workspace.create.request" as const,
        source: { kind: "directory" as const, path: directory },
        idempotencyKey: "same-workspace",
      };
      const first = await peer.request({ ...request, requestId: "first", subscribe });
      const replay = await peer.request({ ...request, requestId: "replay", subscribe: !subscribe });
      if (first.type !== "workspace.create.response" || replay.type !== "workspace.create.response")
        throw new Error("Expected workspace responses");
      expect(first.payload.error).toBeNull();
      expect(replay.payload.error).toBeNull();
      expect(replay.payload.workspace?.id).toBe(first.payload.workspace?.id);
    } finally {
      peer.close();
      await daemon.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  },
  60000,
);

test.each(["create_agent_request", "agent.create.request"] as const)(
  "legacy and modern agent RPCs share one creation identity (first %s)",
  async (type) => {
    const directory = await mkdtemp(join(tmpdir(), "creation-agent-identity-"));
    let creations = 0;
    const daemon = await createCreationDaemon({
      agentClients: createTestAgentClients({
        beforeCreateSession: async (config) => {
          if (config.internal) return;
          creations++;
          // A real provider or Git checkout may take longer than Vitest's default 1s poll budget.
          await new Promise((resolve) => setTimeout(resolve, 1_200));
        },
      }),
    });
    const peer = await connectCreationPeer(daemon.port);
    try {
      const request = {
        config: { provider: "codex", cwd: directory },
        idempotencyKey: "same-agent",
      };
      const first = await peer.request({ ...request, type, requestId: "first" });
      const replay = await peer.request({
        ...request,
        type: type === "agent.create.request" ? "create_agent_request" : "agent.create.request",
        requestId: "replay",
      });
      const createdAgent = (message: SessionOutboundMessage) => {
        if (message.type === "agent.create.response") {
          expect(message.payload.error).toBeNull();
          return message.payload.agent;
        }
        if (message.type === "status" && message.payload.status === "agent_created")
          return message.payload.agent;
        throw new Error(`Unexpected creation result ${JSON.stringify(message)}`);
      };
      expect(createdAgent(replay)?.id).toBe(createdAgent(first)?.id);
      const agentId = createdAgent(first)!.id;
      await daemon.daemon.agentManager.setTitle(agentId, "Updated after creation");
      await daemon.daemon.agentManager.flush();
      const legacyReplay = await peer.request({
        ...request,
        type: "create_agent_request",
        requestId: "legacy-after-update",
      });
      expect(createdAgent(legacyReplay)?.title).toBe("Updated after creation");
      expect(creations).toBe(1);
    } finally {
      peer.close();
      await daemon.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  },
  60000,
);

test("legacy keyed creation preserves checkout error codes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "creation-checkout-error-"));
  execFileSync("git", ["init", "-b", "main", directory], { stdio: "pipe" });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "initial",
    ],
    { cwd: directory, stdio: "pipe" },
  );
  const daemon = await createCreationDaemon({ agentClients: createTestAgentClients() });
  const peer = await connectCreationPeer(daemon.port);
  try {
    const result = await peer.request({
      type: "create_agent_request",
      requestId: "missing-branch",
      idempotencyKey: "missing-branch",
      config: { provider: "codex", cwd: directory },
      worktree: { mode: "checkout-branch", branch: "does-not-exist" },
    });
    expect(result).toMatchObject({
      type: "status",
      payload: { status: "agent_create_failed", errorCode: "unknown_branch" },
    });
  } finally {
    peer.close();
    await daemon.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}, 60000);

test.each(["agent", "workspace"] as const)(
  "%s creation succeeds when the provider rejects its initial prompt",
  async (kind) => {
    const directory = await mkdtemp(join(tmpdir(), "creation-prompt-rejected-"));
    const rejection = "Input exceeds the maximum length of 1048576 characters.";
    let sessions = 0;
    let prompts = 0;
    const daemon = await createCreationDaemon({
      agentClients: createTestAgentClients({
        beforeCreateSession: async (config) => {
          if (config.internal) return;
          sessions++;
        },
        onStartTurn: (_prompt, config) => {
          if (config.internal) return;
          prompts++;
          throw new Error(rejection);
        },
      }),
    });
    const client = new DaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
      appVersion: "0.11.1",
    });
    const snapshots: CreationSnapshot[] = [];
    const agent = {
      config: { provider: "codex", cwd: directory },
      initialPrompt: "Continue the attached conversation.",
      clientMessageId: "draft:initial-message",
    };
    const streamed: AgentTimelineItem[] = [];
    const unsubscribe = daemon.daemon.agentManager.subscribe((event) => {
      if (event.type === "agent_stream" && event.event.type === "timeline") {
        streamed.push(event.event.item);
      }
    });
    try {
      await client.connect();
      const submit = async () => {
        const common = {
          idempotencyKey: "rejected-first-prompt",
          onEvent: (snapshot: CreationSnapshot) => snapshots.push(snapshot),
        };
        if (kind === "agent") return client.createAgent({ ...common, ...agent });
        const result = await client.createWorkspace({
          ...common,
          source: { kind: "directory", path: directory },
          agent,
        });
        expect(result.error).toBeNull();
        return result.agent!;
      };
      const created = await submit();
      expect(created).toMatchObject({ status: "error", lastError: rejection });
      expect(snapshots.map((snapshot) => snapshot.phase)).not.toContain("prompt_started");
      expect(snapshots.at(-1)).toMatchObject({
        phase: "completed",
        error: null,
        agent: { id: created.id },
      });
      const expectedTimeline = [
        {
          type: "user_message",
          text: agent.initialPrompt,
          clientMessageId: agent.clientMessageId,
          messageId: agent.clientMessageId,
          author: { accountId: "owner", label: "Owner", avatarRevision: null },
        },
        { type: "assistant_message", text: `[System Error] ${rejection}` },
      ];
      expect(
        (await client.fetchAgentTimeline(created.id)).entries.map((entry) => entry.item),
      ).toEqual(expectedTimeline);
      expect(streamed).toEqual(expectedTimeline);
      expect((await submit()).id).toBe(created.id);
      expect(
        (await client.fetchAgentTimeline(created.id)).entries.map((entry) => entry.item),
      ).toEqual(expectedTimeline);
      expect((await client.fetchAgents()).entries).toHaveLength(1);
      expect({ sessions, prompts }).toEqual({ sessions: 1, prompts: 1 });
    } finally {
      unsubscribe();
      await client.close();
      await daemon.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  },
  60000,
);

test("combined worktree and agent creation owns setup on the workspace and replays one identity", async () => {
  const directory = await mkdtemp(join(tmpdir(), "workspace-owned-setup-"));
  const daemon = await createCreationDaemon();
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  try {
    await initializeSetupRepository(directory);
    await client.connect();
    const input = {
      idempotencyKey: "combined-workspace-setup",
      source: { kind: "worktree" as const, cwd: directory, worktreeSlug: "combined-setup" },
      agent: { config: { provider: "codex", cwd: directory } },
    };
    const first = await client.createWorkspace(input);
    const replay = await client.createWorkspace(input);
    expect(first.error).toBeNull();
    expect(replay.error).toBeNull();
    expect(replay.workspace?.id).toBe(first.workspace?.id);
    expect(replay.agent?.id).toBe(first.agent?.id);
    if (!first.workspace || !first.agent) throw new Error("Expected combined creation resources");
    const observation = client.observeWorkspaceSetup(first.workspace.id);
    await observation.ready;
    await expect
      .poll(async () => (await client.fetchWorkspaceSetupStatus(first.workspace!.id)).snapshot, {
        timeout: 10000,
      })
      .toMatchObject({
        status: "completed",
        detail: {
          log: "",
          commands: [
            expect.objectContaining({
              log: expect.stringContaining("workspace setup output\n"),
              status: "completed",
            }),
          ],
        },
      });
    await observation.release();
    expect(await readFile(join(first.workspace.workspaceDirectory!, "setup-runs"), "utf8")).toBe(
      "once\n",
    );
    const timeline = await client.fetchAgentTimeline(first.agent.id);
    expect(
      timeline.entries.map((entry) => entry.item).filter((item) => item.type === "tool_call"),
    ).toEqual([]);
    expect(first.agent.workspaceId).toBe(first.workspace.id);
    const conflict = await client.createWorkspace({
      ...input,
      source: { ...input.source, worktreeSlug: "different-intent" },
    });
    expect(conflict.error).toBe("workspace_request_key_conflict");
  } finally {
    await client.close();
    await daemon.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}, 60000);

test.each(["create_agent_request", "agent.create.request"] as const)(
  "%s rejects agent worktree placement at the wire boundary",
  async (type) => {
    const directory = await mkdtemp(join(tmpdir(), "agent-worktree-rejected-"));
    const daemon = await createCreationDaemon();
    const peer = await connectCreationPeer(daemon.port);
    try {
      for (const placement of [{ git: { createWorktree: true } }, { worktreeName: "legacy" }]) {
        const response = await peer.request({
          type,
          requestId: randomUUID(),
          config: { provider: "codex", cwd: directory },
          ...placement,
        });
        if (response.type !== "agent.create.response" && response.type !== "status")
          throw new Error("Expected agent creation response");
        const error = response.payload.error;
        expect(error).toContain("createWorkspace");
      }
    } finally {
      peer.close();
      await daemon.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test.each([
  ["workspace.create", "directory", "manual"],
  ["workspace.create", "directory", "automatic"],
  ["workspace.create", "managed_directory", "automatic"],
  ["agent.create", "directory", "manual"],
  ["agent.create", "directory", "automatic"],
] as const)(
  "%s (%s) names a workspace from an inline screenshot with %s metadata generation",
  async (route, sourceKind, mode) => {
    const root = await mkdtemp(join(tmpdir(), "creation-image-title-"));
    const cwd = join(root, "project");
    await mkdir(cwd);
    try {
      const daemon = await createCreationDaemon({
        paseoHomeRoot: root,
        workDir: cwd,
        cleanup: false,
        isDev: true,
        agentClients: { mock: new MockLoadTestAgentClient() },
      });
      const client = new DaemonClient({
        url: `ws://127.0.0.1:${daemon.port}/ws`,
        ...(sourceKind === "managed_directory"
          ? { capabilities: { [CLIENT_CAPS.projectlessWorkspaces]: true } }
          : {}),
      });
      try {
        await client.connect();
        if (mode === "manual") {
          await client.patchDaemonConfig({
            metadataGeneration: { providers: [{ provider: "mock", model: "ten-second-stream" }] },
          });
        }
        const agent = {
          provider: "mock",
          cwd: sourceKind === "managed_directory" ? "" : cwd,
          model: "ten-second-stream",
          initialPrompt: "",
          images: [
            {
              mimeType: "image/png",
              data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
            },
          ],
        };
        const workspaceId =
          route === "workspace.create"
            ? (
                await client.createWorkspace({
                  source:
                    sourceKind === "managed_directory"
                      ? { kind: "managed_directory" }
                      : { kind: "directory", path: cwd },
                  agent,
                })
              ).workspace?.id
            : (await client.createAgent(agent)).workspaceId;
        expect(workspaceId).toBeTruthy();
        await expect
          .poll(
            async () => {
              const { entries } = await client.fetchWorkspaces();
              return entries.find((workspace) => workspace.id === workspaceId)?.title;
            },
            { timeout: 5000 },
          )
          .toBe("1 image attachment");
      } finally {
        await client.close();
        await daemon.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  },
  20_000,
);

test.each([
  ["workspace.create", "directory"],
  ["workspace.create", "worktree"],
  ["agent.create", "worktree"],
] as const)(
  "automatic workspace naming uses the draft model before any agent has focus (%s, %s)",
  async (route, kind) => {
    const root = await mkdtemp(join(tmpdir(), "creation-auto-name-draft-"));
    const cwd = join(root, "project");
    await mkdir(cwd);
    if (kind === "worktree") await initializeSetupRepository(cwd);
    const internalModels: Array<string | undefined> = [];
    class RecordingMockClient extends MockLoadTestAgentClient {
      override async createSession(
        config: Parameters<MockLoadTestAgentClient["createSession"]>[0],
        context?: Parameters<MockLoadTestAgentClient["createSession"]>[1],
      ) {
        if (config.internal) {
          internalModels.push(config.model);
        }
        return super.createSession(config, context);
      }
    }
    try {
      const daemon = await createCreationDaemon({
        paseoHomeRoot: root,
        workDir: cwd,
        cleanup: false,
        isDev: true,
        agentClients: { mock: new RecordingMockClient() },
      });
      const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
      try {
        await client.connect();
        const draft = {
          provider: "mock",
          cwd,
          model: "ten-second-stream",
          initialPrompt: '"Plan a library visit"',
        };
        const workspaceId =
          route === "agent.create"
            ? (
                await client.createAgent({
                  ...draft,
                  worktree: { mode: "branch-off", newBranch: "auto-name-draft" },
                })
              ).workspaceId
            : (
                await client.createWorkspace({
                  source: kind === "worktree" ? { kind, cwd } : { kind, path: cwd },
                  agent: draft,
                })
              ).workspace?.id;
        expect(workspaceId).toBeTruthy();
        await expect
          .poll(
            async () => {
              const { entries } = await client.fetchWorkspaces();
              return entries.find((workspace) => workspace.id === workspaceId)?.title;
            },
            { timeout: 5000 },
          )
          .toBe("Plan a library visit");
        expect(internalModels).toEqual(["ten-second-stream"]);
      } finally {
        await client.close();
        await daemon.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  },
  20_000,
);

test("creation clamps image attachments before provider dispatch and later turns stay usable", async () => {
  const directory = await mkdtemp(join(tmpdir(), "creation-image-clamp-"));
  const prompts: AgentPromptInput[] = [];
  const daemon = await createCreationDaemon({
    agentClients: createTestAgentClients({
      onStartTurn(prompt, config) {
        if (!config.internal) prompts.push(prompt);
      },
    }),
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  const raster = new photon.PhotonImage(new Uint8Array(4864 * 2524 * 4).fill(0x80), 4864, 2524);
  let data: string;
  try {
    data = Buffer.from(raster.get_bytes()).toString("base64");
  } finally {
    raster.free();
  }
  try {
    await client.connect();
    const agent = await client.createAgent({
      provider: "codex",
      cwd: directory,
      initialPrompt: "Describe this screenshot.",
      images: [{ data, mimeType: "image/png" }],
    });
    await client.waitForFinish(agent.id, 10_000);
    const firstPrompt = prompts[0];
    if (!Array.isArray(firstPrompt)) throw new Error("Expected image prompt blocks");
    const image = firstPrompt.find((block) => block.type === "image");
    if (!image || image.type !== "image") throw new Error("Expected an image block");
    expect(image.mimeType).toBe("image/png");
    expect(readImageDimensions(Buffer.from(image.data, "base64"))).toEqual({
      width: 2000,
      height: 1038,
    });

    await client.sendMessage(agent.id, "Describe twenty more images.", {
      images: Array.from({ length: 20 }, () => ({ data: image.data, mimeType: image.mimeType })),
    });
    await client.waitForFinish(agent.id, 10_000);
    await client.sendMessage(agent.id, "Continue without images.");
    await client.waitForFinish(agent.id, 10_000);
    expect(prompts).toHaveLength(3);
    expect(prompts[2]).toBe("Continue without images.");

    const oversizedGif = Buffer.alloc(13);
    oversizedGif.write("GIF89a", 0, "ascii");
    oversizedGif.writeUInt16LE(4864, 6);
    oversizedGif.writeUInt16LE(2524, 8);
    await expect(
      client.sendMessage(agent.id, "Reject an oversized animation.", {
        images: [{ data: oversizedGif.toString("base64"), mimeType: "image/gif" }],
      }),
    ).rejects.toThrow("cannot be resized");
    await client.sendMessage(agent.id, "Continue after rejection.");
    await client.waitForFinish(agent.id, 10_000);
    expect(prompts).toHaveLength(4);
    expect(prompts[3]).toBe("Continue after rejection.");

    const upload = await client.uploadFile({
      fileName: "retina.png",
      mimeType: "image/png",
      bytes: Buffer.from(data, "base64"),
    });
    expect(upload.error).toBeNull();
    expect(upload.file).toBeDefined();
    await client.sendMessage(agent.id, "Describe this uploaded screenshot.", {
      attachments: [{ ...upload.file!, role: "image" }],
    });
    await client.waitForFinish(agent.id, 10_000);
    const uploadedTurnPrompt = prompts[4];
    if (!Array.isArray(uploadedTurnPrompt))
      throw new Error("Expected uploaded image prompt blocks");
    const uploadedImage = uploadedTurnPrompt.find((block) => block.type === "image");
    if (!uploadedImage || uploadedImage.type !== "image") {
      throw new Error("Expected an uploaded image block");
    }
    expect(uploadedImage.mimeType).toBe("image/png");
    expect(readImageDimensions(Buffer.from(uploadedImage.data, "base64"))).toEqual({
      width: 2000,
      height: 1038,
    });

    await client.sendMessage(agent.id, "Continue after uploaded image.");
    await client.waitForFinish(agent.id, 10_000);
    expect(prompts).toHaveLength(6);
    expect(prompts[5]).toBe("Continue after uploaded image.");
  } finally {
    await client.close();
    await daemon.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}, 60000);

test.each(["create_agent_request", "agent.create.request", "directory", "worktree"] as const)(
  "%s creation rejects oversized image attachments before provisioning resources",
  async (kind) => {
    const directory = await mkdtemp(join(tmpdir(), "creation-image-limit-"));
    const daemon = await createCreationDaemon();
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    const peer = await connectCreationPeer(daemon.port);
    const header = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header);
    header.writeUInt32BE(13, 8);
    header.write("IHDR", 12, "ascii");
    header.writeUInt32BE(60_000, 16);
    header.writeUInt32BE(60_000, 20);
    const agent = {
      config: { provider: "codex", cwd: directory },
      initialPrompt: "Describe this image.",
      images: [{ data: header.toString("base64"), mimeType: "image/png" }],
    };
    try {
      await initializeSetupRepository(directory);
      await client.connect();
      const response =
        kind === "directory" || kind === "worktree"
          ? await peer.request({
              type: "workspace.create.request",
              requestId: "rejected-image",
              source:
                kind === "directory"
                  ? { kind: "directory", path: directory }
                  : { kind: "worktree", cwd: directory, worktreeSlug: "rejected-image" },
              agent,
            })
          : await peer.request({ ...agent, type: kind, requestId: "rejected-image" });
      expect(response).toMatchObject({
        payload: { error: expect.stringContaining("pixel decode ceiling") },
      });
      expect((await client.fetchAgents()).entries).toEqual([]);
      expect((await client.fetchWorkspaces()).entries).toEqual([]);
      expect((await client.getPaseoWorktreeList({ cwd: directory })).worktrees).toEqual([]);
    } finally {
      peer.close();
      await client.close();
      await daemon.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  },
  60000,
);

test.each(["directory", "worktree"] as const)(
  "%s workspace image rejection has a conclusive receipt and allows corrected creation",
  async (kind) => {
    const directory = await mkdtemp(join(tmpdir(), "creation-image-limit-"));
    const daemon = await createCreationDaemon();
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    const peer = await connectCreationPeer(daemon.port);
    const header = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header);
    header.writeUInt32BE(13, 8);
    header.write("IHDR", 12, "ascii");
    header.writeUInt32BE(60_000, 16);
    header.writeUInt32BE(60_000, 20);
    const agent = {
      config: { provider: "codex", cwd: directory },
      initialPrompt: "Describe this image.",
      images: [{ data: header.toString("base64"), mimeType: "image/png" }],
    };
    try {
      await initializeSetupRepository(directory);
      await client.connect();
      const response = await peer.request({
        type: "workspace.create.request",
        requestId: "rejected-image",
        source:
          kind === "directory"
            ? { kind: "directory", path: directory }
            : { kind: "worktree", cwd: directory, worktreeSlug: "rejected-image" },
        agent,
      });
      expect(response).toMatchObject({
        payload: { error: expect.stringContaining("pixel decode ceiling") },
      });
      expect((await client.fetchAgents()).entries).toEqual([]);
      expect((await client.fetchWorkspaces()).entries).toEqual([]);
      expect((await client.getPaseoWorktreeList({ cwd: directory })).worktrees).toEqual([]);
      expect(response).toMatchObject({
        payload: {
          creation: {
            phase: "failed",
            outcomeUnknown: false,
            failedStage: "workspace",
          },
        },
      });
      const receipt = await client.waitForCreation("workspace", "rejected-image", () => {});
      expect(response).toMatchObject({ payload: { creation: receipt } });
      const corrected = await client.createWorkspace({
        idempotencyKey: "corrected-image",
        source: { kind: "directory", path: directory },
        agent: { provider: "codex", cwd: directory, initialPrompt: "Without image" },
      });
      expect(corrected.creation).toMatchObject({ phase: "completed", error: null });
      expect((await client.fetchAgents()).entries).toHaveLength(1);
    } finally {
      peer.close();
      await client.close();
      await daemon.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  },
  60000,
);

async function initializeSetupRepository(directory: string): Promise<void> {
  execFileSync("git", ["init", "-b", "main", directory], { stdio: "pipe" });
  await writeFile(
    join(directory, "paseo.json"),
    JSON.stringify({
      worktree: {
        setup: [
          "node -e \"require('fs').appendFileSync('setup-runs', 'once\\n'); console.log('workspace setup output')\"",
        ],
      },
    }),
  );
  execFileSync("git", ["add", "paseo.json"], { cwd: directory });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "setup fixture",
    ],
    { cwd: directory, stdio: "pipe" },
  );
}

test("Hub-shaped keyed agent worktree creation uses workspace setup and preserves resource identity", async () => {
  const directory = await mkdtemp(join(tmpdir(), "keyed-agent-workspace-setup-"));
  const daemon = await createCreationDaemon();
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  const peer = await connectCreationPeer(daemon.port);
  try {
    await initializeSetupRepository(directory);
    await client.connect();
    const input = {
      type: "create_agent_request" as const,
      idempotencyKey: "keyed-agent-worktree",
      config: { provider: "codex", cwd: directory },
      worktree: { mode: "branch-off" as const, newBranch: "keyed-agent-setup", base: "main" },
    };
    const first = await peer.request({ ...input, requestId: "first" });
    const replay = await peer.request({ ...input, requestId: "replay" });
    if (
      first.type !== "status" ||
      first.payload.status !== "agent_created" ||
      replay.type !== "status" ||
      replay.payload.status !== "agent_created"
    )
      throw new Error("Expected agent creation responses");
    expect(replay.payload.agent.id).toBe(first.payload.agent.id);
    expect(replay.payload.agent.workspaceId).toBe(first.payload.agent.workspaceId);
    const agent = first.payload.agent;
    if (!agent.workspaceId) throw new Error("Expected agent workspace ownership");
    await expect
      .poll(async () => (await client.fetchWorkspaceSetupStatus(agent.workspaceId!)).snapshot, {
        timeout: 10000,
      })
      .toMatchObject({
        status: "completed",
        detail: {
          log: "",
          commands: [
            expect.objectContaining({ log: expect.stringContaining("workspace setup output\n") }),
          ],
        },
      });
    expect(await readFile(join(agent.cwd, "setup-runs"), "utf8")).toBe("once\n");
    expect(
      (await client.fetchAgentTimeline(agent.id)).entries
        .map((entry) => entry.item)
        .filter((item) => item.type === "tool_call"),
    ).toEqual([]);
    const conflict = await peer.request({
      ...input,
      requestId: "conflict",
      worktree: { ...input.worktree, newBranch: "different-intent" },
    });
    expect(conflict).toMatchObject({
      type: "status",
      payload: { status: "agent_create_failed", error: "agent_request_key_conflict" },
    });
  } finally {
    peer.close();
    await client.close();
    await daemon.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}, 60000);

test("modern checkout validation remains retryable after selecting a valid branch and reconnecting", async () => {
  const directory = await mkdtemp(join(tmpdir(), "creation-branch-validation-"));
  execFileSync("git", ["init", "-b", "main", directory], { stdio: "pipe" });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "initial",
    ],
    { cwd: directory, stdio: "pipe" },
  );
  execFileSync("git", ["branch", "selected-then-deleted"], { cwd: directory, stdio: "pipe" });
  execFileSync("git", ["branch", "-D", "selected-then-deleted"], { cwd: directory, stdio: "pipe" });
  let starts = 0;
  const daemon = await createCreationDaemon({
    agentClients: createTestAgentClients({
      beforeCreateSession: async (config) => {
        if (!config.internal) starts += 1;
      },
    }),
  });
  let client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    reconnect: { enabled: false },
  });
  try {
    await client.connect();
    const before = new Set((await client.fetchWorkspaces()).entries.map((entry) => entry.id));
    const input = {
      idempotencyKey: "deleted-checkout-branch",
      source: {
        kind: "worktree" as const,
        cwd: directory,
        worktreeSlug: "branch-retry",
        action: "checkout" as const,
        refName: "selected-then-deleted",
      },
      agent: { config: { provider: "codex", cwd: directory } },
    };
    const failed = await client.createWorkspace(input);
    expect(failed.creation).toMatchObject({
      phase: "failed",
      failedStage: "workspace",
      errorCode: "unknown_branch",
      outcomeUnknown: false,
    });
    expect(
      (await client.fetchWorkspaces()).entries.filter((entry) => !before.has(entry.id)),
    ).toHaveLength(0);
    expect(starts).toBe(0);
    expect(
      execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: directory, encoding: "utf8" })
        .split("\n")
        .filter((line) => line.startsWith("worktree ")),
    ).toHaveLength(1);
    await client.close();
    client = new DaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
      reconnect: { enabled: false },
    });
    await client.connect();
    expect(await client.waitForCreation("workspace", input.idempotencyKey, () => {})).toEqual(
      failed.creation,
    );
    const corrected = {
      ...input,
      idempotencyKey: "corrected-checkout-branch",
      source: { ...input.source, refName: "main" },
    };
    const created = await client.createWorkspace(corrected);
    expect(created.error).toBeNull();
    expect(created.creation?.phase).toBe("completed");
    const replay = await client.createWorkspace(corrected);
    expect(replay.workspace?.id).toBe(created.workspace?.id);
    expect(replay.agent?.id).toBe(created.agent?.id);
    expect(starts).toBe(1);
    expect(
      (await client.fetchWorkspaces()).entries.filter((entry) => !before.has(entry.id)),
    ).toHaveLength(1);
  } finally {
    await client.close();
    await daemon.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}, 60000);
type AgentCreationRpc = "create_agent_request" | "agent.create.request";

const agentCreationRpcs = [
  { type: "create_agent_request", idempotencyKey: undefined },
  { type: "create_agent_request", idempotencyKey: "keyed" },
  { type: "agent.create.request", idempotencyKey: "keyed" },
] as const satisfies ReadonlyArray<{ type: AgentCreationRpc; idempotencyKey?: string }>;

function createdAgentProvider(message: SessionOutboundMessage): string {
  if (message.type === "status" && message.payload.status === "agent_created")
    return message.payload.agent.provider;
  if (message.type === "agent.create.response" && message.payload.creation?.agent)
    return message.payload.creation.agent.provider;
  throw new Error(`Expected a created agent, got ${JSON.stringify(message)}`);
}

function failedCreationErrorCode(message: SessionOutboundMessage): string | undefined {
  if (message.type === "status" && message.payload.status === "agent_create_failed")
    return message.payload.errorCode;
  if (message.type === "agent.create.response" && message.payload.creation?.phase === "failed")
    return message.payload.creation.errorCode;
  throw new Error(`Expected a failed agent creation, got ${JSON.stringify(message)}`);
}

test.each(agentCreationRpcs)(
  "$type (idempotencyKey=$idempotencyKey) creates a Pi agent with a tool policy",
  async ({ type, idempotencyKey }) => {
    const directory = await mkdtemp(join(tmpdir(), "creation-tool-policy-"));
    const daemon = await createCreationDaemon({
      agentClients: { ...createTestAgentClients(), pi: createTestAgentClient("pi") },
    });
    const peer = await connectCreationPeer(daemon.port);
    try {
      const result = await peer.request({
        type,
        requestId: "tool-policy",
        ...(idempotencyKey ? { idempotencyKey } : {}),
        config: {
          provider: "pi",
          cwd: directory,
          toolPolicy: { preapproved: [{ kind: "tool", name: "bash" }], unmatched: "deny" },
        },
      });
      expect(createdAgentProvider(result)).toBe("pi");
    } finally {
      peer.close();
      await daemon.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  },
  60000,
);

const providerFailures = [
  {
    thrown: () =>
      new ProviderOptionsValidationError("codex", [{ path: ["effort"], message: "Invalid" }]),
    errorCode: "provider_options_invalid",
  },
  { thrown: () => new LaunchWrapUnsupportedError("codex"), errorCode: "launch_wrap_unsupported" },
  { thrown: () => new Error("Provider crashed"), errorCode: "unknown" },
];

test.each(
  agentCreationRpcs.flatMap(({ type, idempotencyKey }) =>
    providerFailures.map(({ thrown, errorCode }) => ({ type, idempotencyKey, thrown, errorCode })),
  ),
)(
  "$type (idempotencyKey=$idempotencyKey) reports $errorCode when the provider throws",
  async ({ type, idempotencyKey, thrown, errorCode }) => {
    const directory = await mkdtemp(join(tmpdir(), "creation-provider-error-"));
    const daemon = await createCreationDaemon({
      agentClients: createTestAgentClients({
        beforeCreateSession: async (config) => {
          if (!config.internal) throw thrown();
        },
      }),
    });
    const peer = await connectCreationPeer(daemon.port);
    try {
      const result = await peer.request({
        type,
        requestId: "provider-error",
        ...(idempotencyKey ? { idempotencyKey } : {}),
        config: { provider: "codex", cwd: directory },
      });
      expect(failedCreationErrorCode(result)).toBe(errorCode);
    } finally {
      peer.close();
      await daemon.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  },
  60000,
);

test("a keyed creation without a prompt that a shutdown interrupts after the agent is saved completes when retried", async () => {
  const root = await mkdtemp(join(tmpdir(), "creation-shutdown-"));
  const cwd = join(root, "project");
  await mkdir(cwd);
  const key = "hub-conversation-issue-1";
  const reachedPersistedAgent = deferred<void>();
  const releaseSession = deferred<void>();
  const base = createTestAgentClient("codex");
  // Hold the session after the manager saved the agent and before registration finishes.
  const heldClient: AgentClient = {
    provider: base.provider,
    capabilities: base.capabilities,
    createSession: async (config, launchContext) => {
      const session = await base.createSession(config, launchContext);
      if (config.internal) return session;
      const getAvailableModes = session.getAvailableModes.bind(session);
      session.getAvailableModes = async () => {
        reachedPersistedAgent.resolve(undefined);
        await releaseSession.promise;
        return getAvailableModes();
      };
      return session;
    },
    resumeSession: (handle, overrides, launchContext) =>
      base.resumeSession(handle, overrides, launchContext),
    fetchCatalog: (options) => base.fetchCatalog(options),
    isAvailable: () => base.isAvailable(),
  };
  const createRequest = (requestId: string) => ({
    type: "create_agent_request" as const,
    requestId,
    idempotencyKey: key,
    config: { provider: "codex", cwd },
  });
  const first = await createCreationDaemon({
    paseoHomeRoot: root,
    workDir: cwd,
    cleanup: false,
    agentClients: { codex: heldClient },
  });
  let second: Awaited<ReturnType<typeof createCreationDaemon>> | undefined;
  try {
    const peer = await connectCreationPeer(first.port);
    const interrupted = peer.request(createRequest("before-stop"));
    await reachedPersistedAgent.promise;
    first.daemon.agentManager.prepareForShutdown();
    releaseSession.resolve(undefined);
    const interruptedResult = await interrupted;
    expect(interruptedResult).toMatchObject({
      type: "status",
      payload: { status: "agent_create_failed", error: "Agent manager is shutting down" },
    });
    peer.close();
    await first.close();

    second = await createCreationDaemon({
      paseoHomeRoot: root,
      workDir: cwd,
      cleanup: false,
      agentClients: { codex: createTestAgentClient("codex") },
    });
    const retryPeer = await connectCreationPeer(second.port);
    const retried = await retryPeer.request(createRequest("after-restart"));
    retryPeer.close();
    expect(retried).toMatchObject({ type: "status", payload: { status: "agent_created" } });
  } finally {
    await second?.close();
    await first.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}, 60000);
