import { ensureAgentLoaded } from "../agent/agent-loading.js";
import { channel as diagnosticsChannel } from "node:diagnostics_channel";
import { randomBytes } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { z } from "zod";
import pino from "pino";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildCli } from "../../../../cli/scripts/build.mjs";
import { afterAll, afterEach, expect, test } from "vitest";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient, createHostChannelTransport } from "@getpaseo/client/node";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { ownerRequest } from "../test-utils/owner-request.js";
import { startDaemonBridge } from "../test-utils/daemon-bridge.js";
import { withHomeAgentStorage } from "../test-utils/agent-storage.js";
import {
  agentSubscriptionsSchema,
  createSqliteAgentSubscriptionStore,
} from "../agent/agent-subscriptions/index.js";
import { openDaemonDatabase } from "../database/index.js";
import { existsSync } from "node:fs";
import { HostSummarySchema, type HostDirectory } from "@getpaseo/protocol/hosts";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import {
  decodeNetworkTunnelFrame,
  encodeNetworkTunnelFrame,
  type DecodedNetworkTunnelFrame,
  type NetworkTunnelFrame,
} from "@getpaseo/protocol/network-tunnel";

const cleanup: (() => Promise<unknown>)[] = [];

function readSavedSubscriptions(home: string) {
  const dbPath = join(home, "paseo.db");
  if (!existsSync(dbPath)) return Promise.resolve([]);
  const db = openDaemonDatabase({
    path: dbPath,
    modules: [agentSubscriptionsSchema],
    logger: pino({ level: "silent" }),
  });
  return createSqliteAgentSubscriptionStore(db)
    .list()
    .finally(() => db.close());
}

function mcpTransport(
  host: Pick<TestPaseoDaemon, "port" | "paseoHome">,
  callerAgentId?: string,
): StreamableHTTPClientTransport {
  const url = new URL(`http://127.0.0.1:${host.port}/_internal/mcp/agents`);
  if (callerAgentId) url.searchParams.set("callerAgentId", callerAgentId);
  const requestInit = ownerRequest(host.ownerEndpoint!);
  return new StreamableHTTPClientTransport(url, {
    requestInit,
  });
}

// These asynchronous failures otherwise disappear into the fixture's silent logger.
// Only completion errors and filesystem metadata belong in CI, never prompts or credentials.
function completionLogger() {
  return pino(
    {
      level: "warn",
      serializers: {
        err: (error) => ({
          type: error.name,
          code: error.code,
          syscall: error.syscall,
          path: typeof error.path === "string" ? basename(error.path) : undefined,
          dest: typeof error.dest === "string" ? basename(error.dest) : undefined,
        }),
      },
    },
    {
      write(line) {
        const record = JSON.parse(line);
        if (
          record.context !== "Failed to dispatch queued agent message" &&
          ![
            "Agent message batch dispatch failed",
            "Retrying agent subscription step",
            "Agent subscription failed",
          ].includes(record.msg)
        )
          return;
        console.error("Completion diagnostic", {
          time: record.time,
          message: record.msg,
          agentId: record.agentId,
          messageIds: record.messageIds,
          subscription: record.subscription,
          error: record.err,
        });
      },
    },
  );
}
afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) await close();
});
async function daemon(
  options: Parameters<typeof createTestPaseoDaemon>[0] = {},
): Promise<TestPaseoDaemon> {
  const instance = await createTestPaseoDaemon(options);
  cleanup.push(() => instance.close());
  return instance;
}
async function api(instance: TestPaseoDaemon) {
  const client = createHostClient(`127.0.0.1:${instance.port}`, {
    clientId: crypto.randomUUID(),
    reconnect: { enabled: false },
  });
  await client.connect();
  expect(client.getLastServerInfoMessage()).toMatchObject({ sourceId: "owner" });
  expect(client.getLastServerInfoMessage()).not.toHaveProperty("principalId");
  const paseo = createPaseoApi(client);
  cleanup.push(async () => {
    await paseo.dispose();
    await client.close();
  });
  return { paseo, client };
}
async function online(
  paseo: ReturnType<typeof createPaseoApi>,
  timeout = 15000,
): Promise<HostDirectory> {
  let directory!: HostDirectory;
  await expect
    .poll(
      async () => {
        directory = await paseo.hosts.list();
        return directory.hosts[0]?.status;
      },
      { timeout },
    )
    .toBe("online");
  return directory;
}

test("SDK saves unreachable hosts, rejects syntax and preserves source identity without exposing secrets", async () => {
  const a = await daemon();
  const { paseo } = await api(a);
  await expect(paseo.hosts.add({ connection: "ssh://-bad" })).rejects.toMatchObject({
    code: "invalid_connection",
  });
  for (const connection of [
    "alice:example-secret@localhost:6767",
    "not-a-scheme://localhost:6767",
    "localhost/path:6767",
  ]) {
    const failure = await paseo.hosts.add({ connection }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "invalid_connection" });
    expect(String(failure)).not.toContain("example-secret");
    expect((await paseo.hosts.list()).hosts).toEqual([]);
  }
  const saved = await paseo.hosts.add({
    connection: "tcp://127.0.0.1:1?password=private-secret",
    label: "Unavailable",
    metadata: { team: "infra" },
    sourceKey: "stable",
  });
  expect(saved).toMatchObject({
    registrationId: expect.stringMatching(/^hst_/),
    serverId: null,
    label: "Unavailable",
    source: { id: "owner", key: "stable" },
    metadata: { team: "infra" },
    enabled: true,
  });
  expect(JSON.stringify(await paseo.hosts.list())).not.toContain("private-secret");
  await paseo.hosts.update(saved.registrationId, { enabled: false });
  expect(
    await paseo.hosts.add({
      connection: "tcp://127.0.0.1:1?password=private-secret",
      label: "Unavailable",
      metadata: { team: "infra" },
      sourceKey: "stable",
    }),
  ).toMatchObject({ registrationId: saved.registrationId, enabled: false, status: "disabled" });
  await expect(
    paseo.hosts.add({ connection: "127.0.0.1:2", sourceKey: "stable" }),
  ).rejects.toMatchObject({ code: "source_conflict" });
  await paseo.hosts.remove(saved.registrationId);
  expect((await paseo.hosts.list()).hosts).toEqual([]);
});

async function openCliSocket(host: TestPaseoDaemon, clientId: string) {
  const socket = new WebSocket(`ws://127.0.0.1:${host.port}/ws`);
  cleanup.push(async () => socket.terminate());
  await once(socket, "open");
  const info = once(socket, "message");
  socket.send(
    JSON.stringify({
      type: "hello",
      clientId,
      clientType: "cli",
      protocolVersion: 1,
      capabilities: { owned_subscriptions: true },
    }),
  );
  const [welcome] = await info;
  expect(JSON.parse(welcome.toString())).toMatchObject({
    type: "session",
    message: { type: "status", payload: { status: "server_info" } },
  });
  return socket;
}

test("a stalled client cannot disconnect another client's connected-host route", async () => {
  const b = await daemon();
  const wire = await hostWire(b);
  const a = await daemon();
  const { paseo } = await api(a);
  await paseo.hosts.add({ connection: wire.connection, label: "B" });
  const directory = await online(paseo);
  const routed = await paseo.hosts.client(directory.hosts[0]!.serverId!);
  cleanup.push(() => routed.dispose());

  const accepted = Promise.withResolvers<Socket>();
  const onConnection = (event: unknown) => {
    const { socket } = event as { socket: Socket };
    if (socket.localPort === a.port) accepted.resolve(socket);
  };
  const connections = diagnosticsChannel("net.server.socket");
  connections.subscribe(onConnection);
  cleanup.push(async () => {
    connections.unsubscribe(onConnection);
  });
  const slow = await openCliSocket(a, "slow");
  // Keep the echoed request ID queued regardless of how much TCP buffers on this OS.
  const socket = await accepted.promise;
  socket.cork();
  cleanup.push(async () => socket.uncork());
  slow.send(
    JSON.stringify({
      type: "session",
      message: { type: "hosts.list.request", requestId: "x".repeat(40 * 1024 * 1024) },
    }),
  );
  await expect
    .poll(() => socket.writableLength, { timeout: 10000 })
    .toBeGreaterThan(32 * 1024 * 1024);
  expect((await routed.workspaces.list()).entries).toEqual([]);
});

test("ordinary routed APIs isolate scopes and enforce one-hop, disable and origin disposal", async () => {
  const b = await daemon();
  const wire = await hostWire(b);
  const a = await daemon();
  const { paseo } = await api(a);
  const observation = paseo.hosts.observe();
  expect((await observation.ready).hosts).toEqual([]);
  const saved = await paseo.hosts.add({ connection: wire.connection, label: "B" });
  const directory = await online(paseo);
  const serverId = directory.hosts[0]!.serverId!;
  const first = await paseo.hosts.client(serverId);
  const second = await paseo.hosts.client(serverId);
  expect(wire.connections()).toBe(1);
  expect(wire.active()).toBe(1);
  const workspaces = await second.workspaces.list({ subscribe: {} });
  expect(workspaces.entries).toEqual([]);
  await first.dispose();
  expect(wire.active()).toBe(1);
  expect((await second.workspaces.list()).entries).toEqual([]);
  await expect(second.hosts.client(directory.self.serverId)).rejects.toMatchObject({
    code: "unsupported_capability",
  });
  await paseo.hosts.update(saved.registrationId, { enabled: false });
  await expect(paseo.hosts.client(serverId)).rejects.toMatchObject({ code: "host_disabled" });
  await paseo.hosts.update(saved.registrationId, { enabled: true });
  await online(paseo);
  await expect
    .poll(
      async () => {
        try {
          return (await second.workspaces.list()).entries.length;
        } catch {
          return -1;
        }
      },
      { timeout: 20000 },
    )
    .toBe(0);
  expect(wire.connections()).toBe(2);
  expect(wire.active()).toBe(1);
  await second.dispose();
  expect(wire.active()).toBe(1);
  await observation.release();
  await paseo.dispose();
});

import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { DaemonClient as LocalDaemonClient } from "../test-utils/daemon-client.js";

test("a routed API reports why its origin client closed", async () => {
  const b = await daemon();
  const wire = await hostWire(b);
  const a = await daemon();
  const origin = createHostClient(`127.0.0.1:${a.port}`, {
    clientId: crypto.randomUUID(),
    reconnect: { enabled: false },
    closedMessage: "The call that owned this client has ended.",
  });
  cleanup.push(() => origin.close());
  await origin.connect();
  const paseo = createPaseoApi(origin);
  await paseo.hosts.add({ connection: wire.connection, label: "B" });
  const remote = await paseo.hosts.client((await online(paseo)).hosts[0]!.serverId!);

  await paseo.dispose();
  await origin.close();

  await expect(async () => remote.config.get()).rejects.toThrow(
    "The call that owned this client has ended.",
  );
  await expect(async () => remote.hosts.list()).rejects.toThrow(
    "The call that owned this client has ended.",
  );
});

test("routed APIs receive archive warnings, so a non-forced archive keeps a non-empty directory", async () => {
  const b = await daemon();
  const wire = await hostWire(b);
  const local = new LocalDaemonClient({
    url: `ws://127.0.0.1:${b.port}/ws`,
    capabilities: {
      [CLIENT_CAPS.workspaceArchiveWarnings]: true,
      [CLIENT_CAPS.projectlessWorkspaces]: true,
    },
  });
  cleanup.push(() => local.close());
  await local.connect();
  const created = await local.createWorkspace({ source: { kind: "managed_directory" } });
  const workspaceId = created.workspace!.id;
  await writeFile(join(created.workspace!.workspaceDirectory, "notes.md"), "keep\n");
  const a = await daemon();
  const { paseo } = await api(a);
  await paseo.hosts.add({ connection: wire.connection, label: "B" });
  const remote = await paseo.hosts.client((await online(paseo)).hosts[0]!.serverId!);

  const blocked = await remote.workspaces.archive(workspaceId);
  expect(blocked.archivedAt).toBeNull();
  expect(blocked.warnings?.map((warning) => warning.code)).toEqual(["directory.not_empty"]);
  expect(await readFile(join(created.workspace!.workspaceDirectory, "notes.md"), "utf8")).toBe(
    "keep\n",
  );

  const forced = await remote.workspaces.archive(workspaceId, { force: true });
  expect(forced.archivedAt).toBeTruthy();
  await remote.dispose();
});

test("routed authority isolates simultaneous sessions and preserves ordinary permission RPC errors", async () => {
  const b = await daemon();
  const a = await daemon();
  const owner = await api(a);
  await owner.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
  const directory = await online(owner.paseo);
  const serverId = directory.hosts[0]!.serverId!;
  const viewerClient = createHostClient(`127.0.0.1:${a.port}`, {
    clientId: "overlapping",
    sessionPermissions: ["daemon.read", "workspace.read"],
    reconnect: { enabled: false },
  });
  await viewerClient.connect();
  const viewer = createPaseoApi(viewerClient);
  cleanup.push(async () => {
    await viewer.dispose();
    await viewerClient.close();
  });
  const remote = await viewer.hosts.client(serverId);
  expect((await remote.workspaces.list()).entries).toEqual([]);
  await expect(
    remote.workspaces.create({ source: { kind: "directory", path: b.paseoHome } }),
  ).rejects.toMatchObject({ code: "access_denied" });
  await expect(viewer.hosts.add({ connection: "127.0.0.1:1" })).rejects.toMatchObject({
    code: "permission_denied",
  });
  expect((await owner.paseo.hosts.list()).hosts).toHaveLength(1);
  const directClient = createHostClient(`127.0.0.1:${b.port}`, {
    clientId: crypto.randomUUID(),
    sessionPermissions: ["daemon.read", "workspace.read"],
    reconnect: { enabled: false },
  });
  await directClient.connect();
  const direct = createPaseoApi(directClient);
  cleanup.push(async () => {
    await direct.dispose();
    await directClient.close();
  });
  const input = { source: { kind: "directory" as const, path: b.workDir } };
  const directError = (await direct.workspaces.create(input).catch((error: unknown) => error)) as {
    code: string;
  };
  const remoteError = (await remote.workspaces.create(input).catch((error: unknown) => error)) as {
    code: string;
  };
  expect(directError.code).toBe("access_denied");
  expect(remoteError.code).toBe(directError.code);
  await remote.dispose();
});

test("distinct origin sessions cannot collide through a caller-selected route scope, including terminal binary output", async () => {
  const b = await daemon();
  const wire = await hostWire(b);
  const a = await daemon();
  const admin = await api(a);
  await admin.paseo.hosts.add({ connection: wire.connection });
  const serverId = (await online(admin.paseo)).hosts[0]!.serverId!;
  const remote = await admin.paseo.hosts.client(serverId);
  const workspace = await remote.workspaces.create({
    source: { kind: "directory", path: b.workDir },
  });
  const one = await workspace.terminals.create({
    command: process.execPath,
    args: ["-e", "process.stdin.on('data', data => process.stdout.write(data))"],
    name: "First",
  });
  const two = await workspace.terminals.create({
    command: process.execPath,
    args: ["-e", "process.stdin.on('data', data => process.stdout.write(data))"],
    name: "Second",
  });
  const firstOrigin = await api(a);
  const secondOrigin = await api(a);
  const first = await RoutePeer.open(firstOrigin.client, serverId);
  const second = await RoutePeer.open(secondOrigin.client, serverId);
  await first.subscribeTerminal(one.id);
  await second.subscribeTerminal(two.id);
  expect(wire.connections()).toBe(1);
  first.input("FIRST_ONLY\n");
  second.input("SECOND_ONLY\n");
  await expect.poll(() => first.output(), { timeout: 15000 }).toContain("FIRST_ONLY");
  await expect.poll(() => second.output(), { timeout: 15000 }).toContain("SECOND_ONLY");
  expect(first.output()).not.toContain("SECOND_ONLY");
  expect(second.output()).not.toContain("FIRST_ONLY");
  const firstBytes = new Uint8Array([0, 255, 128, 173]);
  const secondBytes = new Uint8Array([173, 128, 255, 0]);
  const paths = await Promise.all([
    first.upload("first.bin", firstBytes),
    second.upload("second.bin", secondBytes),
  ]);
  expect((await readFile(paths[0]!)).equals(firstBytes)).toBe(true);
  expect((await readFile(paths[1]!)).equals(secondBytes)).toBe(true);

  const unwrapped = wire.frames.map((frame) => {
    if (
      frame.binary &&
      frame.bytes.length > 4 &&
      frame.bytes[0] === 0x31 &&
      (frame.bytes[3]! & 0x07) === 0x07
    ) {
      return {
        binary: frame.bytes[2] === 1,
        bytes: inflateRawSync(frame.bytes.subarray(4)),
      };
    }
    return frame;
  });
  const binary = unwrapped.filter((frame) => frame.binary);
  expect(binary.length).toBeGreaterThan(0);
  expect(binary.every((frame) => decodeHostRouteFrame(frame.bytes) !== null)).toBe(true);
  expect(
    binary.some((frame) => {
      const payload = decodeHostRouteFrame(frame.bytes)!.payload;
      return Buffer.from(payload).equals(
        encodeTerminalStreamFrame({
          opcode: TerminalStreamOpcode.Input,
          slot: 0,
          payload: "FIRST_ONLY\n",
        }),
      );
    }),
  ).toBe(true);
  const json = unwrapped
    .filter((frame) => !frame.binary)
    .map((frame) => JSON.parse(frame.bytes.toString()));
  expect(json.filter((frame) => frame.type === "hello")).toHaveLength(1);
  expect(json.some((frame) => frame.message?.type === "hosts.link.open.request")).toBe(true);
  expect(
    json.some((frame) => frame.message?.binary === true || frame.message?.payload?.binary === true),
  ).toBe(false);
  await first.close();
  second.input("STILL_SECOND\n");
  await expect.poll(() => second.output(), { timeout: 15000 }).toContain("STILL_SECOND");
  await second.close();
  await one.kill();
  await two.kill();
  await remote.dispose();
});

import {
  encodeFileTransferFrame,
  FileTransferOpcode,
  decodeHostRouteFrame,
  decodeTerminalStreamFrame,
  encodeTerminalStreamFrame,
  TerminalStreamOpcode,
} from "@getpaseo/protocol/binary-frames/index";
import {
  WSOutboundMessageSchema,
  type SessionOutboundMessage,
  type SessionInboundMessage,
} from "@getpaseo/protocol/messages";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
class RoutePeer {
  readonly messages: SessionOutboundMessage[] = [];
  readonly bytes: Uint8Array[] = [];
  private slot = -1;
  private detach = () => {};
  private constructor(
    private readonly origin: DaemonClient,
    private readonly routeId: string,
  ) {
    const binary = origin.subscribeHostFrames((frame) => {
      if (frame.routeId === routeId) this.bytes.push(frame.payload);
    });
    const text = origin.subscribeRawMessages((message) => {
      if (message.type !== "hosts.route.frame" || message.payload.subscriptionId !== routeId)
        return;
      {
        const frame = WSOutboundMessageSchema.parse(JSON.parse(message.payload.data));
        if (frame.type === "session") this.messages.push(frame.message);
      }
    });
    this.detach = () => {
      binary();
      text();
    };
  }
  static async open(origin: DaemonClient, serverId: string) {
    const peer = new RoutePeer(
      origin,
      await origin.openHostRoute(serverId, "same-untrusted-scope"),
    );
    origin.sendHostFrame(
      peer.routeId,
      JSON.stringify({
        type: "hello",
        clientId: "same-untrusted-client",
        clientType: "cli",
        protocolVersion: 1,
        capabilities: { owned_subscriptions: true },
      }),
    );
    await expect
      .poll(
        () =>
          peer.messages.filter(
            (message) => message.type === "status" && message.payload.status === "server_info",
          ).length,
        { timeout: 15000 },
      )
      .toBe(1);
    const info = peer.messages.find(
      (message) => message.type === "status" && message.payload.status === "server_info",
    );
    if (info?.type !== "status") throw new Error("Missing routed server info");
    expect(info.payload).toMatchObject({
      sourceId: `route:owner:${origin.getLastServerInfoMessage()!.serverId}:owner`,
    });
    expect(info.payload).not.toHaveProperty("principalId");
    return peer;
  }
  send(message: SessionInboundMessage) {
    this.origin.sendHostFrame(this.routeId, JSON.stringify({ type: "session", message }));
  }
  async subscribeTerminal(terminalId: string) {
    this.send({ type: "subscribe_terminal_request", terminalId, requestId: "same-request" });
    await expect
      .poll(
        () =>
          this.messages.filter((message) => message.type === "subscribe_terminal_response").length,
        { timeout: 15000 },
      )
      .toBe(1);
    const response = this.messages.find(
      (message) => message.type === "subscribe_terminal_response",
    );
    if (response?.type !== "subscribe_terminal_response" || response.payload.slot === null)
      throw new Error("Missing terminal response");
    this.slot = response.payload.slot!;
  }
  input(text: string) {
    this.origin.sendHostFrame(
      this.routeId,
      encodeTerminalStreamFrame({
        opcode: TerminalStreamOpcode.Input,
        slot: this.slot,
        payload: text,
      }),
    );
  }
  async upload(fileName: string, bytes: Uint8Array) {
    const requestId = "same-upload-request";
    const modifiedAt = new Date().toISOString();
    this.send({
      type: "file.upload.request",
      requestId,
      fileName,
      mimeType: "application/octet-stream",
      size: bytes.length,
      modifiedAt,
    });
    for (const frame of [
      encodeFileTransferFrame({
        opcode: FileTransferOpcode.FileBegin,
        requestId,
        metadata: {
          mime: "application/octet-stream",
          size: bytes.length,
          encoding: "binary",
          modifiedAt,
          fileName,
        },
      }),
      encodeFileTransferFrame({ opcode: FileTransferOpcode.FileChunk, requestId, payload: bytes }),
      encodeFileTransferFrame({ opcode: FileTransferOpcode.FileEnd, requestId }),
    ])
      this.origin.sendHostFrame(this.routeId, frame);
    await expect
      .poll(() => this.messages.some((message) => message.type === "file.upload.response"), {
        timeout: 15000,
      })
      .toBe(true);
    const response = this.messages.find((message) => message.type === "file.upload.response");
    if (response?.type !== "file.upload.response" || !response.payload.file)
      throw new Error("Upload failed");
    return response.payload.file.path;
  }
  output() {
    return this.bytes
      .flatMap((bytes) => {
        const frame = decodeTerminalStreamFrame(bytes);
        return frame?.opcode === TerminalStreamOpcode.Output
          ? [new TextDecoder().decode(frame.payload)]
          : [];
      })
      .join("");
  }
  async close() {
    this.detach();
    this.origin.closeHostRoute(this.routeId);
  }
}

import { mkdir, writeFile, readFile, chmod, stat } from "node:fs/promises";
import { join, dirname, basename } from "node:path";
import { userInfo } from "node:os";
import { resolveDaemonVersion } from "../daemon-version.js";

test("identity discovery failures remain inspectable and changing a pinned destination requires explicit replacement", async () => {
  const a = await daemon();
  const b = await daemon();
  const c = await daemon();
  const { paseo } = await api(a);
  const self = await paseo.hosts.add({ connection: `127.0.0.1:${a.port}` });
  await expect
    .poll(async () => (await paseo.hosts.list()).hosts[0]!.error?.code, { timeout: 15000 })
    .toBe("self_host");
  expect((await paseo.hosts.list()).hosts[0]!.serverId).toBe(a.daemon.getServerId());
  await paseo.hosts.remove(self.registrationId);
  const original = await paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
  const bId = (await online(paseo)).hosts[0]!.serverId;
  const duplicate = await paseo.hosts.add({ connection: `ws://127.0.0.1:${b.port}/ws` });
  await expect
    .poll(async () => (await paseo.hosts.list()).hosts[1]!.error?.code, { timeout: 15000 })
    .toBe("duplicate_host");
  expect((await paseo.hosts.list()).hosts[1]!.serverId).toBe(bId);
  await paseo.hosts.remove(duplicate.registrationId);
  await paseo.hosts.update(original.registrationId, { connection: `127.0.0.1:${c.port}` });
  await expect
    .poll(async () => (await paseo.hosts.list()).hosts[0]!.error?.code, { timeout: 15000 })
    .toBe("server_id_mismatch");
  expect((await paseo.hosts.list()).hosts[0]!.serverId).toBe(bId);
  await paseo.hosts.update(original.registrationId, {
    connection: `127.0.0.1:${c.port}`,
    replaceIdentity: true,
  });
  expect((await online(paseo)).hosts[0]!.serverId).toBe(c.daemon.getServerId());
});

test("disabled host configuration and source survive a fresh daemon instance", async () => {
  const root = await createTempDir("paseo-host-restart-");
  const a = await createTestPaseoDaemon({ paseoHomeRoot: root, cleanup: false });
  cleanup.push(() => a.close());
  const { paseo } = await api(a);
  const host = await paseo.hosts.add({
    connection: "tcp://127.0.0.1:1?password=secret",
    label: "Persistent",
    metadata: { team: "infra" },
    sourceKey: "stable",
  });
  await paseo.hosts.update(host.registrationId, { enabled: false });
  // Windows exposes inherited ACLs, not POSIX owner/group/other mode bits.
  if (process.platform !== "win32")
    expect((await stat(join(a.paseoHome, "hosts.json"))).mode & 0o777).toBe(0o600);
  await a.close();
  const restarted = await createTestPaseoDaemon({ paseoHomeRoot: root, cleanup: false });
  cleanup.push(() => restarted.close());
  const next = await api(restarted);
  expect((await next.paseo.hosts.list()).hosts).toEqual([
    expect.objectContaining({
      registrationId: host.registrationId,
      label: "Persistent",
      metadata: { team: "infra" },
      source: { id: "owner", key: "stable" },
      enabled: false,
      status: "disabled",
    }),
  ]);
});

test("server plugins use ordinary remote SDK operations and retain qualified source ownership on B", async () => {
  const b = await daemon();
  const a = await daemon();
  const { paseo, client } = await api(a);
  await paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
  const serverId = (await online(paseo)).hosts[0]!.serverId!;
  const directory = join(a.workDir, "host-plugin");
  await mkdir(directory);
  await writeFile(
    join(directory, "paseo-plugin.json"),
    JSON.stringify({
      id: "connected-host-test",
      requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
    }),
  );
  await writeFile(
    join(directory, "index.server.ts"),
    `
import { defineRpc } from "@getpaseo/plugin";
import { randomBytes } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { z } from "zod";
const operate = defineRpc({ name: "operate", input: z.object({ serverId: z.string(), path: z.string() }), output: z.object({ workspaceId: z.string(), registrationId: z.string(), sourceId: z.string() }) });
export default function contribute(server) {
  server.handle(operate, async (input) => {
    const remote = await server.paseo.hosts.client(input.serverId);
    try {
      const workspace = await remote.workspaces.create({ source: { kind: "directory", path: input.path }, title: "Plugin remote workspace" });
      const host = await remote.hosts.add({ connection: "127.0.0.1:1", sourceKey: "plugin-stable", metadata: { team: "plugin" } });
      return { workspaceId: workspace.id, registrationId: host.registrationId, sourceId: host.source.id };
    } finally { await remote.dispose(); }
  });
  return () => {};
}`,
  );
  await client.patchDaemonConfig({ pluginsEnabled: true });
  await client.installDirectoryPlugin(directory);
  const result = await client.invokePluginRpc("connected-host-test", "operate", {
    serverId,
    path: b.workDir,
  });
  expect(result).toEqual({
    workspaceId: expect.stringMatching(/^wks_/),
    registrationId: expect.stringMatching(/^hst_/),
    sourceId: `route:owner:${a.daemon.getServerId()}:plugin%3Aconnected-host-test`,
  });
  const direct = await api(b);
  expect((await direct.paseo.workspaces.list()).entries).toHaveLength(1);
  expect((await direct.paseo.hosts.list()).hosts[0]).toMatchObject({
    source: {
      id: `route:owner:${a.daemon.getServerId()}:plugin%3Aconnected-host-test`,
      key: "plugin-stable",
    },
    metadata: { team: "plugin" },
  });
  await client.removePlugin("connected-host-test");
  expect((await direct.paseo.workspaces.list()).entries).toHaveLength(1);
});

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

let builtCliDir: string | undefined;
let builtCliEntrypointPromise: Promise<string> | undefined;

// Bundle the CLI via packages/cli/scripts/build.mjs once per test file so every invocation runs as
// a plain `node` subprocess without repeating cold `tsx` startup or reading a stale `packages/cli/dist`.
async function getBuiltCliEntrypoint(): Promise<string> {
  builtCliEntrypointPromise ??= (async () => {
    const outDir = await createTempDir("paseo-hosts-cli-", { cleanup: "manual" });
    builtCliDir = outDir;
    const { entrypoint } = await buildCli({
      outDir,
      conditions: ["source"],
      minify: false,
      clean: false,
    });
    return entrypoint;
  })();
  return builtCliEntrypointPromise;
}

afterAll(async () => {
  if (builtCliDir) {
    const dir = builtCliDir;
    builtCliDir = undefined;
    builtCliEntrypointPromise = undefined;
    await removeTempDir(dir);
  }
});

async function runCli(args: string[], options: { env?: NodeJS.ProcessEnv; timeout?: number } = {}) {
  const entrypoint = await getBuiltCliEntrypoint();
  return promisify(execFile)(process.execPath, [entrypoint, ...args], {
    timeout: options.timeout ?? 20000,
    windowsHide: true,
    ...(options.env ? { env: options.env } : {}),
  });
}

test("CLI host commands manage the selected daemon and emit secret-free structured output", async () => {
  const a = await daemon();
  const cli = async (...args: string[]) =>
    JSON.parse((await runCli(["--host", `127.0.0.1:${a.port}`, "host", ...args, "--json"])).stdout);
  const malformed = await cli("add", "alice:example-secret@localhost:6767").catch(
    (error: unknown) => error,
  );
  expect(malformed).toHaveProperty("stderr");
  expect((malformed as { stderr: string }).stderr).toContain("invalid_connection");
  expect((malformed as { stderr: string }).stderr).not.toContain("example-secret");
  expect(await cli("ls")).toEqual([]);
  const saved = await cli(
    "add",
    "tcp://127.0.0.1:1?password=cli-secret",
    "--label",
    "CLI host",
    "--meta",
    "team=infra",
  );
  expect(saved).toMatchObject({
    label: "CLI host",
    metadata: { team: "infra" },
    registrationId: expect.stringMatching(/^hst_/),
  });
  expect(JSON.stringify(await cli("ls"))).not.toContain("cli-secret");
  expect(
    await cli(
      "update",
      saved.registrationId,
      "--meta",
      "team=tools",
      "--meta",
      "other=value",
      "--remove-meta",
      "team",
    ),
  ).toMatchObject({ metadata: { other: "value" } });
  expect(await cli("disable", saved.registrationId)).toMatchObject({
    status: "disabled",
    enabled: false,
  });
  expect(await cli("inspect", saved.registrationId)).toMatchObject({
    enabled: false,
    targetDescription: "tcp://127.0.0.1:1",
  });
  expect(await cli("enable", saved.registrationId)).toMatchObject({ enabled: true });
  await cli("rm", saved.registrationId);
  expect(await cli("ls")).toEqual([]);
}, 60000);

test("resuming an A session with narrower grants terminates existing routes and restores observations with current authority", async () => {
  const b = await daemon();
  const a = await daemon();
  const admin = await api(a);
  await admin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
  const serverId = (await online(admin.paseo)).hosts[0]!.serverId!;
  const origin = createHostClient(`127.0.0.1:${a.port}`, {
    clientId: "resumed-authority",
    reconnect: { enabled: false },
  });
  await origin.connect();
  const paseo = createPaseoApi(origin);
  cleanup.push(async () => {
    await paseo.dispose();
    await origin.close();
  });
  const remote = await paseo.hosts.client(serverId);
  const observed = await remote.workspaces.list({ subscribe: {} });
  const snapshots: unknown[] = [];
  observed.subscription.subscribe({
    snapshot: (snapshot) => snapshots.push(snapshot),
    update() {},
  });
  const restricted = createHostClient(`127.0.0.1:${a.port}`, {
    clientId: "resumed-authority",
    sessionPermissions: ["daemon.read", "workspace.read"],
    reconnect: { enabled: false },
  });
  await restricted.connect();
  cleanup.push(() => restricted.close());
  await expect.poll(() => snapshots.length, { timeout: 15000 }).toBe(2);
  await expect(
    remote.workspaces.create({ source: { kind: "directory", path: b.workDir } }),
  ).rejects.toMatchObject({ code: "access_denied" });
  expect((await remote.workspaces.list()).entries).toEqual([]);
  await remote.dispose();
});

import { WebSocketServer, WebSocket } from "ws";
import { createServer } from "node:http";
import type { Socket } from "node:net";
import { once } from "node:events";
import { hashSync } from "bcryptjs";

test("old capabilities fail before execution and authentication errors recover through credential replacement", async () => {
  const http = createServer();
  const ws = new WebSocketServer({ server: http });
  const operations: string[] = [];
  ws.on("connection", (socket) =>
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString());
      if (frame.type === "hello")
        socket.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "status",
              payload: {
                status: "server_info",
                serverId: "srv_old",
                hostname: "old",
                version: "0.1.0",
              },
            },
          }),
        );
      else if (frame.type === "session") operations.push(frame.message.type);
    }),
  );
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  cleanup.push(async () => {
    for (const socket of ws.clients) socket.terminate();
    await new Promise<void>((resolve) => ws.close(() => resolve()));
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Missing old daemon port");
  const old = createHostClient(`127.0.0.1:${address.port}`, {
    clientId: "old-capability",
    reconnect: { enabled: false },
  });
  await old.connect();
  cleanup.push(() => old.close());
  await expect(createPaseoApi(old).hosts.add({ connection: "127.0.0.1:1" })).rejects.toMatchObject({
    code: "unsupported_capability",
  });
  expect(operations).toEqual([]);
  const a = await daemon();
  const { paseo } = await api(a);
  const registration = await paseo.hosts.add({ connection: `127.0.0.1:${address.port}` });
  await expect
    .poll(async () => (await paseo.hosts.list()).hosts[0]!.error?.code, { timeout: 15000 })
    .toBe("unsupported_capability");
  await expect(paseo.hosts.client("srv_old")).rejects.toMatchObject({
    code: "unsupported_capability",
  });
  expect(operations).toEqual([]);
  await paseo.hosts.remove(registration.registrationId);
  const b = await createTestPaseoDaemon({ auth: { password: hashSync("right-password", 4) } });
  cleanup.push(() => b.close());
  const saved = await paseo.hosts.add({
    connection: `tcp://127.0.0.1:${b.port}?password=wrong-password`,
  });
  await expect
    .poll(async () => (await paseo.hosts.list()).hosts[0]!.error?.code, { timeout: 15000 })
    .toBe("authentication_failed");
  expect((await paseo.hosts.list()).hosts[0]).toMatchObject({
    status: "error",
    nextRetryAt: null,
  });
  expect(JSON.stringify(await paseo.hosts.list())).not.toContain("wrong-password");
  await paseo.hosts.update(saved.registrationId, {
    connection: `tcp://127.0.0.1:${b.port}?password=right-password`,
  });
  expect((await online(paseo)).hosts[0]!.serverId).toBe(b.daemon.getServerId());
});

test("a host link says it keeps the password, and brings no device key to save a sign-in for", async () => {
  const b = await daemon({ auth: { password: hashSync("right-password", 4) } });
  const hellos: unknown[] = [];
  const bridge = await startDaemonBridge(b.port, () => ({
    toDaemon: (frame) => {
      const message = JSON.parse(frame);
      if (message.type === "hello") hellos.push(message);
      return frame;
    },
  }));
  cleanup.push(() => bridge.close());
  const a = await daemon();
  const { paseo } = await api(a);

  await paseo.hosts.add({ connection: `tcp://${bridge.endpoint}?password=right-password` });
  await online(paseo);

  expect(hellos[0]).toMatchObject({ capabilities: { keeps_host_password: true } });
  expect(hellos[0]).not.toHaveProperty("device");
});

async function updatableDestination() {
  let features: { connectedHosts: boolean; hostMultiplexing: boolean } | undefined;
  let holding = false;
  const held: (() => void)[] = [];
  let connections = 0;
  const http = createServer();
  const ws = new WebSocketServer({ server: http });
  ws.on("connection", (socket) => {
    connections++;
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString());
      if (frame.type === "ping") socket.send(JSON.stringify({ type: "pong" }));
      if (frame.type !== "hello") return;
      const reply = () =>
        socket.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "status",
              payload: {
                status: "server_info",
                serverId: "srv_updated",
                hostname: "updated",
                version: "0.12.0",
                ...(features ? { features } : {}),
              },
            },
          }),
        );
      if (holding) held.push(reply);
      else reply();
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  cleanup.push(async () => {
    for (const socket of ws.clients) socket.terminate();
    await new Promise<void>((resolve) => ws.close(() => resolve()));
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Missing destination port");
  return {
    port: address.port,
    connections: () => connections,
    hold: () => {
      holding = true;
    },
    update: () => {
      features = { connectedHosts: true, hostMultiplexing: true };
      holding = false;
      for (const reply of held.splice(0)) reply();
    },
  };
}
async function capabilityRetry(paseo: ReturnType<typeof createPaseoApi>): Promise<number> {
  let retryAt = "";
  await expect
    .poll(
      async () => {
        const row = (await paseo.hosts.list()).hosts[0];
        retryAt = row?.nextRetryAt ?? "";
        return row;
      },
      { timeout: 15000 },
    )
    .toMatchObject({
      status: "offline",
      nextRetryAt: expect.any(String),
      error: { code: "unsupported_capability" },
    });
  return Date.parse(retryAt);
}

test("a destination updated past unsupported_capability keeps its guidance while retrying and comes online, while duplicate_host stays terminal", async () => {
  const destination = await updatableDestination();
  const a = await daemon();
  const { paseo } = await api(a);
  const host = await paseo.hosts.add({ connection: `127.0.0.1:${destination.port}` });
  await capabilityRetry(paseo);
  destination.hold();
  await expect
    .poll(async () => (await paseo.hosts.list()).hosts[0], { timeout: 15000 })
    .toMatchObject({ status: "connecting", error: { code: "unsupported_capability" } });
  await expect(paseo.hosts.client("srv_updated")).rejects.toMatchObject({
    code: "unsupported_capability",
  });
  destination.update();
  expect((await online(paseo)).hosts[0]).toMatchObject({
    registrationId: host.registrationId,
    serverId: "srv_updated",
    nextRetryAt: null,
    error: null,
  });
  await paseo.hosts.add({ connection: `ws://127.0.0.1:${destination.port}/ws` });
  await expect
    .poll(async () => (await paseo.hosts.list()).hosts[1], { timeout: 15000 })
    .toMatchObject({ status: "error", nextRetryAt: null, error: { code: "duplicate_host" } });
});

test("disabling or removing a host cancels its pending capability retry", async () => {
  const destination = await updatableDestination();
  const a = await daemon();
  const { paseo } = await api(a);
  const host = await paseo.hosts.add({ connection: `127.0.0.1:${destination.port}` });
  let retryAt = await capabilityRetry(paseo);
  let connections = destination.connections();
  await paseo.hosts.update(host.registrationId, { enabled: false });
  await new Promise((resolve) => setTimeout(resolve, retryAt - Date.now() + 500));
  expect(destination.connections()).toBe(connections);
  await paseo.hosts.update(host.registrationId, { enabled: true });
  retryAt = await capabilityRetry(paseo);
  connections = destination.connections();
  await paseo.hosts.remove(host.registrationId);
  await new Promise((resolve) => setTimeout(resolve, retryAt - Date.now() + 500));
  expect(destination.connections()).toBe(connections);
});

import {
  createDaemonChannel,
  exportPublicKey,
  generateKeyPair,
  openDaemonSecureChannel,
  type Transport,
} from "@getpaseo/relay/e2ee";
test("a capability retry over a relay keeps the protected endpoint security it negotiated", async () => {
  const keys = generateKeyPair();
  const legacyReceived: unknown[] = [];
  let connections = 0;
  let retryClosed = false;
  const http = createServer();
  const ws = new WebSocketServer({ server: http });
  ws.on("connection", (socket) => {
    connections++;
    const wire: Transport = {
      send: (data) => socket.send(data),
      close: (code, reason) => socket.close(code, reason),
      onmessage: null,
      onclose: null,
      onerror: null,
    };
    socket.on("message", (data, isBinary) => {
      const bytes = Buffer.from(data as Buffer);
      wire.onmessage?.({
        data: isBinary
          ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
          : bytes.toString(),
        isBinary,
      });
    });
    socket.on("close", (code, reason) => wire.onclose?.(code, reason.toString()));
    if (connections > 1) {
      socket.on("close", () => {
        retryClosed = true;
      });
      void createDaemonChannel(wire, keys, {
        onmessage: (data) => legacyReceived.push(data),
      }).catch(() => {});
      return;
    }
    const channel = openDaemonSecureChannel(wire, {
      daemonKeyPair: keys,
      events: {
        onmessage: (data) => {
          if (typeof data !== "string" || JSON.parse(data).type !== "hello") return;
          void channel.then((secure) =>
            secure.send(
              JSON.stringify({
                type: "session",
                message: {
                  type: "status",
                  payload: {
                    status: "server_info",
                    serverId: "srv_relayed",
                    hostname: "relayed",
                    version: "0.12.0",
                  },
                },
              }),
            ),
          );
        },
      },
    });
    void channel.catch(() => {});
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  cleanup.push(async () => {
    for (const socket of ws.clients) socket.terminate();
    await new Promise<void>((resolve) => ws.close(() => resolve()));
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Missing relay port");
  const a = await daemon();
  const { paseo } = await api(a);
  await paseo.hosts.add({
    connection: `relay://127.0.0.1:${address.port}/srv_relayed?key=${encodeURIComponent(exportPublicKey(keys.publicKey))}`,
  });
  await capabilityRetry(paseo);
  await expect.poll(() => retryClosed, { timeout: 15000 }).toBe(true);
  expect(legacyReceived).toEqual([]);
});

test("an unreachable saved target becomes online after its daemon starts without being added again", async () => {
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const address = reservation.address();
  if (!address || typeof address === "string") throw new Error("Missing reserved port");
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const a = await daemon();
  const { paseo } = await api(a);
  const host = await paseo.hosts.add({ connection: `127.0.0.1:${address.port}` });
  await expect
    .poll(async () => (await paseo.hosts.list()).hosts[0]!.status, { timeout: 15000 })
    .toBe("offline");
  const b = await createTestPaseoDaemon({ listenPort: address.port });
  cleanup.push(() => b.close());
  expect((await online(paseo)).hosts[0]).toMatchObject({
    registrationId: host.registrationId,
    serverId: b.daemon.getServerId(),
    status: "online",
    nextRetryAt: null,
    error: null,
  });
});

test("saved hosts do not persist live reachability after a disconnect", async () => {
  const b = await daemon();
  const a = await daemon();
  const { paseo } = await api(a);
  const saved = await paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
  await online(paseo);
  await b.close();
  await expect
    .poll(async () => (await paseo.hosts.list()).hosts[0]!.status, { timeout: 15000 })
    .toBe("offline");
  const stored = JSON.parse(await readFile(join(a.paseoHome, "hosts.json"), "utf8")) as Record<
    string,
    unknown
  >[];
  expect(stored).toHaveLength(1);
  expect(stored[0]).toMatchObject({
    registrationId: saved.registrationId,
    connection: `127.0.0.1:${b.port}`,
    enabled: true,
  });
  expect(stored[0]?.status).toBe("connecting");
  expect(stored[0]?.lastOnlineAt).toBeNull();
  expect(stored[0]?.nextRetryAt).toBeNull();
  expect(stored[0]?.error).toBeNull();
  expect(stored[0]?.version).toBeUndefined();
  expect(stored[0]?.permissions).toBeUndefined();
  expect(stored[0]?.connectedAt).toBeUndefined();
});

test("loading a file with old live fields rewrites live fields to neutral values", async () => {
  const { ConnectedHosts } = await import("./index.js");
  const home = await mkdtemp(join(tmpdir(), "hosts-legacy-"));
  cleanup.push(() => rm(home, { recursive: true, force: true }));
  const config = {
    registrationId: "saved-legacy",
    serverId: "srv_legacy",
    label: "Legacy",
    source: { id: "owner", key: "stable" },
    metadata: { team: "infra" },
    enabled: false,
    targetDescription: "127.0.0.1:1",
    connection: "127.0.0.1:1",
  };
  // Exact shape a preceding daemon persisted: twelve schema keys in schema
  // order, live values present, no version/permissions/connectedAt.
  const legacy = [
    {
      registrationId: "saved-legacy",
      serverId: "srv_legacy",
      label: "Legacy",
      source: { id: "owner", key: "stable" },
      metadata: { team: "infra" },
      enabled: false,
      status: "online",
      targetDescription: "127.0.0.1:1",
      lastOnlineAt: "2026-01-01T00:00:00.000Z",
      nextRetryAt: "2026-01-01T00:01:00.000Z",
      error: { code: "host_offline", message: "stale" },
      connection: "127.0.0.1:1",
    },
  ];
  await writeFile(join(home, "hosts.json"), JSON.stringify(legacy));
  const registry = new ConnectedHosts(home, { serverId: "self", label: "self" });
  cleanup.push(() => registry.close());
  const directory = await registry.list();
  expect(directory.hosts).toEqual([
    expect.objectContaining({
      registrationId: "saved-legacy",
      serverId: "srv_legacy",
      label: "Legacy",
      source: { id: "owner", key: "stable" },
      metadata: { team: "infra" },
      enabled: false,
      status: "disabled",
      targetDescription: "127.0.0.1:1",
    }),
  ]);
  expect(directory.hosts[0]?.lastOnlineAt).toBeNull();
  expect(directory.hosts[0]?.error).toBeNull();
  expect(JSON.parse(await readFile(join(home, "hosts.json"), "utf8"))).toEqual([
    {
      ...config,
      status: "disabled",
      lastOnlineAt: null,
      nextRetryAt: null,
      error: null,
    },
  ]);
});

// Preceding daemon's saved-row schema, derived from the protocol summary so
// it cannot drift from the published shape silently.
const PreviousSavedRowSchema = HostSummarySchema.extend({ connection: z.string() });

test("saved hosts parse with the preceding daemon schema after a host comes online", async () => {
  const b = await daemon();
  const a = await daemon();
  const { paseo } = await api(a);
  const saved = await paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
  await online(paseo);
  const stored = JSON.parse(await readFile(join(a.paseoHome, "hosts.json"), "utf8")) as unknown;
  const parsed = z.array(PreviousSavedRowSchema).parse(stored);
  expect(parsed).toHaveLength(1);
  expect(parsed[0]).toMatchObject({
    registrationId: saved.registrationId,
    connection: `127.0.0.1:${b.port}`,
    enabled: true,
    status: "connecting",
    lastOnlineAt: null,
    nextRetryAt: null,
    error: null,
  });
});

test("loading a file without the four live fields rewrites it with neutral placeholders", async () => {
  const { ConnectedHosts } = await import("./index.js");
  const home = await mkdtemp(join(tmpdir(), "hosts-sparse-"));
  cleanup.push(() => rm(home, { recursive: true, force: true }));
  const sparse = [
    {
      registrationId: "saved-sparse",
      serverId: "srv_sparse",
      label: "Sparse",
      source: { id: "owner", key: "stable" },
      metadata: { team: "infra" },
      enabled: true,
      targetDescription: "127.0.0.1:1",
      connection: "127.0.0.1:1",
    },
  ];
  await writeFile(join(home, "hosts.json"), JSON.stringify(sparse));
  const registry = new ConnectedHosts(home, { serverId: "self", label: "self" });
  cleanup.push(() => registry.close());
  const directory = await registry.list();
  expect(directory.hosts).toEqual([
    expect.objectContaining({
      registrationId: "saved-sparse",
      enabled: true,
      status: "connecting",
      lastOnlineAt: null,
      nextRetryAt: null,
      error: null,
    }),
  ]);
  expect(JSON.parse(await readFile(join(home, "hosts.json"), "utf8"))).toEqual([
    {
      ...sparse[0],
      status: "connecting",
      lastOnlineAt: null,
      nextRetryAt: null,
      error: null,
    },
  ]);
});

test("losing a sent mutation result retains ordinary errors, identifies the destination and never replays it", async () => {
  const b = await daemon();
  const a = await daemon();
  const { paseo, client } = await api(a);
  await paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
  const serverId = (await online(paseo)).hosts[0]!.serverId!;
  const remote = await paseo.hosts.client(serverId);
  const pending = remote.config.patch({ pluginsEnabled: false });
  const result = pending.catch((error: unknown) => error);
  await client.close();
  expect(await result).toMatchObject({
    code: "DAEMON_CONNECTION_LOST",
    outcome: "unknown",
    serverId,
  });
  await expect(remote.workspaces.list()).rejects.toMatchObject({
    code: "DAEMON_CONNECTION_LOST",
    serverId,
  });
  await expect(remote.terminals.list()).rejects.toThrow("Transport not connected");
  const creation = {
    source: { kind: "directory" as const, path: "/tmp" },
    workspaceId: "offline-never-created",
  };
  await expect(remote.workspaces.create(creation)).rejects.toThrow("Transport not connected");
  await remote.dispose();
});

test("disposing an origin during routed handshake settles acquisition and closes only its pending session", async () => {
  const http = createServer();
  const ws = new WebSocketServer({ server: http });
  let connections = 0;
  let routeHello = false;
  let routeClosed = false;
  ws.on("connection", (socket) => {
    connections++;
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString());
      if (frame.type === "ping") socket.send(JSON.stringify({ type: "pong" }));
      if (frame.type === "hello")
        socket.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "status",
              payload: {
                status: "server_info",
                serverId: "srv_pending",
                hostname: "pending",
                version: "0.12.0",
                features: {
                  connectedHosts: true,
                  hostMultiplexing: true,
                  ownedSubscriptions: true,
                },
              },
            },
          }),
        );
      if (frame.message?.type === "hosts.link.open.request")
        socket.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "hosts.link.open.response",
              payload: { requestId: frame.message.requestId, routeId: "pending-channel" },
            },
          }),
        );
      if (frame.message?.type === "hosts.route.frame.request") routeHello = true;
      if (frame.message?.type === "hosts.route.close.request") routeClosed = true;
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  cleanup.push(async () => {
    for (const socket of ws.clients) socket.terminate();
    await new Promise<void>((resolve) => ws.close(() => resolve()));
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Missing pending endpoint port");
  const a = await daemon();
  const { paseo } = await api(a);
  await paseo.hosts.add({ connection: `127.0.0.1:${address.port}` });
  await online(paseo);
  const pending = paseo.hosts.client("srv_pending");
  const result = pending.catch((error: unknown) => error);
  await expect.poll(() => routeHello, { timeout: 15000 }).toBe(true);
  await paseo.dispose();
  expect(await result).toBeInstanceOf(Error);
  await expect.poll(() => routeClosed, { timeout: 15000 }).toBe(true);
  expect(ws.clients.size).toBe(1);
  expect(connections).toBe(1);
  routeClosed = false;
  const next = await api(a);
  await expect(next.paseo.hosts.client("srv_pending")).rejects.toMatchObject({
    code: "host_offline",
    serverId: "srv_pending",
  });
  await expect.poll(() => routeClosed, { timeout: 15000 }).toBe(true);
  expect(ws.clients.size).toBe(1);
  expect(connections).toBe(1);
  expect((await next.paseo.workspaces.list()).entries).toEqual([]);
  expect((await next.paseo.hosts.list()).hosts[0]?.status).toBe("online");
});

test("source-key registration remains idempotent at directory capacity", async () => {
  const { ConnectedHosts } = await import("./index.js");
  const home = await createTempDir("hosts-capacity-");
  const rows = Array.from({ length: 128 }, (_, index) => ({
    registrationId: `saved-${index}`,
    serverId: null,
    label: null,
    source: { id: "plugin:capacity", key: `key-${index}` },
    metadata: {},
    enabled: false,
    status: "disabled",
    targetDescription: "127.0.0.1:1",
    lastOnlineAt: null,
    nextRetryAt: null,
    error: null,
    connection: "127.0.0.1:1",
  }));
  await writeFile(join(home, "hosts.json"), JSON.stringify(rows));
  const registry = new ConnectedHosts({ home, self: { serverId: "self", label: "self" } });
  cleanup.push(() => registry.close());
  const actor = { sourceId: "plugin:capacity", manageSources: false };
  await expect(
    registry.add({ connection: "127.0.0.1:1", sourceKey: "key-0" }, actor),
  ).resolves.toMatchObject({ registrationId: "saved-0", enabled: false });
  await expect(
    registry.add({ connection: "127.0.0.1:1", sourceKey: "new" }, actor),
  ).rejects.toMatchObject({ code: "resource_limit" });
});

/** Real WebSocket proxy records the A–B physical wire without replacing either daemon. */
async function hostWire(b: TestPaseoDaemon, options: { legacyFlowControl?: boolean } = {}) {
  const http = createServer();
  const wss = new WebSocketServer({ server: http });
  const frames: { binary: boolean; bytes: Buffer; direction: "toB" | "fromB" }[] = [];
  let connections = 0;
  wss.on("connection", (downstream) => {
    connections++;
    const upstream = new WebSocket(`ws://127.0.0.1:${b.port}/ws`);
    const pending: (() => void)[] = [];
    upstream.on("open", () => {
      for (const send of pending.splice(0)) send();
    });
    downstream.on("message", (data, binary) => {
      let bytes = Buffer.from(data as Buffer);
      if (options.legacyFlowControl && !binary) {
        const envelope = JSON.parse(bytes.toString());
        if (envelope.message?.type === "hosts.link.open.request") {
          delete envelope.message.flowControl;
          bytes = Buffer.from(JSON.stringify(envelope));
        }
      }
      frames.push({ binary, bytes, direction: "toB" });
      const send = () => {
        if (upstream.readyState === 1) upstream.send(bytes, { binary });
      };
      if (upstream.readyState === 0) pending.push(send);
      else send();
    });
    upstream.on("message", (data, binary) => {
      const bytes = Buffer.from(data as Buffer);
      frames.push({ binary, bytes, direction: "fromB" });
      if (downstream.readyState === 1) downstream.send(bytes, { binary });
    });
    upstream.on("error", () => downstream.close());
    upstream.on("close", () => downstream.close());
    downstream.on("close", () => upstream.close());
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  cleanup.push(async () => {
    for (const socket of wss.clients) socket.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Missing wire port");
  return {
    connection: `127.0.0.1:${address.port}`,
    frames,
    connections: () => connections,
    active: () => wss.clients.size,
    drop: () => {
      for (const socket of wss.clients) socket.terminate();
    },
  };
}

test("a resumed physical link re-admits every logical session under its current grant ceiling", async () => {
  const b = await daemon();
  const parent = createHostClient(`127.0.0.1:${b.port}`, { clientId: "physical-grants" });
  cleanup.push(() => parent.close());
  await parent.connect();
  const serverId = parent.getLastServerInfoMessage()!.serverId;
  const logical = new DaemonClient({
    url: "ws://logical/ws",
    clientId: "logical",
    transportFactory: createHostChannelTransport(parent, serverId, "logical", null, true),
  });
  cleanup.push(() => logical.close());
  const connecting = logical.connect();
  expect(() => logical.ensureConnected()).not.toThrow();
  const scoped = createPaseoApi(logical);
  cleanup.push(() => scoped.dispose());
  const initialCall = scoped.workspaces.list();
  await connecting;
  expect((await initialCall).entries).toEqual([]);
  const recoveryCalls: Promise<unknown>[] = [];
  const stopRecovery = logical.subscribeConnectionStatus((state) => {
    if (state.status === "connecting")
      recoveryCalls.push(scoped.workspaces.list().catch((error: unknown) => error));
  });
  cleanup.push(async () => stopRecovery());
  const bytes = Uint8Array.from({ length: 256 * 1024 + 123 }, (_, index) => index % 251);
  const upload = await logical.uploadFile({
    fileName: "routed.bin",
    mimeType: "application/octet-stream",
    bytes,
  });
  expect(upload.error).toBeNull();
  const downloaded = await logical.readFile(
    dirname(upload.file!.path),
    basename(upload.file!.path),
  );
  expect(Buffer.from(downloaded.bytes).equals(bytes)).toBe(true);

  const observed = await scoped.workspaces.list({ subscribe: {} });
  const snapshots: unknown[] = [];
  observed.subscription.subscribe({ snapshot: (value) => snapshots.push(value), update() {} });
  const narrowed = createHostClient(`127.0.0.1:${b.port}`, {
    clientId: "physical-grants",
    sessionPermissions: ["daemon.read", "workspace.read"],
    reconnect: { enabled: false },
  });
  cleanup.push(() => narrowed.close());
  await narrowed.connect();
  await expect.poll(() => snapshots.length, { timeout: 15000 }).toBe(2);
  expect(logical.getLastServerInfoMessage()?.permissions).toEqual([
    "daemon.read",
    "workspace.read",
  ]);
  await expect(
    scoped.workspaces.create({ source: { kind: "directory", path: b.workDir } }),
  ).rejects.toMatchObject({ code: "access_denied" });
  const restored = createHostClient(`127.0.0.1:${b.port}`, {
    clientId: "physical-grants",
    reconnect: { enabled: false },
  });
  cleanup.push(() => restored.close());
  await restored.connect();
  await expect.poll(() => snapshots.length, { timeout: 15000 }).toBe(3);
  expect(logical.getLastServerInfoMessage()?.permissions).toContain("workspace.write");
  expect(recoveryCalls.length).toBeGreaterThanOrEqual(2);
  for (const call of recoveryCalls) expect(await call).toMatchObject({ entries: [] });
  await scoped.workspaces.create({ source: { kind: "directory", path: b.workDir } });
});

import { DaemonLinkEndpoint, VirtualHostSocket } from "./index.js";
import { SessionDelivery } from "../session/owned-subscriptions/index.js";
import { sendBoundedPhysicalFrameAndWait } from "../websocket/physical-socket.js";

test("channel output accounts for escaped text, awaits physical drain, and preserves its sibling", async () => {
  const http = createServer();
  const wss = new WebSocketServer({ server: http });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Missing port");
  const accepted = once(wss, "connection");
  const tcpAccepted = once(http, "connection");
  const receiver = new WebSocket(`ws://127.0.0.1:${address.port}`);
  const received: { binary: boolean; bytes: Buffer }[] = [];
  receiver.on("message", (bytes, binary) =>
    received.push({ bytes: Buffer.from(bytes as Buffer), binary }),
  );
  const [physical] = (await accepted) as [WebSocket];
  const [tcp] = (await tcpAccepted) as [Socket];
  await once(receiver, "open");
  cleanup.push(async () => {
    receiver.terminate();
    physical.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });
  const delivery = new SessionDelivery(
    async (source, message) => {
      expect(delivery.permits(source, message)).toBe(true);
      await sendBoundedPhysicalFrameAndWait({
        socket: physical,
        frame: JSON.stringify({ type: "session", message }),
        onHighWater: () => {
          throw new Error("Shared link overflowed");
        },
      });
    },
    async (source, frame) => {
      expect(delivery.permitsBinary(source, frame)).toBe(true);
      await sendBoundedPhysicalFrameAndWait({
        socket: physical,
        frame,
        onHighWater: () => {
          throw new Error("Shared link overflowed");
        },
      });
    },
  );
  delivery.attach(physical, true);
  const channels: VirtualHostSocket[] = [];
  const endpoint = new DaemonLinkEndpoint({
    identity: "authenticated",
    permissions: () => ["daemon.read"],
    routed: () => false,
    bufferedAmount: () => physical.bufferedAmount,
    delivery,
    admit: async (socket) => {
      channels.push(socket);
    },
  });
  cleanup.push(async () => {
    endpoint.close();
    await delivery.close();
  });
  for (const channelId of ["slow", "sibling"]) {
    const request = { type: "hosts.link.open.request" as const, requestId: channelId, channelId };
    await delivery.request(physical, request, () => endpoint.dispatch(request));
  }
  await expect(channels[0]!.send('"'.repeat(34 * 1024 * 1024))).rejects.toThrow(
    "Host channel output limit reached",
  );
  expect(channels[0]!.readyState).toBe(3);
  expect(physical.readyState).toBe(1);
  await channels[1]!.send("sibling-before");
  await expect
    .poll(() => received.some((frame) => !frame.binary && frame.bytes.includes("sibling-before")), {
      timeout: 15000,
    })
    .toBe(true);
  receiver.pause();
  // Hold real physical writes independently of the OS receive-buffer size.
  // A paused receiver alone can still accept the entire frame on Windows.
  tcp.cork();
  let completed = false;
  const bytes = new Uint8Array(8 * 1024 * 1024).fill(173);
  const pending = channels[1]!.send(bytes).then(() => {
    completed = true;
    return undefined;
  });
  await expect.poll(() => physical.bufferedAmount, { timeout: 15000 }).toBeGreaterThan(0);
  expect(completed).toBe(false);
  expect(physical.bufferedAmount).toBeLessThan(64 * 1024 * 1024);
  receiver.resume();
  tcp.uncork();
  await pending;
  await channels[1]!.send("sibling-after");
  await expect
    .poll(() => received.some((frame) => !frame.binary && frame.bytes.includes("sibling-after")), {
      timeout: 15000,
    })
    .toBe(true);
  const binary = received.find((frame) => frame.binary)!;
  expect(Buffer.from(decodeHostRouteFrame(binary.bytes)!.payload).equals(bytes)).toBe(true);
  expect(wss.clients.size).toBe(1);
});

test.skipIf(process.platform !== "linux" || !existsSync("/usr/sbin/sshd"))(
  "real SSH shares one tunnel across scopes and owns fresh attempts after recovery",
  async () => {
    const root = await createTempDir("hosts-ssh-");
    const run = promisify(execFile);
    for (const name of ["host", "client"])
      await run("ssh-keygen", ["-t", "ed25519", "-N", "", "-f", join(root, name)]);
    const authorized = await readFile(join(root, "client.pub"));
    await writeFile(join(root, "authorized_keys"), authorized);
    // Hold the chosen port open (rejecting connections immediately) until right before sshd
    // spawns so neither the test daemons nor parallel test files can steal it in the meantime.
    const portServer = createServer((socket) => socket.destroy());
    let portServerClosed = false;
    const closePortServer = async () => {
      if (portServerClosed) return;
      portServerClosed = true;
      portServer.closeAllConnections();
      await new Promise<void>((resolve) => portServer.close(() => resolve()));
    };
    cleanup.push(closePortServer);
    portServer.listen(0, "127.0.0.1");
    await once(portServer, "listening");
    const address = portServer.address();
    if (!address || typeof address === "string") throw new Error("Missing SSH port");
    await writeFile(
      join(root, "sshd_config"),
      `Port ${address.port}\nListenAddress 127.0.0.1\nHostKey ${root}/host\nPidFile ${root}/pid\nAuthorizedKeysFile ${root}/authorized_keys\nStrictModes no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nUsePAM no\nAllowTcpForwarding yes\n`,
    );
    await writeFile(
      join(root, "ssh"),
      `#!/bin/sh\nprintf 'attempt\\n' >> '${root}/attempts'\nexec /usr/bin/ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile='${root}/known_hosts' -i '${root}/client' "$@"\n`,
    );
    await chmod(join(root, "ssh"), 0o700);
    const originalPath = process.env.PATH;
    process.env.PATH = `${root}:${originalPath}`;
    cleanup.push(async () => {
      process.env.PATH = originalPath;
    });
    const b = await createTestPaseoDaemon({ auth: { password: hashSync("ssh-password", 4) } });
    cleanup.push(() => b.close());
    const a = await daemon();
    const { paseo, client } = await api(a);
    const host = await paseo.hosts.add({
      connection: `ssh://${userInfo().username}@127.0.0.1:${address.port}?daemonPort=${b.port}&password=ssh-password`,
    });
    await expect
      .poll(async () => (await paseo.hosts.list()).hosts[0]?.status, { timeout: 15000 })
      .toBe("offline");
    await closePortServer();
    const sshd = spawn("/usr/sbin/sshd", [
      "-D",
      "-f",
      join(root, "sshd_config"),
      "-E",
      join(root, "sshd.log"),
    ]);
    cleanup.push(async () => {
      sshd.kill();
    });
    await online(paseo, 30_000);
    const attempts = async () =>
      (await readFile(join(root, "attempts"), "utf8")).trim().split("\n").length;
    const before = await attempts();
    const first = await paseo.hosts.client(b.daemon.getServerId());
    const sibling = await paseo.hosts.client(b.daemon.getServerId());
    expect((await sibling.workspaces.list()).entries).toEqual([]);
    expect(await attempts()).toBe(before);
    await first.dispose();
    expect((await sibling.workspaces.list()).entries).toEqual([]);
    expect(await attempts()).toBe(before);
    const workspace = await sibling.workspaces.create({
      source: { kind: "directory", path: b.workDir },
    });
    const terminal = await workspace.terminals.create({
      command: process.execPath,
      args: ["-e", "process.stdin.on('data', data => process.stdout.write(data))"],
    });
    const stream = await RoutePeer.open(client, b.daemon.getServerId());
    await stream.subscribeTerminal(terminal.id);
    stream.input("SSH_BINARY_BEFORE\n");
    await expect.poll(() => stream.output(), { timeout: 15000 }).toContain("SSH_BINARY_BEFORE");
    await stream.close();
    expect(await attempts()).toBe(before);

    await paseo.hosts.update(host.registrationId, { enabled: false });
    await paseo.hosts.update(host.registrationId, { enabled: true });
    await online(paseo);
    await expect
      .poll(
        async () => {
          try {
            return (await sibling.workspaces.list()).entries.length;
          } catch {
            return -1;
          }
        },
        { timeout: 15000 },
      )
      .toBe(1);
    expect(await attempts()).toBe(before + 1);
    const resumed = await RoutePeer.open(client, b.daemon.getServerId());
    await resumed.subscribeTerminal(terminal.id);
    resumed.input("SSH_BINARY_AFTER\n");
    await expect.poll(() => resumed.output(), { timeout: 15000 }).toContain("SSH_BINARY_AFTER");
    await resumed.close();
    await terminal.kill();
    expect(await attempts()).toBe(before + 1);
    await sibling.dispose();
    await paseo.hosts.update(host.registrationId, { enabled: false });
    await writeFile(join(root, "authorized_keys"), "");
    await paseo.hosts.update(host.registrationId, { enabled: true });
    await expect
      .poll(async () => (await paseo.hosts.list()).hosts[0], { timeout: 15000 })
      .toMatchObject({
        status: "offline",
        error: { code: "ssh_authentication_failed" },
        nextRetryAt: expect.any(String),
      });
    const attemptsDuringFailure = await attempts();
    await writeFile(join(root, "authorized_keys"), authorized);
    const recovered = (await online(paseo)).hosts[0];
    expect(recovered).toMatchObject({
      registrationId: host.registrationId,
      serverId: b.daemon.getServerId(),
      error: null,
      nextRetryAt: null,
    });
    expect(await attempts()).toBeGreaterThan(attemptsDuringFailure);
  },
  60000,
);

test("malformed routing headers terminate their physical source and leave the daemon usable", async () => {
  const b = await daemon();
  const socket = await openCliSocket(b, "malformed-route");
  const opened = once(socket, "message");
  socket.send(
    JSON.stringify({
      type: "session",
      message: { type: "hosts.link.open.request", requestId: "channel", channelId: "channel" },
    }),
  );
  const [response] = await opened;
  expect(JSON.parse(String(response)).message.type).toBe("hosts.link.open.response");
  const closed = once(socket, "close");
  socket.send(new Uint8Array([0x30, 0, 3, 97]));
  expect((await closed)[0]).toBe(1008);
  expect((await (await api(b)).paseo.workspaces.list()).entries).toEqual([]);
});

test("cancelling a logical scope during admission settles it and releases its owned channel", async () => {
  const source = {};
  const messages: SessionOutboundMessage[] = [];
  const delivery = new SessionDelivery((_source, message) => {
    messages.push(message);
  });
  delivery.attach(source, true);
  let pendingSocket: VirtualHostSocket | undefined;
  const endpoint = new DaemonLinkEndpoint({
    identity: "physical",
    permissions: () => ["daemon.read"],
    routed: () => false,
    bufferedAmount: () => 0,
    delivery,
    admit: (socket) =>
      new Promise<void>((resolve) => {
        pendingSocket = socket;
        socket.once("close", resolve);
      }),
  });
  const open = {
    type: "hosts.link.open.request" as const,
    requestId: "pending",
    channelId: "logical-scope",
  };
  const acquiring = delivery.request(source, open, () => endpoint.dispatch(open));
  expect(pendingSocket).toBeDefined();
  const cancel = { type: "hosts.route.close.request" as const, scopeId: "logical-scope" };
  expect(endpoint.handles(cancel)).toBe(true);
  await delivery.request(source, cancel, () => endpoint.dispatch(cancel));
  await acquiring;
  expect(pendingSocket!.readyState).toBe(3);
  expect(messages.some((message) => message.type === "hosts.link.open.response")).toBe(false);
  expect(messages.filter((message) => message.type === "hosts.route.closed")).toHaveLength(1);
  endpoint.close();
  await delivery.close();
});

test(
  "agent MCP discovers hosts, creates children on self and B, and notifies their parent",
  { timeout: 30000 },
  async () => {
    const parentPrompts: string[] = [];
    const a = await daemon({
      agentClients: createTestAgentClients({
        onStartTurn: (prompt, config) => {
          if (config.title === "Fleet parent") parentPrompts.push(JSON.stringify(prompt));
        },
      }),
    });
    const b = await daemon();
    const { paseo, client: aClient } = await api(a);
    await paseo.hosts.add({ connection: `127.0.0.1:${b.port}`, label: "Fleet B" });
    const directory = await online(paseo);
    const workspace = await paseo.workspaces.create({
      source: { kind: "directory", path: a.workDir },
    });
    const parent = await workspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "bypassPermissions" },
      title: "Fleet parent",
    });
    const mcp = new Client({ name: "fleet-delegation", version: "1" });
    cleanup.push(() => mcp.close());
    await mcp.connect(mcpTransport(a, parent.id));
    const result = await mcp.callTool({ name: "list_hosts", arguments: {} });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      self: { serverId: directory.self.serverId },
      hosts: [
        expect.objectContaining({ serverId: directory.hosts[0]!.serverId, label: "Fleet B" }),
      ],
    });
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await mcp.callTool({ name, arguments: args });
      expect(response.isError, JSON.stringify(response)).not.toBe(true);
      return z.record(z.string(), z.unknown()).parse(response.structuredContent);
    };
    const serverId = directory.hosts[0]!.serverId!;
    const destination = await call("create_workspace", {
      serverId,
      isolation: "local",
      path: b.workDir,
      title: "Destination workspace",
    });
    expect(await call("list_workspaces", { serverId })).toMatchObject({
      serverId,
      workspaces: [expect.objectContaining({ workspaceId: destination.workspaceId })],
    });
    expect(
      await call("inspect_workspace", { serverId, workspaceId: destination.workspaceId }),
    ).toMatchObject({
      serverId,
      workspaceId: destination.workspaceId,
      cwd: b.workDir,
    });
    expect(await call("inspect_workspace", {})).toMatchObject({
      serverId: directory.self.serverId,
      workspaceId: workspace.id,
      cwd: a.workDir,
    });
    const self = await call("create_agent", {
      title: "Self child",
      provider: "claude/claude-test",
      initialPrompt: "Finish local delegation",
    });
    const remote = await call("create_agent", {
      serverId,
      workspaceId: destination.workspaceId,
      title: "B child",
      provider: "claude/claude-test",
      initialPrompt: "Finish destination delegation",
    });
    expect(self.serverId).toBe(directory.self.serverId);
    expect(remote.serverId).toBe(serverId);
    const bApi = await api(b);
    expect(
      (await bApi.paseo.agents.ref(String(remote.agentId)).refresh())?.agent.labels,
    ).toMatchObject({
      "paseo.parent-agent-id": parent.id,
      "paseo.parent-server-id": directory.self.serverId,
    });
    await expect
      .poll(() => parentPrompts.join("\n"), { timeout: 10000 })
      .toContain(`Agent ${self.agentId}`);
    await expect
      .poll(() => parentPrompts.join("\n"), { timeout: 10000 })
      .toContain(`Agent ${remote.agentId}`);
    expect(parentPrompts.join("\n")).toContain(`Server: ${serverId}`);
    expect(parentPrompts.join("\n")).toContain(`Server: ${directory.self.serverId}`);

    await aClient.createAgent({
      agentId: String(remote.agentId),
      provider: "claude",
      model: "claude-test",
      cwd: a.workDir,
      workspaceId: workspace.id,
      title: "Unrelated equal ID on A",
    });
    expect(await call("get_agent_status", { serverId, agentId: remote.agentId })).toMatchObject({
      serverId,
      snapshot: { id: remote.agentId, title: "B child", cwd: b.workDir },
    });
    expect(await call("get_agent_status", { agentId: remote.agentId })).toMatchObject({
      serverId: directory.self.serverId,
      snapshot: { title: "Unrelated equal ID on A" },
    });
    const beforeFollowup = parentPrompts.filter((prompt) =>
      prompt.includes(`Agent ${remote.agentId}`),
    ).length;
    expect(beforeFollowup).toBe(1);
    expect(
      await call("send_agent_prompt", {
        serverId,
        agentId: remote.agentId,
        prompt: "REMOTE_FOLLOWUP_MARKER",
        sessionMode: "full-access",
      }),
    ).toMatchObject({
      success: true,
      serverId,
      subscribed: true,
      guidance: expect.stringContaining("notified"),
    });
    await bApi.client.waitForFinish(String(remote.agentId), 10000);
    expect(await call("get_agent_activity", { serverId, agentId: remote.agentId })).toMatchObject({
      serverId,
      agentId: remote.agentId,
      currentModeId: "full-access",
      content: expect.stringContaining("REMOTE_FOLLOWUP_MARKER"),
    });
    expect(await call("list_agents", { serverId })).toMatchObject({
      serverId,
      agents: expect.arrayContaining([
        expect.objectContaining({ agentId: remote.agentId, title: "B child", cwd: b.workDir }),
      ]),
    });
    expect(await call("list_agents", {})).toMatchObject({
      serverId: directory.self.serverId,
      agents: expect.arrayContaining([
        expect.objectContaining({
          agentId: remote.agentId,
          title: "Unrelated equal ID on A",
          cwd: a.workDir,
        }),
      ]),
    });
    await expect
      .poll(
        () => parentPrompts.filter((prompt) => prompt.includes(`Agent ${remote.agentId}`)).length,
        { timeout: 10000 },
      )
      .toBe(2);
    expect(
      parentPrompts.findLast((prompt) => prompt.includes(`Agent ${remote.agentId}`)),
    ).toContain(`Server: ${serverId}`);
    expect((await aClient.fetchAgent(String(remote.agentId)))?.agent.lastUserMessageAt).toBeNull();
    expect(JSON.stringify(await aClient.fetchAgentTimeline(String(remote.agentId)))).not.toContain(
      "REMOTE_FOLLOWUP_MARKER",
    );

    for (const selector of [{}, { serverId: directory.self.serverId }]) {
      expect(await call("get_agent_status", { ...selector, agentId: self.agentId })).toMatchObject({
        serverId: directory.self.serverId,
        snapshot: { title: "Self child" },
      });
      const previous = parentPrompts.filter((prompt) =>
        prompt.includes(`Agent ${self.agentId}`),
      ).length;
      expect(
        await call("send_agent_prompt", {
          ...selector,
          agentId: self.agentId,
          prompt: "SELF_FOLLOWUP_MARKER",
        }),
      ).toMatchObject({
        success: true,
        serverId: directory.self.serverId,
        disposition: "turn_started",
      });
      await aClient.waitForFinish(String(self.agentId), 10000);
      expect(
        await call("get_agent_activity", { ...selector, agentId: self.agentId }),
      ).toMatchObject({
        serverId: directory.self.serverId,
        content: expect.stringContaining("SELF_FOLLOWUP_MARKER"),
      });
      expect(await call("list_agents", selector)).toMatchObject({
        serverId: directory.self.serverId,
        agents: expect.arrayContaining([
          expect.objectContaining({ agentId: self.agentId, title: "Self child" }),
        ]),
      });
      await expect
        .poll(
          () => parentPrompts.filter((prompt) => prompt.includes(`Agent ${self.agentId}`)).length,
          { timeout: 10000 },
        )
        .toBe(previous + 1);
    }
  },
);

test(
  "a background caller's MCP and SDK children and workspaces on B are background unless it overrides",
  { timeout: 30000 },
  async () => {
    const a = await daemon();
    const b = await daemon();
    const { paseo } = await api(a);
    await paseo.hosts.add({ connection: `127.0.0.1:${b.port}`, label: "Fleet B" });
    const directory = await online(paseo);
    const workspace = await paseo.workspaces.create({
      source: { kind: "directory", path: a.workDir },
    });
    const parent = await workspace.agents.create({
      config: { provider: "claude/claude-test" },
      title: "Background parent",
      background: true,
    });
    const mcp = new Client({ name: "background-delegation", version: "1" });
    cleanup.push(() => mcp.close());
    await mcp.connect(mcpTransport(a, parent.id));
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await mcp.callTool({ name, arguments: args });
      expect(response.isError, JSON.stringify(response)).not.toBe(true);
      return z.record(z.string(), z.unknown()).parse(response.structuredContent);
    };
    const serverId = directory.hosts[0]!.serverId!;
    const hidden = await call("create_workspace", {
      serverId,
      isolation: "local",
      path: b.workDir,
      title: "Inherited workspace",
    });
    const helper = await call("create_agent", {
      serverId,
      workspaceId: hidden.workspaceId,
      title: "Inherited helper",
      provider: "claude/claude-test",
      initialPrompt: "Summarize",
    });
    const visible = await call("create_agent", {
      serverId,
      workspaceId: hidden.workspaceId,
      title: "Visible helper",
      provider: "claude/claude-test",
      initialPrompt: "Summarize",
      background: false,
    });

    const bApi = await api(b);
    const workspaces = await bApi.client.fetchWorkspaces({ includeBackground: true });
    expect(workspaces.entries.find((entry) => entry.id === hidden.workspaceId)).toMatchObject({
      background: true,
    });
    const snapshot = async (agentId: unknown) =>
      (await bApi.paseo.agents.ref(String(agentId)).refresh())?.agent;
    expect(await snapshot(helper.agentId)).toMatchObject({ background: true });
    expect((await snapshot(visible.agentId))?.background).toBeUndefined();

    const sdkChild = await bApi.paseo.workspaces.ref(String(hidden.workspaceId)).agents.create({
      config: { provider: "claude/claude-test" },
      title: "SDK helper",
      parent,
    });
    expect(sdkChild.current()).toMatchObject({ background: true });
  },
);

test(
  "remote agent reports, local CLI sends and automatic completion reach the same recipient",
  { timeout: 30000 },
  async () => {
    const parentPrompts: string[] = [];
    let childTurn = 0;
    const childStarted = Promise.withResolvers<void>();
    const finishChild = Promise.withResolvers<void>();
    cleanup.push(async () => {
      finishChild.resolve();
    });
    const a = await daemon({
      logger: completionLogger(),
      agentClients: createTestAgentClients({
        onStartTurn: (prompt, config) => {
          if (config.title === "Batch parent")
            parentPrompts.push(typeof prompt === "string" ? prompt : JSON.stringify(prompt));
        },
      }),
    });
    const b = await daemon({
      agentClients: createTestAgentClients({
        onStartTurn: () => {
          if (++childTurn === 1) childStarted.resolve();
        },
        beforeTurnComplete: () => (childTurn === 1 ? finishChild.promise : Promise.resolve()),
      }),
    });
    const origin = await api(a);
    const destination = await api(b);
    await origin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
    await destination.paseo.hosts.add({ connection: `127.0.0.1:${a.port}` });
    const aDirectory = await online(origin.paseo);
    const bDirectory = await online(destination.paseo);
    const aId = aDirectory.self.serverId;
    const bId = bDirectory.self.serverId;
    const aWorkspace = await origin.paseo.workspaces.create({
      source: { kind: "directory", path: a.workDir },
    });
    const bWorkspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.workDir },
    });
    const parent = await aWorkspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Batch parent",
    });
    const child = await bWorkspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Batch child",
      labels: { "paseo.parent-agent-id": parent.id, "paseo.parent-server-id": aId },
    });
    const caller = async (host: TestPaseoDaemon, agentId: string) => {
      const mcp = new Client({ name: "batching-agent", version: "1" });
      await mcp.connect(mcpTransport(host, agentId));
      cleanup.push(() => mcp.close());
      return mcp;
    };
    const parentMcp = await caller(a, parent.id);
    const childMcp = await caller(b, child.id);
    const subscribed = await parentMcp.callTool({
      name: "subscribe_agent",
      arguments: { serverId: bId, agentId: child.id },
    });
    expect(subscribed.isError).not.toBe(true);
    const task = await parentMcp.callTool({
      name: "send_agent_prompt",
      arguments: { serverId: bId, agentId: child.id, prompt: "Do the delegated task" },
    });
    expect(task.isError).not.toBe(true);
    expect(task.content).toEqual([
      expect.objectContaining({
        type: "text",
        text: expect.stringContaining('"disposition":"turn_started"'),
      }),
    ]);
    expect(task.structuredContent).toMatchObject({
      success: true,
      disposition: "turn_started",
      status: "running",
      serverId: bId,
    });
    // An idle recipient must not report old idle as completion of its queued task.
    expect((await destination.client.waitForFinish(child.id, 50)).status).toBe("timeout");
    await childStarted.promise;
    const report = await childMcp.callTool({
      name: "send_agent_prompt",
      arguments: {
        serverId: aId,
        agentId: parent.id,
        prompt: "REMOTE_REPORT <ready>",
      },
    });
    expect(report.isError).not.toBe(true);
    expect(report.structuredContent).toMatchObject({
      disposition: "turn_started",
      serverId: aId,
    });
    // A CLI process can take longer than the two-second quiet window to start.
    // Exercise each delivery across windows; delivery.test.ts owns batching with a clock.
    await expect.poll(() => parentPrompts, { timeout: 10000 }).toHaveLength(1);
    expect(parentPrompts[0]).toMatch(/^REMOTE_REPORT <ready>\n\n<paseo-message /);
    // A send to a running recipient is queued; this one is expected to start a turn.
    expect((await origin.client.waitForFinish(parent.id, 10000)).status).toBe("idle");

    const cli = await runCli(
      [
        "--host",
        `127.0.0.1:${a.port}`,
        "send",
        parent.id,
        "LOCAL_CLI_REPORT",
        "--no-wait",
        "--json",
      ],
      {
        env: { ...process.env, PASEO_AGENT_ID: parent.id },
        timeout: 20000,
      },
    );
    expect(JSON.parse(cli.stdout)).toMatchObject({
      status: "sent",
      disposition: "turn_started",
    });
    await expect.poll(() => parentPrompts, { timeout: 10000 }).toHaveLength(2);
    expect(parentPrompts[1]).toContain("LOCAL_CLI_REPORT");
    finishChild.resolve();
    // The child already reported to the parent during turn 1, so finishing that turn does not
    // queue a duplicate `finished` notice.
    await expect
      .poll(async () => (await destination.client.fetchAgent(child.id))?.agent?.status, {
        timeout: 10000,
      })
      .toBe("idle");
    const agentMessages = async () =>
      (await origin.client.fetchAgentTimeline(parent.id)).entries.flatMap((row) =>
        row.item.type === "tool_call" && row.item.callId.startsWith("paseo-agent-message:")
          ? [row.item]
          : [],
      );
    await expect
      .poll(agentMessages, { timeout: 10000, message: "Parent accepted both reports" })
      .toHaveLength(2);
    expect(parentPrompts).toHaveLength(2);

    // A follow-up turn that finishes without calling send_agent_prompt still sends automatic completion.
    const followUp = await parentMcp.callTool({
      name: "send_agent_prompt",
      arguments: { serverId: bId, agentId: child.id, prompt: "Finish without reporting" },
    });
    expect(followUp.isError).not.toBe(true);
    await expect.poll(() => parentPrompts, { timeout: 10000 }).toHaveLength(3);
    expect(parentPrompts[2]).toContain('event="finished"');
    expect(parentPrompts[2]).toContain(`source-agent-id="${child.id}"`);
    const delivered = await agentMessages();
    expect(
      delivered.map(({ name, agentMessage, detail }) => [
        name,
        agentMessage?.sender.id,
        agentMessage?.sender.serverId,
        detail.type === "plain_text" ? detail.label : undefined,
      ]),
    ).toEqual([
      ["agent_message", child.id, bId, undefined],
      ["agent_message", parent.id, undefined, undefined],
      ["agent_finished", undefined, undefined, "Batch child"],
    ]);
    expect(delivered[0]!.agentMessage!.text).toBe("REMOTE_REPORT <ready>");
    const timeline = await origin.client.fetchAgentTimeline(parent.id);
    expect(timeline.entries.filter((row) => row.item.type === "user_message")).toEqual([]);

    const human = await aWorkspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Human recipient",
    });
    expect(await origin.client.sendAgentMessage(human.id, "HUMAN_PROMPT")).toEqual({});
    expect(
      (await origin.client.fetchAgentTimeline(human.id)).entries.some(
        (row) => row.item.type === "user_message" && row.item.text === "HUMAN_PROMPT",
      ),
    ).toBe(true);
  },
);

test(
  "remote top-level sends set the mode through the existing RPC before sending",
  { timeout: 15000 },
  async () => {
    const a = await daemon();
    const b = await daemon();
    const wire = await hostWire(b);
    const origin = await api(a);
    const destination = await api(b);
    await origin.paseo.hosts.add({ connection: wire.connection });
    const serverId = (await online(origin.paseo)).hosts[0]!.serverId!;
    const workspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.workDir },
    });
    const agent = await workspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "default" },
      title: "Human mode recipient",
    });
    const mcp = new Client({ name: "human-mode-send", version: "1" });
    cleanup.push(() => mcp.close());
    await mcp.connect(mcpTransport(a));
    const response = await mcp.callTool({
      name: "send_agent_prompt",
      arguments: { serverId, agentId: agent.id, prompt: "Human task", sessionMode: "full-access" },
    });
    expect(response.isError).not.toBe(true);
    expect((await destination.client.fetchAgent(agent.id))?.agent.currentModeId).toBe(
      "full-access",
    );
    const requests = wire.frames
      .filter((frame) => frame.direction === "toB" && !frame.binary)
      .flatMap((frame) => {
        const outer = JSON.parse(frame.bytes.toString());
        if (outer.type !== "session" || outer.message.type !== "hosts.route.frame.request")
          return [];
        const inner = JSON.parse(outer.message.data);
        return inner.type === "session" ? [inner.message] : [];
      })
      .filter(
        (message) =>
          message.type === "set_agent_mode_request" ||
          message.type === "send_agent_message_request",
      );
    expect(requests.map((message) => message.type)).toEqual([
      "set_agent_mode_request",
      "send_agent_message_request",
    ]);
    expect(requests[1]).not.toHaveProperty("sessionMode");
    const queued = await mcp.callTool({
      name: "send_agent_prompt",
      arguments: {
        serverId,
        agentId: agent.id,
        prompt: "Queued human task",
        activeTurnBehavior: "queue",
      },
    });
    expect(queued.isError).not.toBe(true);
    expect(queued.structuredContent).toMatchObject({
      success: true,
      deliveryStatus: "queued",
      guidance: expect.stringContaining(
        "A separate steer or interrupt sends its own prompt and leaves this prompt queued.",
      ),
    });
  },
);

test(
  "durable remote finish intent survives origin restart and unavailable-host recovery",
  { timeout: 60000 },
  async () => {
    const root = await createTempDir("durable-remote-origin-");
    const parentPrompts: string[] = [];
    const finish = Promise.withResolvers<void>();
    cleanup.push(async () => {
      finish.resolve();
    });
    const b = await daemon({
      agentClients: createTestAgentClients({ beforeTurnComplete: () => finish.promise }),
    });
    const clients = () =>
      createTestAgentClients({
        onStartTurn: (prompt) => {
          if (String(prompt).includes('kind="agent-notification"'))
            parentPrompts.push(String(prompt));
        },
      });
    const a = await daemon({
      paseoHomeRoot: root,
      cleanup: false,
      agentClients: clients(),
      mcpEnabled: true,
    });
    const origin = await api(a);
    const destination = await api(b);
    const saved = await origin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
    const directory = await online(origin.paseo);
    const remoteId = directory.hosts[0]!.serverId!;
    const workspace = await origin.paseo.workspaces.create({
      source: { kind: "directory", path: a.workDir },
    });
    const remoteWorkspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.workDir },
    });
    const parent = await workspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Remote parent",
    });
    const mcp = new Client({ name: "durable-remote-parent", version: "1" });
    await mcp.connect(mcpTransport(a, parent.id));
    cleanup.push(() => mcp.close());
    const response = await mcp.callTool({
      name: "create_agent",
      arguments: {
        serverId: remoteId,
        workspaceId: remoteWorkspace.id,
        provider: "claude/claude-test",
        title: "Remote child",
        initialPrompt: "Keep working while origin restarts",
        settings: { modeId: "full-access" },
      },
    });
    expect(response.isError).not.toBe(true);
    const childId = (response.structuredContent as { agentId: string }).agentId;
    expect((await destination.client.fetchAgent(childId))?.agent.status).toBe("running");
    const records = (home: string) => readSavedSubscriptions(home);
    expect(await records(a.paseoHome)).toHaveLength(1);
    // An unavailable saved route must retain intent, including through a restart.
    await origin.paseo.hosts.update(saved.registrationId, { enabled: false });
    await origin.paseo.dispose();
    await origin.client.close();
    await mcp.close();
    await a.close();
    const restarted = await daemon({
      paseoHomeRoot: root,
      cleanup: false,
      agentClients: clients(),
      mcpEnabled: true,
    });
    const recovered = await api(restarted);
    expect(await records(restarted.paseoHome)).toHaveLength(1);
    expect(parentPrompts).toEqual([]);
    expect((await destination.client.fetchAgent(childId))?.agent.status).toBe("running");
    await recovered.paseo.hosts.update(saved.registrationId, { enabled: true });
    await online(recovered.paseo);
    expect(parentPrompts).toEqual([]);
    expect(await records(restarted.paseoHome)).toHaveLength(1);
    finish.resolve();
    await expect.poll(() => parentPrompts, { timeout: 15000 }).toHaveLength(1);
    expect(parentPrompts[0]).toContain(`Agent ${childId}`);
    expect(parentPrompts[0]).toContain(`Server: ${remoteId}`);
    expect(parentPrompts[0]).toContain('event="finished"');
    // Durable subscription survives completion with lastNotifiedTurnId recorded.
    await expect
      .poll(async () => (await records(restarted.paseoHome))[0]?.lastNotifiedTurnId, {
        timeout: 15000,
      })
      .toBeTruthy();
  },
);

test(
  "a remote child without a mode starts in its same-provider caller's mode",
  { timeout: 30000 },
  async () => {
    const a = await daemon({ mcpEnabled: true });
    const b = await daemon();
    const origin = await api(a);
    const destination = await api(b);
    await origin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
    const directory = await online(origin.paseo);
    const workspace = await origin.paseo.workspaces.create({
      source: { kind: "directory", path: a.workDir },
    });
    const remoteWorkspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.workDir },
    });
    const parent = await workspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "bypassPermissions" },
      title: "Mode parent",
    });
    const mcp = new Client({ name: "mode-parent", version: "1" });
    cleanup.push(() => mcp.close());
    await mcp.connect(mcpTransport(a, parent.id));
    const remoteMode = async (provider: string, settings?: { modeId: string }) => {
      const response = await mcp.callTool({
        name: "create_agent",
        arguments: {
          serverId: directory.hosts[0]!.serverId,
          workspaceId: remoteWorkspace.id,
          provider,
          title: "Mode child",
          initialPrompt: "Report your mode",
          settings,
        },
      });
      expect(response.isError, JSON.stringify(response)).not.toBe(true);
      const childId = (response.structuredContent as { agentId: string }).agentId;
      return (await destination.client.fetchAgent(childId))?.agent.currentModeId;
    };

    expect(await remoteMode("claude/claude-test")).toBe("bypassPermissions");
    expect(await remoteMode("claude/claude-test", { modeId: "default" })).toBe("default");
    // Another provider's modes are unknown here, so the destination applies its own default.
    expect(await remoteMode("codex/gpt-5.4")).toBeNull();
  },
);

async function connectedMcpParent(
  parentSettings: { systemPrompt?: string; modeId?: string },
  agentClients = createTestAgentClients(),
) {
  const a = await daemon({ mcpEnabled: true });
  const b = await daemon({ agentClients });
  const origin = await api(a);
  const destination = await api(b);
  await origin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
  const serverId = (await online(origin.paseo)).hosts[0]?.serverId;
  if (!serverId) throw new Error("Connected host has no server ID");
  const workspace = await origin.paseo.workspaces.create({
    source: { kind: "directory", path: a.workDir },
  });
  const remoteWorkspace = await destination.paseo.workspaces.create({
    source: { kind: "directory", path: b.workDir },
  });
  const parent = await workspace.agents.create({
    config: { provider: "claude/claude-test", ...parentSettings },
    title: "MCP parent",
  });
  const mcp = new Client({ name: "connected-parent", version: "1" });
  cleanup.push(() => mcp.close());
  await mcp.connect(mcpTransport(a, parent.id));

  return { a, b, destination, mcp, serverId, workspace, remoteWorkspace };
}

test(
  "MCP creation preserves explicit system prompts on connected hosts",
  { timeout: 30000 },
  async () => {
    const { a, b, mcp, serverId, workspace, remoteWorkspace } = await connectedMcpParent({
      systemPrompt: "Parent instructions",
    });
    for (const scenario of [
      { home: a.paseoHome, workspaceId: workspace.id, prompt: "  Child instructions  " },
      {
        home: b.paseoHome,
        workspaceId: remoteWorkspace.id,
        serverId,
        prompt: "  Child instructions  ",
      },
      { home: b.paseoHome, workspaceId: remoteWorkspace.id, serverId, prompt: "   " },
      { home: b.paseoHome, workspaceId: remoteWorkspace.id, serverId, prompt: undefined },
    ]) {
      const response = await mcp.callTool({
        name: "create_agent",
        arguments: {
          serverId: scenario.serverId,
          workspaceId: scenario.workspaceId,
          provider: "claude/claude-test",
          title: "Prompt child",
          initialPrompt: "Report your instructions",
          settings: scenario.prompt === undefined ? undefined : { systemPrompt: scenario.prompt },
        },
      });
      expect(response.isError, JSON.stringify(response)).not.toBe(true);
      const { agentId } = z.object({ agentId: z.string() }).parse(response.structuredContent);
      const record = await withHomeAgentStorage(scenario.home, (storage) => storage.get(agentId));
      expect(record).not.toBeNull();
      expect(record?.config?.systemPrompt, scenario.serverId ? "remote child" : "local child").toBe(
        scenario.prompt?.trim() || undefined,
      );
    }
  },
);

test(
  "a constrained caller leaves remote agent modes to its harness and the destination host",
  { timeout: 30000 },
  async () => {
    const clients = createTestAgentClients();
    const catalog = clients.codex!.fetchCatalog.bind(clients.codex);
    // An untiered mode only the destination knows about.
    clients.codex!.fetchCatalog = async (options) => {
      const listed = await catalog(options);
      return { ...listed, modes: [...listed.modes, { id: "careful", label: "Careful" }] };
    };
    const { destination, mcp, serverId, remoteWorkspace } = await connectedMcpParent(
      { modeId: "default" },
      clients,
    );
    const created = await mcp.callTool({
      name: "create_agent",
      arguments: {
        serverId,
        workspaceId: remoteWorkspace.id,
        provider: "codex/gpt-5.4",
        title: "Remote child",
        initialPrompt: "Reply with OK",
        settings: { modeId: "careful" },
      },
    });
    expect(created.isError, JSON.stringify(created)).not.toBe(true);
    expect(created.structuredContent).toMatchObject({ type: "codex", currentModeId: "careful" });

    const unrelated = await remoteWorkspace.agents.create({
      config: { provider: "codex/gpt-5.4", modeId: "auto" },
      title: "Remote codex",
    });
    const sent = await mcp.callTool({
      name: "send_agent_prompt",
      arguments: { serverId, agentId: unrelated.id, prompt: "Go", sessionMode: "careful" },
    });
    expect(sent.isError, JSON.stringify(sent)).not.toBe(true);
    await expect
      .poll(async () => (await destination.client.fetchAgent(unrelated.id))?.agent.currentModeId, {
        timeout: 15000,
      })
      .toBe("careful");
  },
);

test(
  "remote finish observation survives a permission checkpoint until resumed completion",
  { timeout: 30000 },
  async () => {
    const parentPrompts: string[] = [];
    const finish = Promise.withResolvers<void>();
    cleanup.push(async () => {
      finish.resolve();
    });
    const a = await daemon({
      mcpEnabled: true,
      logger: completionLogger(),
      agentClients: createTestAgentClients({
        onStartTurn: (prompt) => {
          if (String(prompt).includes('kind="agent-notification"'))
            parentPrompts.push(String(prompt));
        },
      }),
    });
    const b = await daemon({
      agentClients: createTestAgentClients({ beforeTurnComplete: () => finish.promise }),
    });
    const origin = await api(a);
    const destination = await api(b);
    await origin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
    const directory = await online(origin.paseo);
    const workspace = await origin.paseo.workspaces.create({
      source: { kind: "directory", path: a.workDir },
    });
    const remoteWorkspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.workDir },
    });
    const parent = await workspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Permission parent",
    });
    const mcp = new Client({ name: "permission-parent", version: "1" });
    cleanup.push(() => mcp.close());
    await mcp.connect(mcpTransport(a, parent.id));
    const response = await mcp.callTool({
      name: "create_agent",
      arguments: {
        serverId: directory.hosts[0]!.serverId,
        workspaceId: remoteWorkspace.id,
        provider: "claude/claude-test",
        title: "Permission child",
        initialPrompt: "Run rm -f permission.txt",
        settings: { modeId: "default" },
      },
    });
    expect(response.isError).not.toBe(true);
    const childId = (response.structuredContent as { agentId: string }).agentId;
    await expect.poll(() => parentPrompts, { timeout: 10000 }).toHaveLength(1);
    expect(parentPrompts[0]).toContain('event="permission-required"');
    expect(parentPrompts[0]).toContain("respond_to_permission");
    const child = (await destination.client.fetchAgent(childId))!.agent;
    expect(child.pendingPermissions).toHaveLength(1);
    expect(await readSavedSubscriptions(a.paseoHome)).toHaveLength(1);
    await destination.client.respondToPermission(childId, child.pendingPermissions[0]!.id, {
      behavior: "allow",
    });
    expect(parentPrompts).toHaveLength(1);
    expect((await destination.client.fetchAgent(childId))?.agent.status).toBe("running");
    finish.resolve();
    await expect.poll(() => parentPrompts, { timeout: 10000 }).toHaveLength(2);
    expect(parentPrompts[1]).toContain('event="finished"');
    await expect
      .poll(async () => (await readSavedSubscriptions(a.paseoHome))[0]?.lastNotifiedTurnId, {
        timeout: 10000,
      })
      .toBeTruthy();
  },
);

test(
  "disabled remote send rejects unsent finish intent before reconnecting to an idle child",
  { timeout: 30000 },
  async () => {
    const parentPrompts: string[] = [];
    const a = await daemon({
      mcpEnabled: true,
      agentClients: createTestAgentClients({
        onStartTurn: (prompt) => {
          if (String(prompt).includes('kind="agent-notification"'))
            parentPrompts.push(String(prompt));
        },
      }),
    });
    const b = await daemon({ agentClients: createTestAgentClients() });
    const origin = await api(a);
    const destination = await api(b);
    const saved = await origin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
    const directory = await online(origin.paseo);
    const serverId = directory.hosts[0]!.serverId!;
    const workspace = await origin.paseo.workspaces.create({
      source: { kind: "directory", path: a.workDir },
    });
    const remoteWorkspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.workDir },
    });
    const parent = await workspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Parent",
    });
    const child = await remoteWorkspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Idle child",
    });
    const mcp = new Client({ name: "offline-parent", version: "1" });
    cleanup.push(() => mcp.close());
    await mcp.connect(mcpTransport(a, parent.id));
    await origin.paseo.hosts.update(saved.registrationId, { enabled: false });
    const response = await mcp.callTool({
      name: "send_agent_prompt",
      arguments: { serverId, agentId: child.id, prompt: "Never sent" },
    });
    expect(response.isError).toBe(true);
    const records = () => readSavedSubscriptions(a.paseoHome);
    expect(await records()).toEqual([]);
    await origin.paseo.hosts.update(saved.registrationId, { enabled: true });
    await online(origin.paseo);
    expect((await destination.client.fetchAgent(child.id))?.agent.status).toBe("idle");
    expect(await records()).toEqual([]);
    expect(parentPrompts).toEqual([]);
  },
);

async function subscribedRemoteChild(
  initialPrompt: string,
  b: Awaited<ReturnType<typeof daemon>>,
  connection: string,
) {
  const parentPrompts: string[] = [];
  const a = await daemon({
    mcpEnabled: true,
    logger: completionLogger(),
    agentClients: createTestAgentClients({
      onStartTurn: (prompt) => {
        if (String(prompt).includes('kind="agent-notification"'))
          parentPrompts.push(String(prompt));
      },
    }),
  });
  const origin = await api(a);
  const destination = await api(b);
  const saved = await origin.paseo.hosts.add({ connection, label: "Remote B" });
  const directory = await online(origin.paseo);
  const serverId = directory.hosts[0]!.serverId!;
  const workspace = await origin.paseo.workspaces.create({
    source: { kind: "directory", path: a.workDir },
  });
  const remoteWorkspace = await destination.paseo.workspaces.create({
    source: { kind: "directory", path: b.workDir },
  });
  const parent = await workspace.agents.create({
    config: { provider: "claude/claude-test", modeId: "full-access" },
    title: "Parent",
  });
  const mcp = new Client({ name: "reconnect-parent", version: "1" });
  cleanup.push(() => mcp.close());
  await mcp.connect(mcpTransport(a, parent.id));

  const created = await mcp.callTool({
    name: "create_agent",
    arguments: {
      serverId,
      workspaceId: remoteWorkspace.id,
      provider: "claude/claude-test",
      title: "Remote Child",
      initialPrompt,
      settings: { modeId: "full-access" },
    },
  });
  expect(created.isError).not.toBe(true);
  const childId = (created.structuredContent as { agentId: string }).agentId;

  return { parent, parentPrompts, a, origin, destination, saved, serverId, mcp, childId };
}

test.each(["removed", "disabled"] as const)(
  "%s remote destination handles durable subscription appropriately (removed cleans up, disabled retries until back online)",
  { timeout: 30000 },
  async (availability) => {
    const finish = Promise.withResolvers<void>();
    cleanup.push(async () => finish.resolve());
    const b = await daemon({
      agentClients: createTestAgentClients({ beforeTurnComplete: () => finish.promise }),
    });
    const { parentPrompts, a, origin, destination, saved, serverId, childId } =
      await subscribedRemoteChild("Held work", b, `127.0.0.1:${b.port}`);
    if (availability === "removed") {
      await origin.paseo.hosts.remove(saved.registrationId);
      await expect.poll(() => parentPrompts, { timeout: 15000 }).toHaveLength(1);
      expect(parentPrompts[0]).toContain(`Status of agent ${childId}`);
      expect(parentPrompts[0]).toContain(`Server: ${serverId}`);
      expect(parentPrompts[0]).toContain(`Host ${serverId} was removed.`);
      expect(parentPrompts[0]).toContain("is unknown.");
      expect(parentPrompts[0]).not.toContain("finished.");
      await expect.poll(() => readSavedSubscriptions(a.paseoHome), { timeout: 10000 }).toEqual([]);
      await origin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
      await online(origin.paseo);
      finish.resolve();
      const completed = await destination.client.waitForFinish(childId, 5000);
      expect(completed.final?.status).toBe("idle");
      expect(parentPrompts).toHaveLength(1);
      expect(await readSavedSubscriptions(a.paseoHome)).toEqual([]);
    } else {
      // Transiently disabled host: durable subscription retries with backoff instead of dying!
      await origin.paseo.hosts.update(saved.registrationId, { enabled: false });
      await new Promise((r) => setTimeout(r, 1500));
      expect(parentPrompts).toEqual([]);
      expect(await readSavedSubscriptions(a.paseoHome)).toHaveLength(1);
      await origin.paseo.hosts.update(saved.registrationId, { enabled: true });
      await online(origin.paseo);
      finish.resolve();
      const completed = await destination.client.waitForFinish(childId, 5000);
      expect(completed.final?.status).toBe("idle");
      await expect.poll(() => parentPrompts, { timeout: 15000 }).toHaveLength(1);
      expect(parentPrompts[0]).toContain('event="finished"');
      expect(await readSavedSubscriptions(a.paseoHome)).toHaveLength(1);
    }
  },
);

test(
  "durable remote subscription recovers after physical link drop once initial turn has settled",
  { timeout: 30000 },
  async () => {
    const b = await daemon({ agentClients: createTestAgentClients() });
    const wire = await hostWire(b);
    const { parentPrompts, a, origin, destination, saved, serverId, mcp, childId } =
      await subscribedRemoteChild("Respond with exactly: TURN_ONE_MARKER", b, wire.connection);
    // Wait for Turn 1 to settle so the initial wait_for_finish RPC has resolved.
    await expect.poll(() => parentPrompts, { timeout: 15000 }).toHaveLength(1);
    expect(parentPrompts[0]).toContain('event="finished"');
    expect(parentPrompts[0]).toContain("TURN_ONE_MARKER");
    let turn1Token: string | null | undefined;
    let subscriptionId: string | undefined;
    await expect
      .poll(
        async () => {
          const [row] = await readSavedSubscriptions(a.paseoHome);
          subscriptionId = row?.id;
          turn1Token = row?.lastNotifiedTurnId;
          return turn1Token;
        },
        { timeout: 10000 },
      )
      .toBeTruthy();

    // 1. Drop the physical link while the durable subscription is idle, wait for reconnect,
    // and run Turn 2 without re-subscribing.
    const connectionsBeforeDrop = wire.connections();
    wire.drop();
    await expect
      .poll(() => wire.connections(), { timeout: 15000 })
      .toBeGreaterThan(connectionsBeforeDrop);
    await online(origin.paseo);

    const turn2 = await mcp.callTool({
      name: "send_agent_prompt",
      arguments: {
        serverId,
        agentId: childId,
        prompt: "Respond with exactly: TURN_TWO_AFTER_LINK_DROP",
      },
    });
    expect(turn2.isError).not.toBe(true);
    await expect.poll(() => parentPrompts, { timeout: 15000 }).toHaveLength(2);
    expect(parentPrompts[1]).toContain('event="finished"');
    expect(parentPrompts[1]).toContain("TURN_TWO_AFTER_LINK_DROP");
    await expect
      .poll(
        async () => {
          const token = (await readSavedSubscriptions(a.paseoHome)).find(
            (row) => row.id === subscriptionId,
          )?.lastNotifiedTurnId;
          return Boolean(token && token !== turn1Token);
        },
        { timeout: 10000 },
      )
      .toBe(true);

    // 2. Disable the host while Turn 3 starts and finishes completely offline, then re-enable;
    // the reconnected watch must catch up the missed Turn 3 completion via fromInitial.
    await origin.paseo.hosts.update(saved.registrationId, { enabled: false });
    await destination.client.sendMessage(childId, "Respond with exactly: TURN_THREE_DURING_OUTAGE");
    const completedOffline = await destination.client.waitForFinish(childId, 10000);
    expect(completedOffline.final?.status).toBe("idle");
    expect(parentPrompts).toHaveLength(2);

    await origin.paseo.hosts.update(saved.registrationId, { enabled: true });
    await online(origin.paseo);
    await expect.poll(() => parentPrompts, { timeout: 15000 }).toHaveLength(3);
    expect(parentPrompts[2]).toContain('event="finished"');
    expect(parentPrompts[2]).toContain("TURN_THREE_DURING_OUTAGE");

    // 3. Subsequent live turn on the recovered observation session delivers normally.
    const turn4 = await mcp.callTool({
      name: "send_agent_prompt",
      arguments: {
        serverId,
        agentId: childId,
        prompt: "Respond with exactly: TURN_FOUR_LIVE_AFTER_RECONNECT",
      },
    });
    expect(turn4.isError).not.toBe(true);
    await expect.poll(() => parentPrompts, { timeout: 15000 }).toHaveLength(4);
    expect(parentPrompts[3]).toContain('event="finished"');
    expect(parentPrompts[3]).toContain("TURN_FOUR_LIVE_AFTER_RECONNECT");
    expect(await readSavedSubscriptions(a.paseoHome)).toHaveLength(1);
  },
);

test(
  "a 50 MiB timeline crosses a routed host without dropping content or the route",
  { timeout: 30000 },
  async () => {
    const b = await daemon();
    const a = await daemon();
    const destination = await api(b);
    const origin = await api(a);
    const workspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.workDir },
    });
    const agent = await workspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Large history",
    });
    // Keep each row below the established item budget; exercise transport size across rows.
    const text = "x".repeat(240 * 1024);
    const rowCount = 220;
    for (let index = 0; index < rowCount; index++) {
      await b.daemon.agentManager.appendTimelineItem(agent.id, { type: "user_message", text });
    }
    await origin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
    const serverId = (await online(origin.paseo)).hosts[0]!.serverId!;
    const remote = await origin.paseo.hosts.client(serverId);
    const response = await remote.agents.ref(agent.id).timeline.refetch({ limit: 0 });
    const messages = response.entries.flatMap((row) =>
      row.item.type === "user_message" ? [row.item.text] : [],
    );
    expect(messages).toHaveLength(rowCount);
    expect(messages.every((message) => message === text)).toBe(true);
    expect(
      messages.reduce((bytes, message) => bytes + Buffer.byteLength(message), 0),
    ).toBeGreaterThan(50 * 1024 * 1024);
    expect((await remote.workspaces.list()).entries).toHaveLength(1);
    await remote.dispose();
  },
);

test("a host channel waits for its downstream consumer without blocking sibling requests", async () => {
  const b = await daemon();
  const destination = await api(b);
  const workspace = await destination.paseo.workspaces.create({
    source: { kind: "directory", path: b.workDir },
  });
  const agent = await workspace.agents.create({
    config: { provider: "claude/claude-test", modeId: "full-access" },
    title: "Flow-controlled history",
  });
  const text = "x".repeat(240 * 1024);
  for (let index = 0; index < 50; index++)
    await b.daemon.agentManager.appendTimelineItem(agent.id, { type: "user_message", text });

  const channel = createHostChannelTransport(
    destination.client,
    b.daemon.getServerId()!,
    "held-consumer",
    null,
    true,
  )({ url: "ws://host-link/ws" });
  const received = Promise.withResolvers<void>();
  const forward = Promise.withResolvers<void>();
  let binaryFrames = 0;
  channel.onMessage((_data, binary) => {
    if (!binary) return;
    binaryFrames++;
    received.resolve();
    return forward.promise;
  });
  const consumer = new DaemonClient({
    url: "ws://host-link/ws",
    clientId: "held-consumer",
    reconnect: { enabled: false },
    transportFactory: () => channel,
  });
  const remote = createPaseoApi(consumer);
  cleanup.push(async () => {
    forward.resolve();
    await remote.dispose();
    await consumer.close();
  });
  await consumer.connect();
  const history = remote.agents.ref(agent.id).timeline.refetch({ limit: 0 });
  void history.catch(() => {}); // Cleanup can close the request after an earlier assertion fails.
  await received.promise;
  // A round trip on the same physical link must progress while this channel is held.
  await destination.client.ping();
  expect(binaryFrames).toBe(1);
  forward.resolve();
  const response = await history;
  const messages = response.entries.flatMap((row) =>
    row.item.type === "user_message" ? [row.item.text] : [],
  );
  expect(messages).toHaveLength(50);
  expect(messages.every((message) => message === text)).toBe(true);
  await consumer.ping();
});

test("small host-channel responses fill the window before earlier forwarding completes", async () => {
  const b = await daemon();
  const destination = await api(b);
  const channel = createHostChannelTransport(
    destination.client,
    b.daemon.getServerId()!,
    "concurrent-consumer",
    null,
    true,
  )({ url: "ws://host-link/ws" });
  const first = Promise.withResolvers<void>();
  const forward = Promise.withResolvers<void>();
  let responses = 0;
  channel.onMessage((data, binary) => {
    if (binary || JSON.parse(String(data)).message?.type !== "pong") return;
    responses++;
    first.resolve();
    return forward.promise;
  });
  const consumer = new DaemonClient({
    url: "ws://host-link/ws",
    clientId: "concurrent-consumer",
    reconnect: { enabled: false },
    transportFactory: () => channel,
  });
  cleanup.push(async () => {
    forward.resolve();
    await consumer.close();
  });
  await consumer.connect();
  const requests = Promise.all(Array.from({ length: 10 }, () => consumer.ping()));
  void requests.catch(() => {});
  await first.promise;
  await destination.client.ping();
  await destination.client.ping();
  expect(responses).toBe(10);
  forward.resolve();
  await requests;
});

test("legacy host links receive no acknowledgment messages", async () => {
  const b = await daemon();
  const wire = await hostWire(b, { legacyFlowControl: true });
  const origin = createHostClient(wire.connection, {
    clientId: "legacy-flow-origin",
    reconnect: { enabled: false },
  });
  cleanup.push(() => origin.close());
  await origin.connect();
  const consumer = new DaemonClient({
    url: "ws://host-link/ws",
    clientId: "legacy-flow-consumer",
    reconnect: { enabled: false },
    transportFactory: createHostChannelTransport(
      origin,
      b.daemon.getServerId()!,
      "legacy",
      null,
      true,
    ),
  });
  cleanup.push(() => consumer.close());
  await consumer.connect();
  await consumer.ping();
  await origin.ping();
  const operations = wire.frames
    .filter((frame) => !frame.binary && frame.direction === "toB")
    .map((frame) => JSON.parse(frame.bytes.toString()).message?.type);
  expect(operations).toContain("hosts.link.open.request");
  expect(operations).not.toContain("hosts.link.ack.request");
});

test("mixed asynchronous and synchronous receiver failures close only their host channel", async () => {
  const b = await daemon();
  const destination = await api(b);
  const channel = createHostChannelTransport(
    destination.client,
    b.daemon.getServerId()!,
    "failing-consumer",
    null,
    true,
  )({ url: "ws://host-link/ws" });
  const failed = Promise.withResolvers<unknown>();
  channel.onError(failed.resolve);
  channel.onMessage(async () => {
    throw new Error("asynchronous receiver failure");
  });
  channel.onMessage(() => {
    throw new Error("synchronous receiver failure");
  });
  const consumer = new DaemonClient({
    url: "ws://host-link/ws",
    clientId: "failing-consumer",
    reconnect: { enabled: false },
    transportFactory: () => channel,
  });
  cleanup.push(() => consumer.close());
  const connecting = consumer.connect().catch((error: unknown) => error);
  expect(await failed.promise).toBeInstanceOf(Error);
  await connecting;
  expect(consumer.isConnected).toBe(false);
  await destination.client.ping();
});

test("a pre-write host budget rejection leaves sibling routes connected", async () => {
  const { HostTransportBudget } = await import("@getpaseo/client/node");
  const b = await daemon();
  const origin = createHostClient(
    `127.0.0.1:${b.port}`,
    { clientId: "budget-origin", reconnect: { enabled: false } },
    new HostTransportBudget(1024 * 1024),
  );
  cleanup.push(() => origin.close());
  await origin.connect();
  const serverId = origin.getLastServerInfoMessage()!.serverId;
  const routeIds = [
    await origin.openHostLink("budget-first"),
    await origin.openHostLink("budget-sibling"),
  ];
  const peers = routeIds.map(
    (id, index) =>
      new DaemonClient({
        url: "ws://host-link/ws",
        clientId: `budget-child-${index}`,
        reconnect: { enabled: false },
        transportFactory: createHostChannelTransport(origin, serverId, `budget-${index}`, id),
      }),
  );
  for (const peer of peers) {
    cleanup.push(() => peer.close());
    await peer.connect();
  }
  await expect(async () =>
    origin.sendHostFrame(routeIds[0]!, new Uint8Array(randomBytes(2 * 1024 * 1024))),
  ).rejects.toMatchObject({ code: "resource_limit" });
  await peers[1]!.ping({ timeoutMs: 2000 });
  expect([origin.isConnected, ...peers.map((peer) => peer.isConnected)]).toEqual([
    true,
    true,
    true,
  ]);
}, 30000);

test.each([false, true])(
  "remote prompt to a closed agent (archived=%s) reports its new turn instead of stale closure",
  { timeout: 30000 },
  async (archived) => {
    const parentPrompts: string[] = [];
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const a = await daemon({
      agentClients: createTestAgentClients({
        onStartTurn: (prompt) => parentPrompts.push(String(prompt)),
      }),
    });
    const b = await daemon({
      agentClients: createTestAgentClients({
        onStartTurn: () => started.resolve(),
        beforeTurnComplete: () => finish.promise,
      }),
    });
    cleanup.push(async () => finish.resolve());
    const origin = await api(a);
    const destination = await api(b);
    await origin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
    const remoteId = (await online(origin.paseo)).hosts[0]!.serverId!;
    const workspace = await origin.paseo.workspaces.create({
      source: { kind: "directory", path: a.workDir },
    });
    const remoteWorkspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.workDir },
    });
    const parent = await workspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Closed target caller",
    });
    const child = await remoteWorkspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Closed target",
    });
    if (archived) await child.archive();
    else await b.daemon.agentManager.closeAgent(child.id);
    expect((await destination.client.fetchAgent(child.id))?.agent.status).toBe("closed");
    const mcp = new Client({ name: "closed-target-caller", version: "1" });
    await mcp.connect(mcpTransport(a, parent.id));
    cleanup.push(() => mcp.close());
    const result = await mcp.callTool({
      name: "send_agent_prompt",
      arguments: { serverId: remoteId, agentId: child.id, prompt: "Finish the new task" },
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      disposition: "turn_started",
      status: "running",
      subscribed: false,
    });
    await started.promise;
    const subRes = await mcp.callTool({
      name: "subscribe_agent",
      arguments: { serverId: remoteId, agentId: child.id },
    });
    expect(subRes.isError).not.toBe(true);
    expect(parentPrompts).toEqual([]);
    finish.resolve();
    await expect.poll(() => parentPrompts, { timeout: 10000 }).toHaveLength(1);
    expect(parentPrompts[0]).toContain('event="finished"');
    expect(parentPrompts[0]).not.toContain('event="closed"');
    expect((await destination.client.fetchAgent(child.id))?.agent).toMatchObject({
      status: "idle",
      archivedAt: null,
    });
    expect(await readSavedSubscriptions(a.paseoHome)).toHaveLength(1);
  },
);

/** A routed tunnel channel through an origin daemon, observed the way the desktop proxy uses it. */
async function openRoutedTunnel(
  origin: DaemonClient,
  serverId: string,
  ticket: string,
  options: { link?: boolean } = {},
) {
  const transport = createHostChannelTransport(
    origin,
    serverId,
    crypto.randomUUID(),
    null,
    options.link ?? false,
  )({ url: "ws://host-route/ws" });
  const texts: unknown[] = [];
  const frames: DecodedNetworkTunnelFrame[] = [];
  const closed = Promise.withResolvers<void>();
  transport.onClose(() => closed.resolve());
  transport.onMessage((data, binary) => {
    if (binary) frames.push(decodeNetworkTunnelFrame(data as Uint8Array));
    else texts.push(JSON.parse(String(data)));
  });
  cleanup.push(async () => transport.close());
  await new Promise<void>((resolve, reject) => {
    transport.onOpen(resolve);
    transport.onError(reject);
  });
  transport.send(JSON.stringify({ type: "tunnel_hello", ticket }));
  await expect.poll(() => texts.length, { timeout: 10000 }).toBeGreaterThan(0);
  return {
    handshake: texts[0],
    texts,
    frames,
    closed: closed.promise,
    send: (frame: NetworkTunnelFrame) => transport.send(encodeNetworkTunnelFrame(frame)),
    async collect(streamId: number): Promise<string> {
      await expect
        .poll(
          () =>
            frames.some(
              (frame) =>
                (frame.type === "half_close" || frame.type === "close") &&
                frame.streamId === streamId,
            ),
          { timeout: 10000 },
        )
        .toBe(true);
      return Buffer.concat(
        frames.flatMap((frame) =>
          frame.type === "data" && frame.streamId === streamId ? [Buffer.from(frame.data)] : [],
        ),
      ).toString("utf8");
    },
  };
}

async function routedTicket(origin: DaemonClient, serverId: string): Promise<string> {
  const routed = new DaemonClient({
    url: "ws://host-route/ws",
    clientId: crypto.randomUUID(),
    reconnect: { enabled: false },
    transportFactory: createHostChannelTransport(origin, serverId, crypto.randomUUID(), null),
  });
  cleanup.push(() => routed.close());
  await routed.connect();
  expect(routed.getLastServerInfoMessage()?.features?.routedNetworkTunnel).toBe(true);
  return (await routed.createNetworkTunnelTicket()).ticket;
}

async function localTcpTarget(respond: (socket: Socket) => void) {
  const closedSockets: number[] = [];
  let accepted = 0;
  const server = createTcpServer((socket) => {
    accepted++;
    socket.on("close", () => closedSockets.push(accepted));
    respond(socket);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  return {
    port: (server.address() as AddressInfo).port,
    accepted: () => accepted,
    closed: () => closedSockets.length,
  };
}

test("a routed tunnel_hello through A reaches B's network tunnel and returns a full HTTP response", async () => {
  const body = "hello from B through A";
  const http = await localTcpTarget((socket) => {
    socket.once("data", () =>
      socket.end(
        `HTTP/1.1 200 OK\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`,
      ),
    );
  });
  const b = await daemon();
  const a = await daemon();
  const origin = await api(a);
  expect(origin.client.getLastServerInfoMessage()?.features?.routedNetworkTunnel).toBe(true);
  await origin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
  const serverId = (await online(origin.paseo)).hosts[0]!.serverId!;

  const ticket = await routedTicket(origin.client, serverId);
  const tunnel = await openRoutedTunnel(origin.client, serverId, ticket);
  expect(tunnel.handshake).toMatchObject({ type: "tunnel_ready" });

  tunnel.send({ type: "open", streamId: 1, host: "127.0.0.1", port: http.port });
  await expect
    .poll(() => tunnel.frames.some((frame) => frame.type === "opened" && frame.streamId === 1), {
      timeout: 15000,
    })
    .toBe(true);
  tunnel.send({
    type: "data",
    streamId: 1,
    data: new TextEncoder().encode("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n"),
  });
  const response = await tunnel.collect(1);
  expect(response).toContain("HTTP/1.1 200 OK");
  expect(response.endsWith(body)).toBe(true);
  expect(tunnel.texts).toHaveLength(1);
});

test("a routed tunnel_hello is unauthorized when the physical link lacks workspace.write, even with a valid ticket", async () => {
  const b = await daemon();
  const owner = createHostClient(`127.0.0.1:${b.port}`, {
    clientId: crypto.randomUUID(),
    reconnect: { enabled: false },
  });
  cleanup.push(() => owner.close());
  await owner.connect();
  const serverId = owner.getLastServerInfoMessage()!.serverId;
  const { ticket } = await owner.createNetworkTunnelTicket();
  const link = createHostClient(`127.0.0.1:${b.port}`, {
    clientId: crypto.randomUUID(),
    sessionPermissions: ["daemon.read", "workspace.read"],
    reconnect: { enabled: false },
  });
  cleanup.push(() => link.close());
  await link.connect();

  const tunnel = await openRoutedTunnel(link, serverId, ticket, { link: true });
  expect(tunnel.handshake).toMatchObject({ type: "tunnel_error", code: "unauthorized" });
  await tunnel.closed;
  expect(link.isConnected).toBe(true);
});

test("an invalid routed tunnel ticket closes only its channel and leaves sibling routes and the link connected", async () => {
  const b = await daemon();
  const wire = await hostWire(b);
  const a = await daemon();
  const origin = await api(a);
  await origin.paseo.hosts.add({ connection: wire.connection });
  const serverId = (await online(origin.paseo)).hosts[0]!.serverId!;
  const sibling = await origin.paseo.hosts.client(serverId);
  expect((await sibling.workspaces.list()).entries).toEqual([]);

  const tunnel = await openRoutedTunnel(origin.client, serverId, "not-a-valid-ticket");
  expect(tunnel.handshake).toMatchObject({ type: "tunnel_error", code: "invalid_ticket" });
  await tunnel.closed;

  expect((await sibling.workspaces.list()).entries).toEqual([]);
  expect(wire.connections()).toBe(1);
  expect(wire.active()).toBe(1);
  expect((await origin.paseo.hosts.list()).hosts[0]?.status).toBe("online");
  await sibling.dispose();
});

test("dropping the physical A to B link tears down B's active routed tunnel session", async () => {
  const target = await localTcpTarget(() => {});
  const b = await daemon();
  const wire = await hostWire(b);
  const a = await daemon();
  const origin = await api(a);
  await origin.paseo.hosts.add({ connection: wire.connection });
  const serverId = (await online(origin.paseo)).hosts[0]!.serverId!;

  const ticket = await routedTicket(origin.client, serverId);
  const tunnel = await openRoutedTunnel(origin.client, serverId, ticket);
  expect(tunnel.handshake).toMatchObject({ type: "tunnel_ready" });
  tunnel.send({ type: "open", streamId: 1, host: "127.0.0.1", port: target.port });
  await expect
    .poll(() => tunnel.frames.some((frame) => frame.type === "opened" && frame.streamId === 1), {
      timeout: 15000,
    })
    .toBe(true);
  expect(target.accepted()).toBe(1);
  expect(target.closed()).toBe(0);

  wire.drop();
  await expect.poll(() => target.closed(), { timeout: 10000 }).toBe(1);
  await tunnel.closed;
});

test(
  "remote agent tools accept unique 7-char shortId prefixes and deliver finish notifications (#8556)",
  { timeout: 30000 },
  async () => {
    const parentPrompts: string[] = [];
    const a = await daemon({
      agentClients: createTestAgentClients({
        onStartTurn: (prompt, config) => {
          if (config.title === "ShortId remote parent") parentPrompts.push(JSON.stringify(prompt));
        },
      }),
    });
    const b = await daemon();
    const { paseo } = await api(a);
    await paseo.hosts.add({ connection: `127.0.0.1:${b.port}`, label: "ShortId B" });
    const serverId = (await online(paseo)).hosts[0]!.serverId!;
    const workspace = await paseo.workspaces.create({
      source: { kind: "directory", path: a.workDir },
    });
    const parent = await workspace.agents.create({
      config: { provider: "claude/claude-test" },
      title: "ShortId remote parent",
    });
    const destination = await api(b);
    const remoteWorkspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.workDir },
    });
    const child = await remoteWorkspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "ShortId remote child",
    });
    const shortId = child.id.slice(0, 7);

    const mcp = new Client({ name: "remote-shortid-caller", version: "1" });
    cleanup.push(() => mcp.close());
    await mcp.connect(mcpTransport(a, parent.id));

    const status = await mcp.callTool({
      name: "get_agent_status",
      arguments: { serverId, agentId: shortId },
    });
    expect(status.isError, JSON.stringify(status)).not.toBe(true);
    expect(status.structuredContent).toMatchObject({
      serverId,
      snapshot: { id: child.id, title: "ShortId remote child" },
    });

    const subscribed = await mcp.callTool({
      name: "subscribe_agent",
      arguments: { serverId, agentId: shortId },
    });
    expect(subscribed.isError, JSON.stringify(subscribed)).not.toBe(true);
    expect(subscribed.structuredContent).toMatchObject({
      subscription: { agentId: child.id, serverId },
    });

    const prompted = await mcp.callTool({
      name: "send_agent_prompt",
      arguments: { serverId, agentId: shortId, prompt: "REMOTE_SHORTID_MARKER" },
    });
    expect(prompted.isError, JSON.stringify(prompted)).not.toBe(true);
    await destination.client.waitForFinish(child.id, 10000);

    const activity = await mcp.callTool({
      name: "get_agent_activity",
      arguments: { serverId, agentId: shortId },
    });
    expect(activity.isError, JSON.stringify(activity)).not.toBe(true);
    expect(activity.structuredContent).toMatchObject({
      serverId,
      agentId: child.id,
      content: expect.stringContaining("REMOTE_SHORTID_MARKER"),
    });

    await expect
      .poll(() => parentPrompts.join("\n"), { timeout: 10000 })
      .toContain(`Agent ${child.id}`);
    expect(parentPrompts.join("\n")).toContain(`Server: ${serverId}`);
  },
);

test(
  "remote child resumes without a turn and clears the parent wait",
  { timeout: 30000 },
  async () => {
    const resume = Promise.withResolvers<void>();
    const b = await daemon({
      agentClients: createTestAgentClients({
        availableModes: async ({ resumePurpose }) => {
          if (resumePurpose === "interactive") await resume.promise;
          return [];
        },
      }),
    });
    const { parent, parentPrompts, origin, mcp, childId, serverId } = await subscribedRemoteChild(
      "Respond with exactly: DONE",
      b,
      `127.0.0.1:${b.port}`,
    );
    await expect.poll(() => parentPrompts, { timeout: 15000 }).toHaveLength(1);
    expect(parentPrompts[0]).toContain('event="finished"');
    const { agentManager, agentStorage } = b.daemon;
    const runtime = agentManager.getRuntimeCleanupCandidates().find((c) => c.agentId === childId);
    expect(await runtime?.closeIfEligible(() => true)).toBe(true);
    const loading = ensureAgentLoaded(childId, {
      agentManager,
      agentStorage,
      logger: completionLogger(),
      purpose: "interactive",
    });
    try {
      await expect
        .poll(async () => (await origin.client.fetchAgent(parent.id))?.agent.waitingOn, {
          timeout: 10000,
        })
        .toBe(1);
    } finally {
      resume.resolve();
      await loading;
    }
    const status = await mcp.callTool({
      name: "get_agent_status",
      arguments: { agentId: childId, serverId },
    });
    expect(status.structuredContent).toMatchObject({ status: "idle" });
    await expect
      .poll(
        async () =>
          (await mcp.callTool({ name: "list_agent_subscriptions", arguments: {} }))
            .structuredContent,
        { timeout: 10000 },
      )
      .toMatchObject({ subscriptions: [{ targetStatus: "idle" }] });
    expect((await origin.client.fetchAgent(parent.id))?.agent.waitingOn).toBe(0);
    expect(parentPrompts).toHaveLength(1);
  },
);
