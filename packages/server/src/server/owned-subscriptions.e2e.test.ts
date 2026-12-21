import {
  MockLoadTestAgentClient,
  MockLoadTestAgentSession,
} from "./agent/providers/mock-load-test-agent.js";
import { createPaseoApi } from "@getpaseo/client";
import type { AgentManager } from "./agent/agent-manager.js";
import type { AgentStreamEvent } from "./agent/agent-sdk-types.js";
import { AgentStorage } from "./agent/agent-storage.js";
import { createTestLogger } from "../test-utils/test-logger.js";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import type { z } from "zod";
import { WebSocket, WebSocketServer } from "ws";
import { createServer } from "node:http";
import {
  decodeTerminalStreamFrame,
  encodeFileTransferFrame,
  FileTransferOpcode,
  TerminalStreamOpcode,
} from "@getpaseo/protocol/binary-frames/index";
import { DaemonClient } from "./test-utils/daemon-client.js";
import { createTestAgentClients } from "./test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "./test-utils/paseo-daemon.js";
import { withTimeout } from "../utils/promise-timeout.js";
import {
  SessionInboundMessageSchema,
  type SessionInboundMessage,
  type SessionOutboundMessage,
  type WSOutboundMessage,
} from "./messages.js";

class SubscriptionPeer {
  readonly frames: WSOutboundMessage[] = [];
  readonly binaryFrames: Uint8Array[] = [];

  private constructor(private readonly socket: WebSocket) {
    socket.on("message", (data, binary) => {
      if (!binary) this.frames.push(JSON.parse(data.toString()));
      else this.binaryFrames.push(new Uint8Array(data as Buffer));
    });
  }

  static async connect(
    port: number,
    clientId: string,
    capabilities: Record<string, unknown> = {},
  ): Promise<SubscriptionPeer> {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const peer = new SubscriptionPeer(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    socket.send(
      JSON.stringify({
        type: "hello",
        clientType: "browser",
        clientId,
        protocolVersion: 1,
        appVersion: "0.8.0",
        capabilities: { owned_subscriptions: true, ...capabilities },
      }),
    );
    await expect
      .poll(() =>
        peer.frames.some(
          (frame) =>
            frame.type === "session" &&
            frame.message.type === "status" &&
            frame.message.payload.status === "server_info",
        ),
      )
      .toBe(true);
    peer.frames.length = 0;
    return peer;
  }

  async request(message: z.input<typeof SessionInboundMessageSchema>): Promise<void> {
    this.socket.send(JSON.stringify({ type: "session", message }));
    await expect
      .poll(
        () =>
          this.frames.some(
            (frame) =>
              frame.type === "session" &&
              "payload" in frame.message &&
              "requestId" in frame.message.payload &&
              "requestId" in message &&
              frame.message.payload.requestId === message.requestId,
          ),
        // Diagnostics invoke external tools with their own multi-second deadlines.
        { timeout: 10_000 },
      )
      .toBe(true);
  }

  send(message: z.input<typeof SessionInboundMessageSchema>): void {
    this.socket.send(
      JSON.stringify({ type: "session", message: SessionInboundMessageSchema.parse(message) }),
    );
  }

  upload(requestId: string, text: string, fileName: string): void {
    this.socket.send(
      encodeFileTransferFrame({
        opcode: FileTransferOpcode.FileBegin,
        requestId,
        metadata: {
          mime: "text/plain",
          size: new TextEncoder().encode(text).byteLength,
          encoding: "binary",
          modifiedAt: "2026-09-09T00:00:00Z",
          fileName,
        },
      }),
    );
    this.socket.send(
      encodeFileTransferFrame({
        opcode: FileTransferOpcode.FileChunk,
        requestId,
        payload: new TextEncoder().encode(text),
      }),
    );
    this.socket.send(encodeFileTransferFrame({ opcode: FileTransferOpcode.FileEnd, requestId }));
  }

  close(): void {
    this.socket.terminate();
  }
}

function removedAgentIds(peer: SubscriptionPeer): string[] {
  return peer.frames.flatMap((frame) =>
    frame.type === "session" &&
    frame.message.type === "agent_update" &&
    frame.message.payload.kind === "remove"
      ? [frame.message.payload.agentId]
      : [],
  );
}

test("a pure list reply belongs only to its source socket in a shared logical session", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const peers: SubscriptionPeer[] = [];
  try {
    const idle = await SubscriptionPeer.connect(daemon.port, "shared-owned-session");
    peers.push(idle);
    const reader = await SubscriptionPeer.connect(daemon.port, "shared-owned-session");
    peers.push(reader);
    await reader.request({ type: "fetch_agents_request", requestId: "reader-snapshot" });
    await idle.request({ type: "ping", requestId: "idle-barrier", clientSentAt: 1 });
    expect(
      idle.frames.filter(
        (frame) => frame.type === "session" && frame.message.type === "fetch_agents_response",
      ),
    ).toEqual([]);
  } finally {
    for (const peer of peers) peer.close();
    await daemon.close();
  }
});

test("another client receives metadata updates after the agent runtime closes", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const url = `ws://127.0.0.1:${daemon.port}/ws`;
  const actor = new DaemonClient({ url });
  const observer = new DaemonClient({ url });
  try {
    await Promise.all([actor.connect(), observer.connect()]);
    await Promise.all([
      actor.fetchAgents({ subscribe: {} }),
      observer.fetchAgents({ subscribe: {} }),
    ]);
    const updates: SessionOutboundMessage[] = [];
    observer.subscribeRawMessages((message) => updates.push(message));
    const agent = await actor.createAgent({ provider: "codex", cwd: daemon.workDir });

    const received = (title: string, sample: string) =>
      updates.some(
        (message) =>
          message.type === "agent_update" &&
          message.payload.kind === "upsert" &&
          message.payload.agent.id === agent.id &&
          message.payload.agent.title === title &&
          message.payload.agent.labels.sample === sample,
      );

    await actor.updateAgent(agent.id, { name: "While live", labels: { sample: "live" } });
    await expect.poll(() => received("While live", "live")).toBe(true);

    const manager = daemon.daemon.agentManager;
    await manager.closeAgent(agent.id);
    expect(manager.getAgent(agent.id)).toBeNull();

    await actor.updateAgent(agent.id, { name: "While closed", labels: { sample: "closed" } });
    const fetched = await actor.fetchAgents();
    expect(fetched.entries.find((entry) => entry.agent.id === agent.id)?.agent).toMatchObject({
      title: "While closed",
      labels: { sample: "closed" },
    });
    expect(manager.getAgent(agent.id)).toBeNull();
    await expect.poll(() => received("While closed", "closed")).toBe(true);
  } finally {
    await Promise.all([actor.close(), observer.close()]);
    await daemon.close();
  }
});

test("combined filtered agent lists create independent server-owned observations", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const admin = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws`, appVersion: "0.8.0" });
  let peer: SubscriptionPeer | undefined;
  try {
    await admin.connect();
    const agent = await admin.createAgent({
      provider: "codex",
      cwd: daemon.workDir,
      title: "Before",
      labels: { role: "orchestrator" },
    });
    peer = await SubscriptionPeer.connect(daemon.port, "independent-agent-views");
    await peer.request({ type: "fetch_agents_request", requestId: "all", subscribe: {} });
    await peer.request({
      type: "fetch_agents_request",
      requestId: "filtered",
      filter: { labels: { role: "orchestrator" } },
      subscribe: {},
    });
    const snapshots = peer.frames.flatMap((frame) =>
      frame.type === "session" && frame.message.type === "fetch_agents_response"
        ? [frame.message.payload]
        : [],
    );
    expect(snapshots).toHaveLength(2);
    const [all, filtered] = snapshots;
    expect(typeof all.subscriptionId).toBe("string");
    expect(typeof filtered.subscriptionId).toBe("string");
    expect(all.subscriptionId).not.toBe(filtered.subscriptionId);
    await admin.updateAgent(agent.id, { name: "After", labels: { role: "worker" } });
    await expect
      .poll(
        () =>
          peer!.frames.flatMap((frame) =>
            frame.type === "session" && frame.message.type === "agent_update"
              ? [frame.message.payload]
              : [],
          ),
        { timeout: 5000 },
      )
      .toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            subscriptionId: all.subscriptionId,
            kind: "upsert",
            agent: expect.objectContaining({ id: agent.id, title: "After" }),
          }),
          expect.objectContaining({
            subscriptionId: filtered.subscriptionId,
            kind: "remove",
            agentId: agent.id,
          }),
        ]),
      );
    await peer.request({
      type: "subscription.release.request",
      requestId: "release-filtered",
      subscriptionId: filtered.subscriptionId!,
    });
    peer.frames.length = 0;
    await admin.updateAgent(agent.id, { name: "Still observed" });
    await expect
      .poll(
        () =>
          peer!.frames.flatMap((frame) =>
            frame.type === "session" && frame.message.type === "agent_update"
              ? [frame.message.payload]
              : [],
          ),
        { timeout: 5000 },
      )
      .toEqual([
        expect.objectContaining({
          subscriptionId: all.subscriptionId,
          kind: "upsert",
          agent: expect.objectContaining({ id: agent.id, title: "Still observed" }),
        }),
      ]);
  } finally {
    peer?.close();
    await admin.close();
    await daemon.close();
  }
});

test.each([
  {
    state: "live",
    prepare: async (_manager: AgentManager, _agentId: string) => {},
  },
  {
    state: "stored-only",
    prepare: (manager: AgentManager, agentId: string) => manager.closeAgent(agentId),
  },
])(
  "$state agent deletion reaches directory observers across logical sessions without broadcasting its reply",
  async ({ prepare }) => {
    const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
    const admin = new DaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
      appVersion: "0.8.0",
    });
    const peers: SubscriptionPeer[] = [];
    try {
      await admin.connect();
      const workspace = (
        await admin.createWorkspace({ source: { kind: "directory", path: daemon.workDir } })
      ).workspace;
      if (!workspace) throw new Error("Workspace creation failed");
      const removed = await admin.createAgent({
        provider: "codex",
        cwd: daemon.workDir,
        workspaceId: workspace.id,
      });
      const survivor = await admin.createAgent({
        provider: "codex",
        cwd: daemon.workDir,
        workspaceId: workspace.id,
      });
      const sentinel = path.join(daemon.workDir, "keep-project-file.txt");
      await writeFile(sentinel, "keep this project file\n");
      await prepare(daemon.daemon.agentManager, removed.id);
      const requester = await SubscriptionPeer.connect(daemon.port, "deletion-origin");
      const sibling = await SubscriptionPeer.connect(daemon.port, "deletion-origin");
      const observer = await SubscriptionPeer.connect(daemon.port, "deletion-observer");
      const legacy = await SubscriptionPeer.connect(daemon.port, "deletion-legacy", {
        owned_subscriptions: false,
      });
      peers.push(requester, sibling, observer, legacy);
      for (const [index, peer] of peers.entries()) {
        await peer.request({
          type: "fetch_agents_request",
          requestId: `directory-${index}`,
          subscribe: {},
        });
        const entries = peer.frames.flatMap((frame) =>
          frame.type === "session" && frame.message.type === "fetch_agents_response"
            ? frame.message.payload.entries.map((entry) => entry.agent.id)
            : [],
        );
        expect(entries.sort()).toEqual([removed.id, survivor.id].sort());
        peer.frames.length = 0;
      }
      await requester.request({
        type: "delete_agent_request",
        requestId: "delete-observed-agent",
        agentId: removed.id,
      });
      await expect
        .poll(() => peers.map(removedAgentIds))
        .toEqual([[removed.id], [removed.id], [removed.id], [removed.id]]);
      const replies = peers.map((peer) =>
        peer.frames.flatMap((frame) =>
          frame.type === "session" && frame.message.type === "agent_deleted"
            ? [frame.message.payload]
            : [],
        ),
      );
      expect(replies).toEqual([
        [{ agentId: removed.id, requestId: "delete-observed-agent" }],
        [],
        [],
        [],
      ]);
      expect(await daemon.daemon.agentStorage.get(removed.id)).toBeNull();
      expect((await daemon.daemon.agentStorage.get(survivor.id))?.id).toBe(survivor.id);
      expect(await readFile(sentinel, "utf8")).toBe("keep this project file\n");
    } finally {
      for (const peer of peers) peer.close();
      await admin.close();
      await daemon.close();
    }
  },
);

test("workspace filters and identical queries coexist until their own release", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const admin = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws`, appVersion: "0.8.0" });
  let peer: SubscriptionPeer | undefined;
  try {
    await admin.connect();
    const aDir = path.join(daemon.workDir, "a");
    const bDir = path.join(daemon.workDir, "b");
    await mkdir(aDir);
    await mkdir(bDir);
    const a = (await admin.createWorkspace({ source: { kind: "directory", path: aDir } }))
      .workspace!;
    const b = (await admin.createWorkspace({ source: { kind: "directory", path: bDir } }))
      .workspace!;
    peer = await SubscriptionPeer.connect(daemon.port, "independent-workspace-views");
    await peer.request({
      type: "fetch_workspaces_request",
      requestId: "a",
      filter: { projectId: a.projectId },
      subscribe: {},
    });
    await peer.request({
      type: "fetch_workspaces_request",
      requestId: "b",
      filter: { projectId: b.projectId },
      subscribe: {},
    });
    await peer.request({
      type: "fetch_workspaces_request",
      requestId: "b-copy",
      filter: { projectId: b.projectId },
      subscribe: {},
    });
    const snapshots = peer.frames.flatMap((frame) =>
      frame.type === "session" && frame.message.type === "fetch_workspaces_response"
        ? [frame.message.payload]
        : [],
    );
    expect(snapshots).toHaveLength(3);
    const ids = snapshots.map((snapshot) => snapshot.subscriptionId!);
    expect(new Set(ids).size).toBe(3);
    await peer.request({
      type: "subscription.release.request",
      requestId: "release-b",
      subscriptionId: ids[1],
    });
    await admin.setWorkspaceTitle(a.id, "A updated");
    await admin.setWorkspaceTitle(b.id, "B updated");
    await expect
      .poll(
        () =>
          peer!.frames.flatMap((frame) =>
            frame.type === "session" && frame.message.type === "workspace_update"
              ? [frame.message.payload]
              : [],
          ),
        { timeout: 5000 },
      )
      .toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            subscriptionId: ids[0],
            kind: "upsert",
            workspace: expect.objectContaining({ id: a.id, name: "A updated" }),
          }),
          expect.objectContaining({
            subscriptionId: ids[2],
            kind: "upsert",
            workspace: expect.objectContaining({ id: b.id, name: "B updated" }),
          }),
        ]),
      );
    expect(
      peer.frames.filter(
        (frame) =>
          frame.type === "session" &&
          frame.message.type === "workspace_update" &&
          "subscriptionId" in frame.message.payload &&
          frame.message.payload.subscriptionId === ids[1],
      ),
    ).toEqual([]);
  } finally {
    peer?.close();
    await admin.close();
    await daemon.close();
  }
});

test("label lists are pure and label observers have independent lifetimes", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const admin = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws`, appVersion: "0.8.0" });
  let peer: SubscriptionPeer | undefined;
  try {
    await admin.connect();
    const workspace = (
      await admin.createWorkspace({ source: { kind: "directory", path: daemon.workDir } })
    ).workspace!;
    peer = await SubscriptionPeer.connect(daemon.port, "label-views");
    await peer.request({ type: "workspace.label.list.request", requestId: "plain" });
    await peer.request({ type: "workspace.label.list.request", requestId: "first", subscribe: {} });
    await peer.request({
      type: "workspace.label.list.request",
      requestId: "second",
      subscribe: {},
    });
    const snapshots = peer.frames.flatMap((frame) =>
      frame.type === "session" && frame.message.type === "workspace.label.list.response"
        ? [frame.message.payload]
        : [],
    );
    expect(snapshots).toHaveLength(3);
    expect(snapshots[0]).not.toHaveProperty("subscriptionId");
    const first = snapshots[1] as (typeof snapshots)[number] & { subscriptionId: string };
    const second = snapshots[2] as (typeof snapshots)[number] & { subscriptionId: string };
    expect(typeof first.subscriptionId).toBe("string");
    expect(first.subscriptionId).not.toBe(second.subscriptionId);
    await peer.request({
      type: "subscription.release.request",
      requestId: "release",
      subscriptionId: first.subscriptionId,
    });
    peer.frames.length = 0;
    await peer.request({
      type: "workspace.label.assignment.set.request",
      requestId: "assign",
      workspaceId: workspace.id,
      label: { name: "QA", color: "blue" },
      assigned: true,
    });
    await expect
      .poll(() =>
        peer!.frames.flatMap((frame) =>
          frame.type === "session" && frame.message.type === "workspace.label.update"
            ? [frame.message.payload]
            : [],
        ),
      )
      .toEqual([
        expect.objectContaining({
          kind: "upsert",
          subscriptionId: second.subscriptionId,
          label: { name: "QA", color: "blue" },
        }),
      ]);
  } finally {
    peer?.close();
    await admin.close();
    await daemon.close();
  }
});

test("identical file observations get server IDs and release independently", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  let peer: SubscriptionPeer | undefined;
  try {
    await writeFile(path.join(daemon.workDir, "observed.txt"), "before");
    peer = await SubscriptionPeer.connect(daemon.port, "file-observers");
    await peer.request({
      type: "fs.file.subscribe.request",
      requestId: "file-a",
      cwd: daemon.workDir,
      path: "observed.txt",
    });
    await peer.request({
      type: "fs.file.subscribe.request",
      requestId: "file-b",
      cwd: daemon.workDir,
      path: "observed.txt",
    });
    const snapshots = peer.frames.flatMap((frame) =>
      frame.type === "session" && frame.message.type === "fs.file.subscribe.response"
        ? [frame.message.payload]
        : [],
    );
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0].subscriptionId).not.toBe(snapshots[1].subscriptionId);
    await peer.request({
      type: "subscription.release.request",
      requestId: "release-file-a",
      subscriptionId: snapshots[0].subscriptionId,
    });
    peer.frames.length = 0;
    await writeFile(path.join(daemon.workDir, "observed.txt"), "after");
    await expect
      .poll(
        () =>
          peer!.frames.flatMap((frame) =>
            frame.type === "session" && frame.message.type === "fs.file.update"
              ? [frame.message.payload]
              : [],
          ),
        { timeout: 5000 },
      )
      .toEqual([
        expect.objectContaining({
          subscriptionId: snapshots[1].subscriptionId,
          version: expect.objectContaining({ status: "ready" }),
        }),
      ]);
  } finally {
    peer?.close();
    await daemon.close();
  }
});

test("checkout diff reads are snapshots and identical observers release independently", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  let peer: SubscriptionPeer | undefined;
  try {
    const cwd = daemon.workDir;
    execFileSync("git", ["init", "-q", "--initial-branch=main", cwd]);
    await writeFile(path.join(cwd, "tracked.txt"), "before\n");
    execFileSync("git", ["-C", cwd, "add", "tracked.txt"]);
    execFileSync("git", [
      "-C",
      cwd,
      "-c",
      "user.name=QA",
      "-c",
      "user.email=qa@example.invalid",
      "commit",
      "-qm",
      "Initial",
    ]);
    peer = await SubscriptionPeer.connect(daemon.port, "diff-observers");
    await peer.request({
      type: "checkout.diff.get.request",
      requestId: "read",
      cwd,
      compare: { mode: "uncommitted" },
    });
    await peer.request({
      type: "subscribe_checkout_diff_request",
      requestId: "diff-a",
      cwd,
      compare: { mode: "uncommitted" },
    });
    await peer.request({
      type: "subscribe_checkout_diff_request",
      requestId: "diff-b",
      cwd,
      compare: { mode: "uncommitted" },
    });
    const snapshots = peer.frames.flatMap((frame) =>
      frame.type === "session" && frame.message.type === "subscribe_checkout_diff_response"
        ? [frame.message.payload]
        : [],
    );
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0].subscriptionId).not.toBe(snapshots[1].subscriptionId);
    await peer.request({
      type: "subscription.release.request",
      requestId: "release-diff-a",
      subscriptionId: snapshots[0].subscriptionId,
    });
    peer.frames.length = 0;
    await writeFile(path.join(cwd, "tracked.txt"), "after\n");
    await expect
      .poll(
        () =>
          peer!.frames.flatMap((frame) =>
            frame.type === "session" &&
            frame.message.type === "checkout_diff_update" &&
            frame.message.payload.files.length > 0
              ? [frame.message.payload]
              : [],
          ),
        { timeout: 10000 },
      )
      .toEqual([
        expect.objectContaining({
          subscriptionId: snapshots[1].subscriptionId,
          error: null,
          files: [expect.objectContaining({ path: "tracked.txt" })],
        }),
      ]);
  } finally {
    peer?.close();
    await daemon.close();
  }
});

test("event-category observations use independent IDs without enabling other categories", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const admin = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws`, appVersion: "0.8.0" });
  let peer: SubscriptionPeer | undefined;
  try {
    await admin.connect();
    peer = await SubscriptionPeer.connect(daemon.port, "event-observers");
    await peer.request({
      type: "session.events.set_subscription.request",
      requestId: "events-a",
      events: ["project.update"],
    });
    await peer.request({
      type: "session.events.set_subscription.request",
      requestId: "events-b",
      events: ["project.update"],
    });
    const snapshots = peer.frames.flatMap((frame) =>
      frame.type === "session" && frame.message.type === "session.events.set_subscription.response"
        ? [frame.message.payload]
        : [],
    );
    expect(snapshots).toHaveLength(2);
    const ids = snapshots.map(
      (snapshot) => (snapshot as typeof snapshot & { subscriptionId: string }).subscriptionId,
    );
    expect(ids.every((id) => typeof id === "string")).toBe(true);
    expect(ids[0]).not.toBe(ids[1]);
    await peer.request({
      type: "subscription.release.request",
      requestId: "release-events-a",
      subscriptionId: ids[0],
    });
    peer.frames.length = 0;
    await admin.createWorkspace({ source: { kind: "directory", path: daemon.workDir } });
    await expect
      .poll(
        () =>
          peer!.frames.flatMap((frame) =>
            frame.type === "session" && frame.message.type === "project.update"
              ? [frame.message.payload]
              : [],
          ),
        { timeout: 5000 },
      )
      .toEqual(
        expect.arrayContaining([
          expect.objectContaining({ subscriptionId: ids[1], kind: "upsert" }),
        ]),
      );
    expect(
      peer.frames.filter(
        (frame) => frame.type === "session" && frame.message.type !== "project.update",
      ),
    ).toEqual([]);
  } finally {
    peer?.close();
    await admin.close();
    await daemon.close();
  }
});

test("timeline observers for the same agent survive an independent release", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const admin = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws`, appVersion: "0.8.0" });
  let peer: SubscriptionPeer | undefined;
  try {
    await admin.connect();
    const agent = await admin.createAgent({
      provider: "codex",
      cwd: daemon.workDir,
      title: "Timeline",
    });
    peer = await SubscriptionPeer.connect(daemon.port, "timeline-observers");
    await peer.request({
      type: "agent.timeline.set_subscription.request",
      requestId: "timeline-a",
      agentIds: [agent.id],
    });
    await peer.request({
      type: "agent.timeline.set_subscription.request",
      requestId: "timeline-b",
      agentIds: [agent.id],
    });
    const snapshots = peer.frames.flatMap((frame) =>
      frame.type === "session" && frame.message.type === "agent.timeline.set_subscription.response"
        ? [frame.message.payload]
        : [],
    );
    expect(snapshots).toHaveLength(2);
    const ids = snapshots.map(
      (snapshot) => (snapshot as typeof snapshot & { subscriptionId: string }).subscriptionId,
    );
    expect(ids.every((id) => typeof id === "string")).toBe(true);
    expect(ids[0]).not.toBe(ids[1]);
    await peer.request({
      type: "subscription.release.request",
      requestId: "release-timeline-a",
      subscriptionId: ids[0],
    });
    peer.frames.length = 0;
    await admin.sendMessage(agent.id, "An observed turn");
    await expect
      .poll(
        () =>
          peer!.frames.filter(
            (frame) => frame.type === "session" && frame.message.type === "agent_stream",
          ).length,
        { timeout: 5000 },
      )
      .toBeGreaterThan(0);
    const updates = peer.frames.flatMap((frame) =>
      frame.type === "session" && frame.message.type === "agent_stream"
        ? [frame.message.payload]
        : [],
    );
    expect(
      updates.every(
        (update) =>
          "subscriptionId" in update &&
          update.subscriptionId === ids[1] &&
          update.agentId === agent.id,
      ),
    ).toBe(true);
  } finally {
    peer?.close();
    await admin.close();
    await daemon.close();
  }
});

test("same-workspace terminal directory observers do not share a teardown slot", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const admin = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws`, appVersion: "0.8.0" });
  let peer: SubscriptionPeer | undefined;
  try {
    await admin.connect();
    const workspace = (
      await admin.createWorkspace({ source: { kind: "directory", path: daemon.workDir } })
    ).workspace!;
    peer = await SubscriptionPeer.connect(daemon.port, "terminal-directory-observers");
    await peer.request({
      type: "subscribe_terminals_request",
      requestId: "terminals-a",
      cwd: daemon.workDir,
      workspaceId: workspace.id,
    });
    await peer.request({
      type: "subscribe_terminals_request",
      requestId: "terminals-b",
      cwd: daemon.workDir,
      workspaceId: workspace.id,
    });
    const snapshots = peer.frames.flatMap((frame) =>
      frame.type === "session" && frame.message.type === "terminals_changed"
        ? [frame.message.payload]
        : [],
    );
    expect(snapshots).toHaveLength(2);
    const ids = snapshots.map(
      (snapshot) => (snapshot as typeof snapshot & { subscriptionId: string }).subscriptionId,
    );
    expect(ids.every((id) => typeof id === "string")).toBe(true);
    expect(ids[0]).not.toBe(ids[1]);
    await peer.request({
      type: "subscription.release.request",
      requestId: "release-terminals-a",
      subscriptionId: ids[0],
    });
    peer.frames.length = 0;
    const result = await admin.createTerminal(daemon.workDir, "Observed terminal", undefined, {
      workspaceId: workspace.id,
      command: process.execPath,
      args: ["-e", "process.stdin.on('data', data => process.stdout.write(data))"],
    });
    expect(result.error).toBe(null);
    await expect
      .poll(
        () =>
          peer!.frames.flatMap((frame) =>
            frame.type === "session" && frame.message.type === "terminals_changed"
              ? [frame.message.payload]
              : [],
          ),
        { timeout: 5000 },
      )
      .toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            subscriptionId: ids[1],
            workspaceId: workspace.id,
            terminals: [expect.objectContaining({ id: result.terminal!.id })],
          }),
        ]),
      );
    const updates = peer.frames.flatMap((frame) =>
      frame.type === "session" && frame.message.type === "terminals_changed"
        ? [frame.message.payload]
        : [],
    );
    expect(
      updates.every((update) => "subscriptionId" in update && update.subscriptionId === ids[1]),
    ).toBe(true);
    await admin.killTerminal(result.terminal!.id);
  } finally {
    peer?.close();
    await admin.close();
    await daemon.close();
  }
});

test.each([false, true])(
  "terminal output has separate server IDs and binary slots, including in a shared session (chunked=%s)",
  async (chunked) => {
    const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
    const admin = new DaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
      appVersion: "0.8.0",
    });
    const peers: SubscriptionPeer[] = [];
    try {
      await admin.connect();
      const workspace = (
        await admin.createWorkspace({ source: { kind: "directory", path: daemon.workDir } })
      ).workspace!;
      const result = await admin.createTerminal(daemon.workDir, "Output ownership", undefined, {
        workspaceId: workspace.id,
        command: process.execPath,
        args: ["-e", "process.stdin.on('data', data => process.stdout.write(data))"],
      });
      expect(result.error).toBe(null);
      const idle = await SubscriptionPeer.connect(daemon.port, "terminal-output-session", {
        terminal_chunked_replay: chunked,
      });
      peers.push(idle);
      const peer = await SubscriptionPeer.connect(daemon.port, "terminal-output-session", {
        terminal_chunked_replay: chunked,
      });
      peers.push(peer);
      for (const requestId of ["output-a", "output-b"]) {
        await peer.request({
          type: "subscribe_terminal_request",
          requestId,
          terminalId: result.terminal!.id,
        });
      }
      const replies = peer.frames.flatMap((frame) =>
        frame.type === "session" &&
        frame.message.type === "subscribe_terminal_response" &&
        frame.message.payload.error === null
          ? [frame.message.payload]
          : [],
      );
      expect(replies).toHaveLength(2);
      const ids = replies.map(
        (reply) => (reply as typeof reply & { subscriptionId: string }).subscriptionId,
      );
      expect(ids.every((id) => typeof id === "string")).toBe(true);
      expect(ids[0]).not.toBe(ids[1]);
      expect(replies[0].slot).not.toBe(replies[1].slot);
      await expect
        .poll(() =>
          peer.binaryFrames
            .map(decodeTerminalStreamFrame)
            .filter(
              (frame) =>
                frame?.opcode ===
                (chunked ? TerminalStreamOpcode.ReplayEnd : TerminalStreamOpcode.Restore),
            )
            .map((frame) => frame!.slot),
        )
        .toEqual(expect.arrayContaining(replies.map((reply) => reply.slot)));
      expect(idle.binaryFrames).toEqual([]);
      await peer.request({
        type: "subscription.release.request",
        requestId: "release-output-a",
        subscriptionId: ids[0],
      });
      peer.binaryFrames.length = 0;
      admin.sendTerminalInput(result.terminal!.id, { type: "input", data: "remaining-observer\n" });
      await expect
        .poll(
          () =>
            peer.binaryFrames
              .map(decodeTerminalStreamFrame)
              .filter((frame) => frame?.opcode === TerminalStreamOpcode.Output)
              .map((frame) => Buffer.from(frame!.payload).toString())
              .join(""),
          { timeout: 5000 },
        )
        .toContain("remaining-observer");
      expect(
        peer.binaryFrames
          .map(decodeTerminalStreamFrame)
          .every((frame) => frame?.slot === replies[1].slot),
      ).toBe(true);
      expect(idle.binaryFrames).toEqual([]);
      await admin.killTerminal(result.terminal!.id);
    } finally {
      for (const peer of peers) peer.close();
      await admin.close();
      await daemon.close();
    }
  },
);

test("a modern connection and pure reads retain no client observation producers", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  let peer: SubscriptionPeer | undefined;
  try {
    peer = await SubscriptionPeer.connect(daemon.port, "no-demand-producers");
    await peer.request({ type: "fetch_agents_request", requestId: "plain-agents" });
    await peer.request({ type: "fetch_workspaces_request", requestId: "plain-workspaces" });
    await peer.request({ type: "workspace.label.list.request", requestId: "plain-labels" });
    await peer.request({ type: "list_terminals_request", requestId: "plain-terminals" });
    await peer.request({ type: "diagnostics.request", requestId: "producer-diagnostics" });
    const diagnostic = peer.frames.flatMap((frame) =>
      frame.type === "session" && frame.message.type === "diagnostics.response"
        ? [frame.message.payload.diagnostic]
        : [],
    )[0];
    expect(diagnostic).toContain("Session observations");
    expect(diagnostic).toContain("Registrations: 0");
    expect(diagnostic).toContain("Producer listeners: 0");
    expect(diagnostic).toContain("Git observations: 0");
  } finally {
    peer?.close();
    await daemon.close();
  }
});

test("config changes require their own event demand and cannot escape to an idle socket", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const admin = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws`, appVersion: "0.8.0" });
  const peers: SubscriptionPeer[] = [];
  try {
    await admin.connect();
    const idle = await SubscriptionPeer.connect(daemon.port, "config-session");
    peers.push(idle);
    const observer = await SubscriptionPeer.connect(daemon.port, "config-session");
    peers.push(observer);
    await observer.request({
      type: "session.events.set_subscription.request",
      requestId: "config-feed",
      events: ["status.daemon_config_changed"],
    });
    await admin.patchDaemonConfig({ autoArchiveAfterMerge: true });
    await expect
      .poll(() =>
        observer.frames.some(
          (frame) =>
            frame.type === "session" &&
            frame.message.type === "status" &&
            frame.message.payload.status === "daemon_config_changed",
        ),
      )
      .toBe(true);
    expect(idle.frames).toEqual([]);
    const changes = observer.frames.flatMap((frame) =>
      frame.type === "session" && frame.message.type === "status" ? [frame.message.payload] : [],
    );
    expect(
      changes.every(
        (change) =>
          change.status === "daemon_config_changed" && typeof change.subscriptionId === "string",
      ),
    ).toBe(true);
  } finally {
    for (const peer of peers) peer.close();
    await admin.close();
    await daemon.close();
  }
});

test("a config change push carries profiles with the legacy featureValues the unchanged app reads", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const admin = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws`, appVersion: "0.8.0" });
  let observer: SubscriptionPeer | undefined;
  try {
    await admin.connect();
    await admin.patchDaemonConfig({
      agentProfiles: [
        { id: "p", name: "P", provider: "codex", options: {}, featureValues: { plan_mode: true } },
      ],
    });
    observer = await SubscriptionPeer.connect(daemon.port, "config-push-session");
    await observer.request({
      type: "session.events.set_subscription.request",
      requestId: "config-feed",
      events: ["status.daemon_config_changed"],
    });

    await admin.patchDaemonConfig({ autoArchiveAfterMerge: true });

    const peer = observer;
    await expect
      .poll(() =>
        peer.frames.flatMap((frame) =>
          frame.type === "session" &&
          frame.message.type === "status" &&
          frame.message.payload.status === "daemon_config_changed"
            ? [frame.message.payload.config?.agentProfiles?.[0]?.featureValues]
            : [],
        ),
      )
      .toEqual([{ plan_mode: true }]);
  } finally {
    observer?.close();
    await admin.close();
    await daemon.close();
  }
});

test("status-shaped operation replies use actual source request provenance", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const peers: SubscriptionPeer[] = [];
  try {
    const idle = await SubscriptionPeer.connect(daemon.port, "status-reply-session");
    peers.push(idle);
    const actor = await SubscriptionPeer.connect(daemon.port, "status-reply-session");
    peers.push(actor);
    await actor.request({
      type: "create_agent_request",
      requestId: "created-status",
      config: { provider: "codex", cwd: daemon.workDir },
    });
    expect(actor.frames).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "session",
          message: expect.objectContaining({
            type: "status",
            payload: expect.objectContaining({
              status: "agent_created",
              requestId: "created-status",
            }),
          }),
        }),
      ]),
    );
    expect(idle.frames).toEqual([]);
    await actor.request({ type: "schedule/list", requestId: "schedule-list" });
    expect(idle.frames).toEqual([]);
  } finally {
    for (const peer of peers) peer.close();
    await daemon.close();
  }
});

test("browser capability advertisement is passive and explicit hosts own command delivery", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const peers: SubscriptionPeer[] = [];
  try {
    const capability = { hostKind: "QA browser", supportedCommands: ["list_tabs"] };
    const idle = await SubscriptionPeer.connect(daemon.port, "browser-host-session", {
      browser_host: capability,
    });
    peers.push(idle);
    expect(daemon.daemon.browserToolsBroker.getRegisteredClientCount()).toBe(0);
    const host = await SubscriptionPeer.connect(daemon.port, "browser-host-session", {
      browser_host: capability,
    });
    peers.push(host);
    await host.request({
      type: "browser.host.register.request",
      requestId: "host-register",
      hostKind: capability.hostKind,
      supportedCommands: ["list_tabs"],
    });
    expect(daemon.daemon.browserToolsBroker.getRegisteredClientCount()).toBe(1);
    const pending = daemon.daemon.browserToolsBroker.execute({
      command: { command: "list_tabs", args: {} },
    });
    await expect
      .poll(() =>
        host.frames.some(
          (frame) =>
            frame.type === "session" && frame.message.type === "browser.automation.execute.request",
        ),
      )
      .toBe(true);
    expect(idle.frames).toEqual([]);
    const registration = host.frames.flatMap((frame) =>
      frame.type === "session" && frame.message.type === "browser.host.register.response"
        ? [frame.message.payload]
        : [],
    )[0];
    await host.request({
      type: "subscription.release.request",
      requestId: "release-host",
      subscriptionId: registration.subscriptionId,
    });
    expect(daemon.daemon.browserToolsBroker.getRegisteredClientCount()).toBe(0);
    expect(daemon.daemon.browserToolsBroker.getPendingRequestCount()).toBe(0);
    await expect(pending).resolves.toMatchObject({ ok: false, error: { code: "browser_no_host" } });
  } finally {
    for (const peer of peers) peer.close();
    await daemon.close();
  }
});

test("adding raw client listeners does not create server observation demand", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.8.0",
    capabilities: { owned_subscriptions: true },
  });
  try {
    await client.connect();
    const off = client.on("project.update", () => {});
    const all = client.subscribe(() => {});
    await client.ping();
    const { diagnostic } = await client.collectDiagnostics();
    expect(diagnostic).toContain("Registrations: 0");
    expect(diagnostic).toContain("Producer listeners: 0");
    off();
    all();
  } finally {
    await client.close();
    await daemon.close();
  }
});

test("upload operations with identical request IDs belong to their source sockets", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const peers: SubscriptionPeer[] = [];
  try {
    const a = await SubscriptionPeer.connect(daemon.port, "upload-shared-session");
    peers.push(a);
    const b = await SubscriptionPeer.connect(daemon.port, "upload-shared-session");
    peers.push(b);
    const idle = await SubscriptionPeer.connect(daemon.port, "upload-shared-session");
    peers.push(idle);
    a.send({
      type: "file.upload.request",
      requestId: "same-upload",
      fileName: "a.txt",
      mimeType: "text/plain",
      size: 5,
      modifiedAt: "2026-09-09T00:00:00Z",
    });
    b.send({
      type: "file.upload.request",
      requestId: "same-upload",
      fileName: "b.txt",
      mimeType: "text/plain",
      size: 5,
      modifiedAt: "2026-09-09T00:00:00Z",
    });
    await a.request({ type: "ping", requestId: "a-upload-begun", clientSentAt: 1 });
    await b.request({ type: "ping", requestId: "b-upload-begun", clientSentAt: 1 });
    a.upload("same-upload", "alpha", "a.txt");
    b.upload("same-upload", "bravo", "b.txt");
    const uploads = (peer: SubscriptionPeer) =>
      peer.frames.flatMap((frame) =>
        frame.type === "session" && frame.message.type === "file.upload.response"
          ? [frame.message.payload]
          : [],
      );
    await expect
      .poll(() => uploads(a))
      .toEqual([
        expect.objectContaining({
          error: null,
          file: expect.objectContaining({ fileName: "a.txt" }),
        }),
      ]);
    await expect
      .poll(() => uploads(b))
      .toEqual([
        expect.objectContaining({
          error: null,
          file: expect.objectContaining({ fileName: "b.txt" }),
        }),
      ]);
    expect(uploads(a)[0]?.file?.id).not.toBe(uploads(b)[0]?.file?.id);
    expect(uploads(idle)).toEqual([]);
  } finally {
    peers.forEach((peer) => peer.close());
    await daemon.close();
  }
});

test("notification ownership is separate from data demand and another socket's focus", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const admin = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws`, appVersion: "0.8.0" });
  const peers: SubscriptionPeer[] = [];
  try {
    await admin.connect();
    const workspace = (
      await admin.createWorkspace({ source: { kind: "directory", path: daemon.workDir } })
    ).workspace;
    if (!workspace) throw new Error("Workspace creation failed");
    const agent = await admin.createAgent({
      provider: "codex",
      cwd: daemon.workDir,
      workspaceId: workspace.id,
      title: "Attention",
    });
    const observer = await SubscriptionPeer.connect(daemon.port, "attention-sources");
    const passive = await SubscriptionPeer.connect(daemon.port, "attention-sources");
    peers.push(observer, passive);
    for (const requestId of ["data-a", "data-b", "notifications"]) {
      await observer.request({
        type: "session.events.set_subscription.request",
        requestId,
        events: ["agent_attention_required"],
        notifications: requestId === "notifications",
      });
    }
    const snapshots = observer.frames.flatMap((frame) =>
      frame.type === "session" && frame.message.type === "session.events.set_subscription.response"
        ? [frame.message.payload]
        : [],
    );
    const notificationId = snapshots.find(
      (snapshot) => snapshot.requestId === "notifications",
    )!.subscriptionId;
    observer.send({
      type: "client_heartbeat",
      deviceType: "web",
      focusedAgentId: null,
      lastActivityAt: new Date().toISOString(),
      appVisible: true,
    });
    passive.send({
      type: "client_heartbeat",
      deviceType: "web",
      focusedAgentId: agent.id,
      lastActivityAt: new Date().toISOString(),
      appVisible: true,
    });
    await passive.request({ type: "ping", requestId: "focused-barrier", clientSentAt: 1 });
    observer.frames.length = 0;
    passive.frames.length = 0;
    await admin.sendMessage(agent.id, "Complete a turn");
    const updates = () =>
      observer.frames.flatMap((frame) =>
        frame.type === "session" && frame.message.type === "agent_attention_required"
          ? [frame.message.payload]
          : [],
      );
    await expect.poll(() => updates().length, { timeout: 10000 }).toBe(3);
    expect(
      updates()
        .filter((update) => update.shouldNotify)
        .map((update) => update.subscriptionId),
    ).toEqual([notificationId]);
    expect(new Set(updates().map((update) => update.subscriptionId))).toEqual(
      new Set(snapshots.map((snapshot) => snapshot.subscriptionId)),
    );
    expect(
      passive.frames.filter(
        (frame) => frame.type === "session" && frame.message.type === "agent_attention_required",
      ),
    ).toEqual([]);
  } finally {
    for (const peer of peers) peer.close();
    await admin.close();
    await daemon.close();
  }
});

test("protocol rejection is a source-only control reply on modern connections", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const peers: SubscriptionPeer[] = [];
  try {
    const sender = await SubscriptionPeer.connect(daemon.port, "invalid-message-sources");
    const idle = await SubscriptionPeer.connect(daemon.port, "invalid-message-sources");
    peers.push(sender, idle);
    await sender.request({
      type: "fetch_agents_request",
      requestId: "invalid-query",
      scope: 42,
    } as unknown as SessionInboundMessage);
    const replies = sender.frames.flatMap((frame) =>
      frame.type === "session" && frame.message.type === "rpc_error" ? [frame.message.payload] : [],
    );
    expect(replies).toEqual([
      expect.objectContaining({ requestId: "invalid-query", requestType: "fetch_agents_request" }),
    ]);
    expect(idle.frames).toEqual([]);
  } finally {
    for (const peer of peers) peer.close();
    await daemon.close();
  }
});

test("dictation failure belongs only to its requesting source and releases speech demand", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const peers: SubscriptionPeer[] = [];
  try {
    const requester = await SubscriptionPeer.connect(daemon.port, "speech-sources");
    const idle = await SubscriptionPeer.connect(daemon.port, "speech-sources");
    peers.push(requester, idle);
    requester.send({
      type: "dictation_stream_start",
      dictationId: "same-dictation",
      format: "audio/pcm;rate=16000;bits=16",
    });
    await expect
      .poll(() =>
        requester.frames.some(
          (frame) => frame.type === "session" && frame.message.type === "dictation_stream_error",
        ),
      )
      .toBe(true);
    expect(idle.frames).toEqual([]);
    await requester.request({ type: "diagnostics.request", requestId: "speech-producers" });
    const report = requester.frames.flatMap((frame) =>
      frame.type === "session" && frame.message.type === "diagnostics.response"
        ? [frame.message.payload.diagnostic]
        : [],
    )[0];
    expect(report).toContain("Registrations: 0");
    expect(report).toContain("Producer listeners: 0");
  } finally {
    for (const peer of peers) peer.close();
    await daemon.close();
  }
});

test("a tool-only turn uses the generic finish notification", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  const bodies: string[] = [];
  const unsubscribe = client.onAgentAttentionRequired((event) => {
    if (event.reason === "finished" && event.notification) bodies.push(event.notification.body);
  });

  try {
    await client.connect();
    await client.observeEvents(["agent_attention_required"], { notifications: true }).ready;
    const agent = await client.createAgent({
      provider: "claude",
      cwd: daemon.workDir,
      modeId: "bypassPermissions",
    });

    await client.sendMessage(agent.id, "Respond with exactly: Previous report is ready.");
    await expect.poll(() => bodies).toEqual(["Previous report is ready."]);
    await client.clearAgentAttention(agent.id);

    await client.sendMessage(agent.id, "Run echo hello without replying");
    await expect.poll(() => bodies.length).toBe(2);
    expect(bodies[1]).toBe("Finished working.");
  } finally {
    unsubscribe();
    await client.close();
    await daemon.close();
  }
});

test("background finish notifications preview only the completed turn", async () => {
  class BackgroundSession extends MockLoadTestAgentSession {
    private readonly subscribers = new Set<Parameters<MockLoadTestAgentSession["subscribe"]>[0]>();
    model: string | undefined;

    override subscribe(callback: Parameters<MockLoadTestAgentSession["subscribe"]>[0]) {
      const unsubscribe = super.subscribe(callback);
      this.subscribers.add(callback);
      return () => {
        this.subscribers.delete(callback);
        unsubscribe();
      };
    }

    override async getRuntimeInfo() {
      const info = await super.getRuntimeInfo();
      return { ...info, model: this.model ?? info.model };
    }

    publish(event: AgentStreamEvent) {
      for (const subscriber of this.subscribers) subscriber(event);
    }
  }

  class BackgroundClient extends MockLoadTestAgentClient {
    session!: BackgroundSession;

    override async createSession(config: Parameters<MockLoadTestAgentClient["createSession"]>[0]) {
      this.session = new BackgroundSession({ config, sessionId: "background-notifications" });
      return this.session;
    }
  }

  const provider = new BackgroundClient();
  const daemon = await createTestPaseoDaemon({
    mcpEnabled: false,
    isDev: true,
    agentClients: { mock: provider },
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  const bodies: string[] = [];
  const unsubscribe = client.onAgentAttentionRequired((event) => {
    if (event.reason === "finished" && event.notification) bodies.push(event.notification.body);
  });

  try {
    await client.connect();
    await client.observeEvents(["agent_attention_required"], { notifications: true }).ready;
    const agent = await client.createAgent({ provider: "mock", cwd: daemon.workDir });

    for (const [turnId, reply, model, expectedBody] of [
      ["first", "Previous report is ready.", undefined, "Previous report is ready."],
      ["silent", undefined, undefined, "Finished working."],
      ["latest", "The new report is ready.", "changed-model", "The new report is ready."],
    ] as const) {
      const index = bodies.length;
      const session = provider.session;
      session.publish({ type: "turn_started", provider: "mock", turnId });
      await expect
        .poll(async () => (await client.fetchAgent(agent.id))?.agent.status)
        .toBe("running");
      if (reply) {
        session.publish({
          type: "timeline",
          provider: "mock",
          turnId,
          item: { type: "assistant_message", text: reply },
        });
      }
      session.model = model;
      session.publish({
        type: "turn_completed",
        provider: "mock",
        turnId,
        usage: { inputTokens: 1, outputTokens: 1 },
      });
      await expect.poll(() => bodies.length).toBe(index + 1);
      expect(bodies[index]).toBe(expectedBody);
      await client.clearAgentAttention(agent.id);
    }
  } finally {
    unsubscribe();
    await client.close();
    await daemon.close();
  }
});

test("a legacy socket cannot borrow a modern sibling's directory observation", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const admin = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws`, appVersion: "0.8.0" });
  const peers: SubscriptionPeer[] = [];
  try {
    await admin.connect();
    const workspace = (
      await admin.createWorkspace({ source: { kind: "directory", path: daemon.workDir } })
    ).workspace!;
    if (!workspace) throw new Error("Workspace creation failed");
    const agent = await admin.createAgent({
      provider: "codex",
      cwd: daemon.workDir,
      workspaceId: workspace.id,
    });
    const modern = await SubscriptionPeer.connect(daemon.port, "mixed-notifications");
    const legacy = await SubscriptionPeer.connect(daemon.port, "mixed-notifications", {
      owned_subscriptions: false,
      selective_agent_timeline: true,
      explicit_event_subscriptions: true,
    });
    peers.push(modern, legacy);
    await modern.request({
      type: "fetch_agents_request",
      requestId: "modern-directory",
      subscribe: {},
    });
    await modern.request({
      type: "session.events.set_subscription.request",
      requestId: "modern-attention",
      events: ["agent_attention_required"],
    });
    await admin.sendMessage(agent.id, "Finish a turn");
    await expect
      .poll(() =>
        modern.frames.some(
          (frame) => frame.type === "session" && frame.message.type === "agent_attention_required",
        ),
      )
      .toBe(true);
    expect(
      legacy.frames.filter(
        (frame) =>
          frame.type === "session" &&
          (frame.message.type === "agent_attention_required" ||
            (frame.message.type === "agent_stream" &&
              frame.message.payload.event.type === "attention_required")),
      ),
    ).toEqual([]);
  } finally {
    for (const peer of peers) peer.close();
    await admin.close();
    await daemon.close();
  }
});

test("archive and delete replies retain their historical names and reach only the requester", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const admin = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws`, appVersion: "0.8.0" });
  const peers: SubscriptionPeer[] = [];
  try {
    await admin.connect();
    const agent = await admin.createAgent({ provider: "codex", cwd: daemon.workDir });
    const requester = await SubscriptionPeer.connect(daemon.port, "mutation-replies");
    const sibling = await SubscriptionPeer.connect(daemon.port, "mutation-replies");
    peers.push(requester, sibling);
    await requester.request({
      type: "archive_agent_request",
      requestId: "archive",
      agentId: agent.id,
    });
    await requester.request({
      type: "delete_agent_request",
      requestId: "delete",
      agentId: agent.id,
    });
    expect(
      requester.frames.flatMap((frame) => (frame.type === "session" ? [frame.message.type] : [])),
    ).toEqual(["agent_archived", "agent_deleted"]);
    expect(sibling.frames).toEqual([]);
  } finally {
    for (const peer of peers) peer.close();
    await admin.close();
    await daemon.close();
  }
});

test("a delete that cannot remove the agent's history fails and leaves the agent usable", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const admin = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  // A second connection to the daemon's database makes the history delete fail.
  const database = new DatabaseSync(path.join(daemon.paseoHome, "paseo.db"));
  try {
    await admin.connect();
    const agent = await admin.createAgent({ provider: "codex", cwd: daemon.workDir });
    database.exec(`CREATE TRIGGER refuse_history_delete BEFORE DELETE ON timeline_scopes
      BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);

    await expect(admin.deleteAgent(agent.id)).rejects.toThrow("disk I/O error");
    const afterFailure = await admin.fetchAgents();
    expect(afterFailure.entries.map((entry) => entry.agent.id)).toEqual([agent.id]);

    await admin.updateAgent(agent.id, { name: "After the failed delete" });
    // A fresh reader of the agent directory sees only what reached disk.
    const stored = await new AgentStorage(
      path.join(daemon.paseoHome, "agents"),
      createTestLogger(),
    ).get(agent.id);
    expect(stored?.title).toBe("After the failed delete");

    database.exec("DROP TRIGGER refuse_history_delete");
    await admin.deleteAgent(agent.id);
    expect((await admin.fetchAgents()).entries).toEqual([]);
    expect(
      database.prepare("SELECT agent_id FROM timeline_scopes WHERE agent_id = ?").all(agent.id),
    ).toEqual([]);
  } finally {
    database.close();
    await admin.close();
    await daemon.close();
  }
});

test("Hub bootstrap sends its server ID before the producer's synchronous snapshot", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const admin = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  const frames: WSOutboundMessage[] = [];
  const hub = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    response.setHeader("content-type", "application/json");
    if (request.url !== "/api/daemons/enroll") {
      response.end("{}");
      return;
    }
    const enrollment = JSON.parse(body);
    const address = hub.address();
    if (!address || typeof address === "string") throw new Error("Missing local Hub address");
    response.end(
      JSON.stringify({
        daemonId: enrollment.daemonId,
        permissions: enrollment.permissions,
        webSocketUrl: `ws://127.0.0.1:${address.port}/socket`,
      }),
    );
  });
  const wss = new WebSocketServer({ server: hub });
  wss.on("headers", (headers) => headers.push("x-paseo-session-protocol: 1"));
  const connected = new Promise<WebSocket>((resolve) =>
    wss.once("connection", (socket) => {
      socket.on("message", (data) => frames.push(JSON.parse(data.toString())));
      resolve(socket);
    }),
  );
  let socket: WebSocket | undefined;
  try {
    await new Promise<void>((resolve) => hub.listen(0, "127.0.0.1", resolve));
    const address = hub.address();
    if (!address || typeof address === "string") throw new Error("Missing local Hub address");
    await admin.connect();
    await admin.connectHub(`http://127.0.0.1:${address.port}`, "local-fixture-token", [
      "hub.execute",
    ]);
    socket = await connected;
    socket.send(
      JSON.stringify({
        type: "hello",
        clientId: "local-hub",
        clientType: "hub",
        protocolVersion: 1,
        capabilities: { owned_subscriptions: true },
      }),
    );
    await expect.poll(() => frames.length).toBeGreaterThan(0);
    socket.send(
      JSON.stringify({
        type: "session",
        message: {
          type: "hub.execution.agent.create.request",
          requestId: "create",
          executionId: "bootstrap",
          provider: "codex",
          cwd: daemon.workDir,
          prompt: "hello",
        },
      }),
    );
    await expect
      .poll(() =>
        frames.some(
          (frame) =>
            frame.type === "session" &&
            frame.message.type === "hub.execution.agent.create.response" &&
            frame.message.payload.success,
        ),
      )
      .toBe(true);
    frames.length = 0;
    socket.send(
      JSON.stringify({
        type: "session",
        message: {
          type: "session.events.set_subscription.request",
          requestId: "observe",
          events: ["hub.execution.agent.update"],
        },
      }),
    );
    await expect
      .poll(() =>
        frames.some(
          (frame) =>
            frame.type === "session" && frame.message.type === "hub.execution.agent.update",
        ),
      )
      .toBe(true);
    expect(frames[0]).toMatchObject({
      type: "session",
      message: {
        type: "session.events.set_subscription.response",
        payload: { requestId: "observe", subscriptionId: expect.any(String) },
      },
    });
  } finally {
    await admin.disconnectHub(true).catch(() => {});
    socket?.terminate();
    await admin.close();
    await daemon.close();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => hub.close(() => resolve()));
  }
});

test("provider child changes require explicit event ownership and leave an idle peer quiet", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const admin = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  let idle: SubscriptionPeer | undefined;
  let observer: SubscriptionPeer | undefined;
  try {
    await admin.connect();
    idle = await SubscriptionPeer.connect(daemon.port, "idle-provider-child");
    observer = await SubscriptionPeer.connect(daemon.port, "provider-child-observer");
    await observer.request({
      type: "session.events.set_subscription.request",
      requestId: "children",
      events: ["agent.provider_subagents.update"],
    });
    const response = observer.frames.find(
      (frame) =>
        frame.type === "session" &&
        frame.message.type === "session.events.set_subscription.response",
    );
    expect(response).toBeDefined();
    const agent = await admin.createAgent({ provider: "codex", cwd: daemon.workDir });
    await admin.sendMessage(agent.id, "Emit a provider child");
    await expect
      .poll(() =>
        observer!.frames.some(
          (frame) =>
            frame.type === "session" &&
            frame.message.type === "agent.provider_subagents.update" &&
            frame.message.payload.kind === "upsert" &&
            frame.message.payload.subagent.id === "fixture-child",
        ),
      )
      .toBe(true);
    expect(idle.frames).toEqual([]);
    expect(idle.binaryFrames).toEqual([]);
  } finally {
    idle?.close();
    observer?.close();
    await admin.close();
    await daemon.close();
  }
});

test("request outcomes for import and attention reach only their requesting socket", async () => {
  const daemon = await createTestPaseoDaemon({
    mcpEnabled: false,
    isDev: true,
    agentClients: { mock: new MockLoadTestAgentClient() },
  });
  const requester = await SubscriptionPeer.connect(daemon.port, "reply-shared");
  const sibling = await SubscriptionPeer.connect(daemon.port, "reply-shared");
  const admin = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws`, appVersion: "0.8.0" });
  try {
    await admin.connect();
    await requester.request({
      type: "import_agent_request",
      requestId: "missing-import",
      provider: "codex",
      sessionId: "does-not-exist",
    });
    expect(requester.frames).toContainEqual(
      expect.objectContaining({
        message: expect.objectContaining({
          type: "status",
          payload: expect.objectContaining({
            requestId: "missing-import",
            status: "agent_create_failed",
          }),
        }),
      }),
    );
    await requester.request({
      type: "import_agent_request",
      requestId: "successful-import",
      provider: "mock",
      sessionId: "saved-provider-session",
      cwd: daemon.workDir,
    });
    expect(requester.frames).toContainEqual(
      expect.objectContaining({
        message: expect.objectContaining({
          type: "status",
          payload: expect.objectContaining({
            requestId: "successful-import",
            status: "agent_resumed",
          }),
        }),
      }),
    );
    const agent = await admin.createAgent({
      provider: "mock",
      cwd: daemon.workDir,
      title: "Attention",
    });
    await requester.request({
      type: "clear_agent_attention",
      requestId: "clear-attention",
      agentId: agent.id,
    });
    expect(requester.frames).toContainEqual(
      expect.objectContaining({
        message: expect.objectContaining({ type: "clear_agent_attention_response" }),
      }),
    );
    expect(sibling.frames).toEqual([]);
    expect(sibling.binaryFrames).toEqual([]);
  } finally {
    requester.close();
    sibling.close();
    await admin.close();
    await daemon.close();
  }
});

test("clearing a closed agent's attention does not resume its provider session", async () => {
  const daemon = await createTestPaseoDaemon({
    mcpEnabled: false,
    isDev: true,
    agentClients: { mock: new MockLoadTestAgentClient() },
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  try {
    await client.connect();
    const agent = await client.createAgent({ provider: "mock", cwd: daemon.workDir });
    await daemon.daemon.agentManager.closeAgent(agent.id);
    await daemon.daemon.agentManager.markAgentUnread(agent.id);
    await client.clearAgentAttention(agent.id);
    expect(daemon.daemon.agentManager.getAgent(agent.id)).toBeNull();
    const snapshot = await client.fetchAgent(agent.id);
    expect(snapshot?.agent.requiresAttention).toBe(false);
    expect(snapshot?.agent.status).toBe("closed");
  } finally {
    await client.close();
    await daemon.close();
  }
});

class SessionGoneAgentClient extends MockLoadTestAgentClient {
  resumeCalls = 0;

  override async resumeSession(): Promise<never> {
    this.resumeCalls += 1;
    throw new Error("Session not found");
  }
}

test("clearing a closed agent's attention succeeds when its provider session is gone", async () => {
  const agentClient = new SessionGoneAgentClient();
  const daemon = await createTestPaseoDaemon({
    mcpEnabled: false,
    isDev: true,
    agentClients: { mock: agentClient },
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  try {
    await client.connect();
    const agent = await client.createAgent({ provider: "mock", cwd: daemon.workDir });
    await daemon.daemon.agentManager.closeAgent(agent.id);
    await client.markWorkspaceUnread(agent.workspaceId!);
    expect((await client.fetchAgent(agent.id))?.agent.requiresAttention).toBe(true);

    await withTimeout(
      client.clearAgentAttention(agent.id),
      5_000,
      "clear_agent_attention got no response",
    );

    const snapshot = await client.fetchAgent(agent.id);
    expect(snapshot?.agent.requiresAttention).toBe(false);
    expect(snapshot?.agent.status).toBe("closed");
    expect(agentClient.resumeCalls).toBe(0);
  } finally {
    await client.close();
    await daemon.close();
  }
});

test("SDK import failure settles without waiting for the request timeout", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  try {
    await client.connect();
    await expect(
      withTimeout(
        client.importAgent({ provider: "codex", sessionId: "does-not-exist" }),
        5_000,
        "importAgent waited for the request timeout instead of settling on failure",
      ),
    ).rejects.toThrow("Import requires cwd from the selected provider session");
  } finally {
    await client.close();
    await daemon.close();
  }
});

test("permission outcomes and domain observations keep independent source ownership", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const clients = [
    "permission-shared",
    "permission-shared",
    "permission-control",
    "permission-shared",
  ].map((clientId) => new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws`, clientId }));
  const legacy = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    clientId: "permission-shared",
    capabilities: { owned_subscriptions: false, explicit_event_subscriptions: false },
  });
  clients.push(legacy);
  const actor = clients[0];
  const observed: SessionOutboundMessage[][] = clients.map(() => []);
  const raw: SessionOutboundMessage[][] = clients.map(() => []);
  try {
    for (const [index, client] of clients.entries()) {
      await client.connect();
      client.subscribeRawMessages((message) => raw[index].push(message));
    }
    const owners = clients.slice(0, 3).map((client, index) => {
      const owner = client.observeEvents(["agent_permission_request", "agent_permission_resolved"]);
      owner.subscribe({ snapshot: () => {}, update: (message) => observed[index].push(message) });
      return owner;
    });
    await Promise.all(owners.map((owner) => owner.ready));
    const agent = await actor.createAgent({
      provider: "codex",
      cwd: daemon.workDir,
      modeId: "always-ask",
    });
    for (let round = 0; round < 3; round += 1) {
      if (round === 1) await owners[1].release();
      observed.forEach((messages) => {
        messages.length = 0;
      });
      raw.forEach((messages) => {
        messages.length = 0;
      });
      await actor.sendMessage(
        agent.id,
        'Request approval to run the command `printf "ok" > permission.txt`. If denied, stop.',
      );
      const state = await actor.waitForFinish(agent.id, 5000);
      const permission = state.final?.pendingPermissions[0];
      expect(permission).toBeDefined();
      if (!permission) throw new Error("Expected a pending permission");
      await (round === 2 ? legacy : actor).respondToPermission(agent.id, permission.id, {
        behavior: "deny",
        message: "Owned observation regression",
      });
      const resolutions = (messages: SessionOutboundMessage[]) =>
        messages.filter(
          (
            message,
          ): message is Extract<SessionOutboundMessage, { type: "agent_permission_resolved" }> =>
            message.type === "agent_permission_resolved" &&
            message.payload.requestId === permission.id,
        );
      // Observers receive the provider's resolution event after the deny RPC returns.
      await expect.poll(() => resolutions(observed[2]).length, { timeout: 10000 }).toBe(1);
      await actor.waitForFinish(agent.id, 5000);
      await expect.poll(() => resolutions(observed[0]).length, { timeout: 10000 }).toBe(1);
      for (const index of [0, 1, 2]) {
        const expected = index === 1 && round >= 1 ? 0 : 1;
        expect(resolutions(observed[index])).toHaveLength(expected);
        for (const message of resolutions(observed[index])) {
          expect(message.payload).toMatchObject({
            subscriptionId: owners[index].subscriptionId,
            resolution: { behavior: "deny" },
          });
        }
        const outcomes = resolutions(raw[index]).filter(
          (message) => !message.payload.subscriptionId,
        );
        expect(outcomes).toHaveLength(index === 0 && round < 2 ? 1 : 0);
      }
      expect(resolutions(raw[4])).toHaveLength(1);
      expect(raw[3]).toEqual([]);
    }
  } finally {
    await Promise.all(clients.map((client) => client.close()));
    await daemon.close();
  }
});

test("mark unread replies remain source-owned while directory observers receive attention", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const admin = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  const peers: SubscriptionPeer[] = [];
  try {
    await admin.connect();
    const agent = await admin.createAgent({
      provider: "codex",
      cwd: daemon.workDir,
      title: "Finished",
    });
    const actor = await SubscriptionPeer.connect(daemon.port, "mark-unread-shared");
    peers.push(actor);
    const sibling = await SubscriptionPeer.connect(daemon.port, "mark-unread-shared");
    peers.push(sibling);
    const quiet = await SubscriptionPeer.connect(daemon.port, "mark-unread-shared");
    peers.push(quiet);
    await sibling.request({ type: "fetch_agents_request", requestId: "directory", subscribe: {} });
    const snapshot = sibling.frames.flatMap((frame) =>
      frame.type === "session" && frame.message.type === "fetch_agents_response"
        ? [frame.message.payload]
        : [],
    )[0];
    const workspaceId = snapshot.entries.find((entry) => entry.agent.id === agent.id)!.agent
      .workspaceId!;
    await actor.request({
      type: "workspace.clear_attention.request",
      workspaceId,
      requestId: "clear",
    });
    actor.frames.length = sibling.frames.length = quiet.frames.length = 0;
    await actor.request({ type: "workspace.mark_unread.request", workspaceId, requestId: "mark" });
    expect(actor.frames).toContainEqual(
      expect.objectContaining({
        message: {
          type: "workspace.mark_unread.response",
          payload: {
            workspaceId,
            requestId: "mark",
            markedAgentId: agent.id,
            success: true,
            error: null,
          },
        },
      }),
    );
    await expect
      .poll(() =>
        sibling.frames.some(
          (frame) =>
            frame.type === "session" &&
            frame.message.type === "agent_update" &&
            frame.message.payload.kind === "upsert" &&
            frame.message.payload.agent.id === agent.id &&
            frame.message.payload.agent.requiresAttention &&
            frame.message.payload.subscriptionId === snapshot.subscriptionId,
        ),
      )
      .toBe(true);
    expect(
      sibling.frames.some(
        (frame) =>
          frame.type === "session" && frame.message.type === "workspace.mark_unread.response",
      ),
    ).toBe(false);
    expect(quiet.frames).toEqual([]);
    expect(quiet.binaryFrames).toEqual([]);
    await actor.request({
      type: "workspace.mark_unread.request",
      workspaceId,
      requestId: "already-unread",
    });
    expect(actor.frames).toContainEqual(
      expect.objectContaining({
        message: expect.objectContaining({
          type: "workspace.mark_unread.response",
          payload: expect.objectContaining({ requestId: "already-unread", success: false }),
        }),
      }),
    );
  } finally {
    for (const peer of peers) peer.close();
    await admin.close();
    await daemon.close();
  }
});

test("legacy event subscribers retain notifications without the new notifications flag", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const admin = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws`, appVersion: "0.8.0" });
  let legacy: SubscriptionPeer | undefined;
  try {
    await admin.connect();
    const workspace = (
      await admin.createWorkspace({ source: { kind: "directory", path: daemon.workDir } })
    ).workspace!;
    const agent = await admin.createAgent({
      provider: "codex",
      cwd: daemon.workDir,
      workspaceId: workspace.id,
    });
    legacy = await SubscriptionPeer.connect(daemon.port, "legacy-notifications", {
      owned_subscriptions: false,
      selective_agent_timeline: true,
      explicit_event_subscriptions: true,
    });
    await legacy.request({
      type: "fetch_agents_request",
      requestId: "directory",
      subscribe: { subscriptionId: "directory" },
    });
    await legacy.request({
      type: "session.events.set_subscription.request",
      requestId: "events",
      events: ["agent_attention_required"],
    });
    legacy.send({
      type: "client_heartbeat",
      deviceType: "web",
      focusedAgentId: null,
      lastActivityAt: new Date().toISOString(),
      appVisible: true,
    });
    await legacy.request({ type: "ping", requestId: "barrier", clientSentAt: 1 });
    const peer = legacy;
    await admin.sendMessage(agent.id, "Finish a legacy notification turn");
    await expect
      .poll(
        () =>
          peer.frames.flatMap((frame) =>
            frame.type === "session" && frame.message.type === "agent_attention_required"
              ? [frame.message.payload.shouldNotify]
              : [],
          ),
        { timeout: 10_000 },
      )
      .toEqual([true]);
  } finally {
    legacy?.close();
    await admin.close();
    await daemon.close();
  }
});

test("public project subscriptions request updates and release their producer demand", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  const api = createPaseoApi(client);
  try {
    await client.connect();
    const updates: unknown[] = [];
    const unsubscribe = api.projects.subscribe((update) => updates.push(update));
    await client.createWorkspace({ source: { kind: "directory", path: daemon.workDir } });
    await expect
      .poll(() => updates)
      .toEqual(expect.arrayContaining([expect.objectContaining({ kind: "upsert" })]));
    unsubscribe();
    await expect
      .poll(async () => (await client.collectDiagnostics()).diagnostic)
      .toContain("Registrations: 0");
  } finally {
    await api.dispose();
    await client.close();
    await daemon.close();
  }
});

test("another session lists and receives the archiving timestamp during agent teardown", async () => {
  const teardownStarted = Promise.withResolvers<void>();
  const teardownReleased = Promise.withResolvers<void>();
  const daemon = await createTestPaseoDaemon({
    agentClients: createTestAgentClients({
      closeSession: async () => {
        teardownStarted.resolve();
        await teardownReleased.promise;
      },
    }),
  });
  const url = `ws://127.0.0.1:${daemon.port}/ws`;
  const initiator = new DaemonClient({ url });
  const observer = new DaemonClient({ url });
  const paseo = createPaseoApi(observer);

  try {
    await Promise.all([initiator.connect(), observer.connect()]);
    const created = await initiator.createWorkspace({
      source: { kind: "directory", path: daemon.workDir },
    });
    if (!created.workspace) throw new Error(created.error ?? "Failed to create workspace");
    const workspaceId = created.workspace.id;
    await initiator.createAgent({ provider: "codex", cwd: daemon.workDir, workspaceId });

    const initial = await paseo.workspaces.list({ subscribe: {} });
    expect(initial.entries.find((entry) => entry.id === workspaceId)?.archivingAt).toBeNull();
    const timestamps: Array<string | null> = [];
    initial.subscription.subscribe({
      snapshot: () => {},
      update: ({ type, payload }) => {
        if (
          type === "workspace_update" &&
          payload.kind === "upsert" &&
          payload.workspace.id === workspaceId
        ) {
          timestamps.push(payload.workspace.archivingAt);
        }
      },
    });

    const archive = initiator.archiveWorkspace(workspaceId);
    try {
      await Promise.race([
        teardownStarted.promise,
        archive.then(() => {
          throw new Error("Archive completed before agent teardown started");
        }),
      ]);

      const initiating = await initiator.fetchWorkspaces();
      const archivingAt = initiating.entries.find((entry) => entry.id === workspaceId)?.archivingAt;
      expect(archivingAt).toEqual(expect.any(String));

      const observed = await paseo.workspaces.list();
      expect(observed.entries.find((entry) => entry.id === workspaceId)?.archivingAt).toBe(
        archivingAt,
      );
      expect(timestamps).toContain(archivingAt);
    } finally {
      teardownReleased.resolve();
      await archive;
    }
  } finally {
    teardownReleased.resolve();
    await paseo.dispose();
    await Promise.all([initiator.close(), observer.close()]);
    await daemon.close();
  }
});

test.each([
  { closed: false, batch: false },
  { closed: true, batch: false },
  { closed: false, batch: true },
  { closed: true, batch: true },
])(
  "clearing workspace attention reaches independent subscribers (closed=$closed, batch=$batch)",
  async ({ closed, batch }) => {
    const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
    const clients = Array.from(
      { length: 4 },
      () => new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` }),
    );
    const [actor, observer, unreadObserver, quiet] = clients;
    const updates: SessionOutboundMessage[] = [];
    const unreadUpdates: SessionOutboundMessage[] = [];
    const quietUpdates: SessionOutboundMessage[] = [];
    const responses: SessionOutboundMessage[] = [];
    try {
      await Promise.all(clients.map((client) => client.connect()));
      const agentIds: string[] = [];
      for (let index = 0; index < (batch ? 2 : 1); index += 1) {
        const cwd = path.join(daemon.workDir, `workspace-${index}`);
        await mkdir(cwd);
        const agent = await actor.createAgent({ provider: "codex", cwd });
        await actor.sendMessage(agent.id, "Reply with OK.");
        await actor.waitForFinish(agent.id, 5000);
        await daemon.daemon.agentManager.clearAgentAttention(agent.id);
        if (closed) await daemon.daemon.agentManager.closeAgent(agent.id);
        agentIds.push(agent.id);
      }
      const snapshot = await observer.fetchAgents({
        filter: { includeArchived: true },
        subscribe: {},
      });
      const workspaceIds = agentIds.map(
        (id) => snapshot.entries.find((entry) => entry.agent.id === id)!.agent.workspaceId!,
      );
      expect(new Set(workspaceIds).size).toBe(agentIds.length);
      await unreadObserver.fetchAgents({ filter: { requiresAttention: true }, subscribe: {} });
      actor.subscribeRawMessages((message) => responses.push(message));
      observer.subscribeRawMessages((message) => updates.push(message));
      unreadObserver.subscribeRawMessages((message) => unreadUpdates.push(message));
      quiet.subscribeRawMessages((message) => quietUpdates.push(message));
      const attention = (id: string) =>
        updates
          .flatMap((message) =>
            message.type === "agent_update" &&
            message.payload.kind === "upsert" &&
            message.payload.agent.id === id
              ? [message.payload.agent.requiresAttention]
              : [],
          )
          .at(-1);
      for (const [index, id] of agentIds.entries()) {
        await actor.markWorkspaceUnread(workspaceIds[index]);
        await expect.poll(() => attention(id)).toBe(true);
        await expect
          .poll(() =>
            unreadUpdates.some(
              (message) =>
                message.type === "agent_update" &&
                message.payload.kind === "upsert" &&
                message.payload.agent.id === id,
            ),
          )
          .toBe(true);
      }
      updates.length = unreadUpdates.length = quietUpdates.length = 0;
      await actor.clearWorkspaceAttention(batch ? workspaceIds : workspaceIds[0]);
      const response = responses.findLast(
        (message) => message.type === "workspace.clear_attention.response",
      );
      expect(response?.payload).toEqual({
        requestId: expect.any(String),
        workspaceId: batch ? workspaceIds : workspaceIds[0],
        clearedAgentIds: agentIds,
        results: workspaceIds.map((workspaceId, index) => ({
          workspaceId,
          clearedAgentIds: [agentIds[index]],
          success: true,
          error: null,
        })),
        success: true,
        error: null,
      });
      const fresh = await actor.fetchAgents();
      for (const id of agentIds) {
        expect(fresh.entries.find((entry) => entry.agent.id === id)?.agent.requiresAttention).toBe(
          false,
        );
        expect(Boolean(daemon.daemon.agentManager.getAgent(id))).toBe(!closed);
        await expect.poll(() => attention(id)).toBe(false);
        await expect
          .poll(() =>
            unreadUpdates.some(
              (message) =>
                message.type === "agent_update" &&
                message.payload.kind === "remove" &&
                message.payload.agentId === id,
            ),
          )
          .toBe(true);
      }
      expect(quietUpdates.filter((message) => message.type === "agent_update")).toEqual([]);
    } finally {
      await Promise.all(clients.map((client) => client.close()));
      await daemon.close();
    }
  },
);

test("persistent agent subscriptions are directional and idempotent without MCP", async () => {
  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  const api = createPaseoApi(client);
  try {
    await client.connect();
    const create = () => client.createAgent({ provider: "codex", cwd: daemon.workDir });
    const observer = await create();
    const target = await create();
    const subscriptions = api.agents.ref(observer.id).subscriptions;
    expect(await subscriptions.list()).toEqual([]);
    await expect(subscriptions.subscribe(observer.id)).rejects.toThrow("itself");
    await expect(subscriptions.subscribe("missing")).rejects.toThrow("Unknown agent");
    await expect(api.agents.ref("missing").subscriptions.subscribe(target.id)).rejects.toThrow(
      "Unknown agent",
    );
    const edge = await subscriptions.subscribe(target.id);
    expect(edge).toMatchObject({ agentId: target.id, boundToParent: false });
    expect(await subscriptions.subscribe(target.id)).toEqual(edge);
    expect(await subscriptions.list()).toMatchObject([edge]);
    expect(await api.agents.ref(target.id).subscriptions.list()).toEqual([]);
    expect(await subscriptions.unsubscribe(target.id)).toBe(true);
    expect(await subscriptions.unsubscribe(target.id)).toBe(false);
    expect(await subscriptions.list()).toEqual([]);
    await client.archiveAgent(target.id);
    await expect(subscriptions.subscribe(target.id)).rejects.toThrow("archived");
  } finally {
    await api.dispose();
    await client.close();
    await daemon.close();
  }
});
