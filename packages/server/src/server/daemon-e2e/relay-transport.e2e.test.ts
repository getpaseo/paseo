import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createTestAgentClients, FakeAgentSession } from "../test-utils/fake-agent-client.js";
import { createPaseoApi, type PaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { hashSync } from "bcryptjs";
import { once } from "node:events";
import {
  decodeTerminalStreamFrame,
  encodeTerminalStreamFrame,
  TerminalStreamOpcode,
} from "@getpaseo/protocol/binary-frames/index";
import {
  getDaemonAuthFailureReason,
  DaemonClient as HostClient,
} from "@getpaseo/client/internal/daemon-client";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { describe, expect, test, vi } from "vitest";
import { withTimeout } from "../../utils/promise-timeout.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { WebSocket } from "ws";
import pino from "pino";
import { Writable } from "node:stream";
import net from "node:net";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { Buffer } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";

import { ensureAgentLoaded } from "../agent/agent-loading.js";
import { AgentManager } from "../agent/agent-manager.js";
import type { AgentStorage } from "../agent/agent-storage.js";
import {
  parseAgentMessage,
  parseAgentMessages,
  projectAgentMessages,
} from "../agent/agent-messages/index.js";
import { HostInstructionInbox } from "../host-instructions/inbox.js";

import * as privateFiles from "../private-files.js";
import { createConnectionOfferV2, encodeOfferToFragmentUrl } from "../connection-offer.js";
import { generateLocalPairingOffer } from "../pairing-offer.js";
import { ownerRequest } from "../test-utils/owner-request.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { FILE_EXPLORER_STREAM_CHUNK_BYTES } from "../file-explorer/service.js";
import {
  createClientChannel,
  openClientSecureChannel,
  type SecureChannel,
  type Transport,
} from "@getpaseo/relay/e2ee";
import {
  deriveSharedKey,
  decrypt,
  encrypt,
  exportPublicKey,
  generateKeyPair,
  importPublicKey,
} from "@getpaseo/relay";
import { buildRelayWebSocketUrl } from "@getpaseo/protocol/daemon-endpoints";
import { ConnectionOfferSchema } from "@getpaseo/protocol/connection-offer";
import { WSOutboundMessageSchema } from "@getpaseo/protocol/messages";

const nodeMajor = Number((process.versions.node ?? "0").split(".")[0] ?? "0");
const shouldRunRelayE2e = process.env.FORCE_RELAY_E2E === "1" || nodeMajor < 25;

async function verifyIdleCollectionSummary({
  agentManager,
  agentStorage,
  agentId,
  read,
  checkpoint,
}: {
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  agentId: string;
  read: (input: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>;
  checkpoint: unknown;
}) {
  const idle = await read({ since: checkpoint });
  expect(idle?.rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ agentId: agentId, status: "idle", outcome: "completed" }),
    ]),
  );
  expect(typeof idle?.checkpoint).toBe("number");
  const activity = (await agentStorage.get(agentId))?.updatedAt;
  const candidate = agentManager
    .getRuntimeCleanupCandidates()
    .find((entry) => entry.agentId === agentId);
  expect(await candidate?.closeIfEligible(() => true)).toBe(true);
  expect((await agentStorage.get(agentId))?.updatedAt).toBe(activity);
  await expect
    .poll(() => read({ since: idle?.checkpoint }))
    .toMatchObject({
      rows: expect.arrayContaining([
        expect.objectContaining({ agentId: agentId, status: "closed", outcome: "completed" }),
      ]),
    });
  const reopened = await ensureAgentLoaded(agentId, {
    agentManager,
    agentStorage,
    logger: pino({ level: "silent" }),
  });
  expect(reopened.lastTurnOutcome).toBe("completed");
  await agentManager.flush();
  expect((await agentStorage.get(agentId))?.lastTurnOutcome).toBe("completed");
}

function instructionMcpTransport(host: { port: number; ownerEndpoint: string | undefined }) {
  if (!host.ownerEndpoint) throw new Error("Expected isolated daemon owner endpoint");
  return new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${host.port}/_internal/mcp/agents`),
    {
      requestInit: ownerRequest(host.ownerEndpoint),
    },
  );
}

async function checkInstructionTargetPagination({
  mcp,
  serverId,
  agentId,
  storage,
}: {
  mcp: McpClient;
  serverId: string;
  agentId: string;
  storage: AgentStorage;
}) {
  const record = await storage.get(agentId);
  const workspaceId = record?.workspaceId;
  if (!record || !workspaceId) throw new Error("Expected the receiving conversation to be saved");
  const unavailableId = "!missing-provider";
  await storage.upsert({ ...record, id: unavailableId, provider: "missing-test-plugin" });
  const firstPageIds = Array.from(
    { length: 200 },
    (_, index) => `!target-${String(index).padStart(3, "0")}`,
  );
  for (const id of firstPageIds.toReversed()) {
    await storage.upsert({ ...record, id, title: id });
  }
  const firstPage = await mcp.callTool({
    name: "list_instruction_targets",
    arguments: { serverId },
  });
  const next = { serverId, afterAgentId: firstPageIds.at(-1) };
  expect(firstPage.structuredContent?.targets).toEqual(
    firstPageIds.map((id) => expect.objectContaining({ agentId: id, workspaceId })),
  );
  expect(firstPage.structuredContent?.nextPages).toEqual([next]);
  const finalPage = await mcp.callTool({ name: "list_instruction_targets", arguments: next });
  expect(finalPage.structuredContent).toEqual({
    targets: [expect.objectContaining({ agentId, workspaceId })],
  });
  return async () => {
    await storage.remove(unavailableId);
    for (const id of firstPageIds) await storage.remove(id);
  };
}

function lastHumanPrompt(manager: AgentManager, agentId: string) {
  return manager.getAgent(agentId)?.lastUserMessageAt ?? null;
}

function createCapturingLogger() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(chunk.toString("utf8"));
      cb();
    },
  });
  const logger = pino({ level: "debug" }, stream);
  return { logger, lines };
}

async function getPairingOfferUrl(args: {
  paseoHome: string;
  relayEnabled?: boolean;
  relayEndpoint?: string;
  relayPublicEndpoint?: string;
  relayRequireProtectedSecurity?: boolean;
  appBaseUrl?: string;
}): Promise<string> {
  const pairing = await generateLocalPairingOffer({
    paseoHome: args.paseoHome,
    relayEnabled: args.relayEnabled,
    relayEndpoint: args.relayEndpoint,
    relayPublicEndpoint: args.relayPublicEndpoint,
    relayRequireProtectedSecurity: args.relayRequireProtectedSecurity,
    appBaseUrl: args.appBaseUrl,
    includeQr: false,
  });
  if (!pairing.url) {
    throw new Error("Expected relay pairing URL to be available");
  }
  return pairing.url;
}

function decodeOfferFromFragmentUrl(url: string): {
  serverId: string;
  daemonPublicKeyB64: string;
} {
  const marker = "#offer=";
  const idx = url.indexOf(marker);
  if (idx === -1) {
    throw new Error(`missing ${marker} fragment: ${url}`);
  }
  const encoded = url.slice(idx + marker.length);
  const json = Buffer.from(encoded, "base64url").toString("utf8");
  const offer = ConnectionOfferSchema.parse(JSON.parse(json));
  return { serverId: offer.serverId, daemonPublicKeyB64: offer.daemonPublicKeyB64 };
}

/**
 * An updated relay client: the shared secure channel over a raw relay socket.
 * Resolves once the daemon answers the app hello with server_info.
 */
async function openUpdatedRelayClient(args: {
  relayPort: number;
  serverId: string;
  daemonPublicKeyB64: string;
  clientId: string;
  minimumMode?: "protected";
}): Promise<{
  channel: SecureChannel;
  serverInfo: { features?: Record<string, unknown> };
  messages: unknown[];
  wireOutbound: Array<{ isBinary: boolean; byteLength: number }>;
  wireInbound: Array<{ isBinary: boolean; text: string | null }>;
  retryHello: () => void;
  waitFor: (predicate: (message: unknown) => boolean) => Promise<unknown>;
  close: () => void;
}> {
  const ws = new WebSocket(
    buildRelayWebSocketUrl({
      endpoint: `127.0.0.1:${args.relayPort}`,
      useTls: false,
      serverId: args.serverId,
      role: "client",
    }),
  );
  const wireOutbound: Array<{ isBinary: boolean; byteLength: number }> = [];
  const wireInbound: Array<{ isBinary: boolean; text: string | null }> = [];
  let helloText: string | undefined;
  const transport: Transport = {
    send: (data) => {
      if (typeof data === "string") helloText ??= data;
      wireOutbound.push({
        isBinary: typeof data !== "string",
        byteLength: typeof data === "string" ? Buffer.byteLength(data, "utf8") : data.byteLength,
      });
      ws.send(data);
    },
    close: (code?: number, reason?: string) => ws.close(code, reason),
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  ws.on("message", (data, isBinary) => {
    const buffer = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer);
    const text = isBinary ? null : buffer.toString("utf8");
    wireInbound.push({ isBinary, text });
    transport.onmessage?.({
      data: text ?? buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
      isBinary,
    });
  });
  ws.on("close", (code, reason) => transport.onclose?.(code, reason.toString()));
  ws.on("error", (error) => transport.onerror?.(error));
  await once(ws, "open");

  const messages: unknown[] = [];
  const waiters: Array<{
    predicate: (message: unknown) => boolean;
    resolve: (m: unknown) => void;
  }> = [];
  const deliver = (message: unknown) => {
    messages.push(message);
    for (const waiter of waiters.slice()) {
      if (!waiter.predicate(message)) continue;
      waiters.splice(waiters.indexOf(waiter), 1);
      waiter.resolve(message);
    }
  };
  const waitFor = (predicate: (message: unknown) => boolean) =>
    withTimeout(
      new Promise<unknown>((resolve) => {
        const existing = messages.find(predicate);
        if (existing !== undefined) resolve(existing);
        else waiters.push({ predicate, resolve });
      }),
      20_000,
      "relay client message",
    );
  const isServerInfo = (message: unknown) => {
    const parsed = WSOutboundMessageSchema.safeParse(message);
    return (
      parsed.success &&
      parsed.data.type === "session" &&
      parsed.data.message.type === "status" &&
      parsed.data.message.payload?.status === "server_info"
    );
  };

  const channel = await openClientSecureChannel(transport, {
    daemonPublicKeyB64: args.daemonPublicKeyB64,
    ...(args.minimumMode ? { minimumMode: args.minimumMode } : {}),
    events: {
      onmessage: (data) => {
        if (typeof data === "string") deliver(JSON.parse(data));
      },
    },
  });
  await channel.send(
    JSON.stringify({
      type: "hello",
      clientId: args.clientId,
      clientType: "cli",
      protocolVersion: 1,
    }),
  );
  const serverInfoMessage = (await waitFor(isServerInfo)) as {
    message: { payload: { features?: Record<string, unknown> } };
  };
  return {
    channel,
    serverInfo: serverInfoMessage.message.payload,
    messages,
    wireOutbound,
    wireInbound,
    retryHello: () => {
      if (helloText === undefined) throw new Error("Missing relay handshake hello");
      transport.send(helloText);
    },
    waitFor,
    close: () => ws.close(),
  };
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function encodeCiphertext(ciphertext: ArrayBuffer): string {
  return Buffer.from(new Uint8Array(ciphertext)).toString("base64");
}

function decodeCiphertext(text: string): ArrayBuffer {
  const buffer = Buffer.from(text, "base64");
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
}

// Fixed transport key for an unsupported peer public key.
const UNSUPPORTED_PEER_TRANSPORT_KEY = Uint8Array.from(
  Buffer.from("351f86faa3b988468a850122b65b0acece9c4826806aeee63de9c0da2bd7f91e", "hex"),
);

function parseEncryptedJson(sharedKey: Uint8Array, text: string): unknown {
  const plaintext = new TextDecoder().decode(decrypt(sharedKey, decodeCiphertext(text)));
  return JSON.parse(plaintext);
}

// Wrangler binds the port itself (`--port 0`) and reports it once it listens.
// Reserving a free port first and passing it in races other test files that
// bind ports between the reservation and wrangler's bind.
async function waitForRelayListening(relay: ChildProcess, timeout = 60000): Promise<number> {
  return await new Promise((resolve, reject) => {
    const output: string[] = [];
    const cleanup = () => {
      clearTimeout(timer);
      relay.stdout?.off("data", onData);
      relay.stderr?.off("data", onData);
      relay.off("exit", onExit);
    };
    const fail = (reason: string) => {
      cleanup();
      reject(new Error(`${reason}. Recent output:\n${output.slice(-20).join("")}`));
    };
    const onData = (data: Buffer) => {
      output.push(data.toString());
      const ready = /Ready on http:\/\/127\.0\.0\.1:(\d+)\r?\n/.exec(output.join(""));
      if (!ready) return;
      cleanup();
      resolve(Number(ready[1]));
    };
    const onExit = (code: number | null) => fail(`Local relay exited with code ${code}`);
    const timer = setTimeout(() => fail(`Local relay did not listen within ${timeout}ms`), timeout);
    relay.stdout?.on("data", onData);
    relay.stderr?.on("data", onData);
    relay.once("exit", onExit);
  });
}

async function waitForRelayWebSocketReady(port: number, timeout = 60000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const serverId = `probe-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const url = buildRelayWebSocketUrl({
      endpoint: `127.0.0.1:${port}`,
      useTls: false,
      serverId,
      role: "server",
    });
    const opened = await new Promise<boolean>((resolve) => {
      let pendingResolve: ((value: boolean) => void) | null = resolve;
      const settle = (value: boolean) => {
        if (!pendingResolve) return;
        const fn = pendingResolve;
        pendingResolve = null;
        clearTimeout(timer);
        fn(value);
      };
      const ws = new WebSocket(url);
      const timer = setTimeout(() => {
        ws.terminate();
        settle(false);
      }, 5000);
      ws.once("open", () => {
        ws.close(1000, "probe");
        settle(true);
      });
      ws.once("error", () => {
        settle(false);
      });
    });
    if (opened) {
      return;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Relay WebSocket endpoint not ready on port ${port} within ${timeout}ms`);
}

async function waitForCapturedLog(
  lines: string[],
  predicate: (line: string) => boolean,
  timeout = 1000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (lines.some(predicate)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for captured log. Recent logs:\n${lines.slice(-20).join("")}`);
}

(shouldRunRelayE2e ? describe : describe.skip)("Relay transport (E2EE) - daemon E2E", () => {
  let relayPort: number;
  let localRelay: { child: ChildProcess; closed: Promise<void> } | null = null;
  let relayStdoutLines: string[] = [];
  // PASEO_RELAY_E2E_PORT points at an already-running relay (for example the
  // Elixir relay) so the same daemon/client exchanges run against both.
  const externalRelayPort = Number(process.env.PASEO_RELAY_E2E_PORT ?? "");
  const usesExternalRelay = Number.isInteger(externalRelayPort) && externalRelayPort > 0;

  const startRelay = async (options: { useLocalRelay?: boolean; port?: number } = {}) => {
    relayStdoutLines = [];
    if (usesExternalRelay) {
      relayPort = externalRelayPort;
      await waitForRelayWebSocketReady(relayPort, 60000);
      return;
    }
    const relayDir = path.resolve(process.cwd(), "../relay");
    const relayArgs = [
      "wrangler",
      "dev",
      "--local",
      "--ip",
      "127.0.0.1",
      "--port",
      String(options.port ?? 0),
      "--live-reload=false",
      "--show-interactive-dev-session=false",
    ];
    if (options.useLocalRelay !== false) {
      relayArgs.push("--var", "PASEO_RELAY_UPSTREAM:");
    }
    const relayProcess = spawn(
      process.execPath,
      [
        "--experimental-vm-modules",
        path.resolve(relayDir, "../../node_modules/wrangler/wrangler-dist/cli.js"),
        ...relayArgs.slice(1),
      ],
      {
        cwd: relayDir,
        env: { ...process.env },
        stdio: ["ignore", "pipe", "pipe"],
        detached: false,
      },
    );

    // Wrangler can exit while esbuild still writes to the inherited pipes.
    localRelay = {
      child: relayProcess,
      closed: new Promise<void>((resolve) => relayProcess.once("close", () => resolve())),
    };

    relayProcess.stdout?.on("data", (data: Buffer) => {
      const lines = data
        .toString()
        .split("\n")
        .filter((l) => l.trim());
      for (const line of lines) {
        relayStdoutLines.push(line);
        // eslint-disable-next-line no-console
        console.log(`[relay] ${line}`);
      }
    });
    relayProcess.stderr?.on("data", (data: Buffer) => {
      const lines = data
        .toString()
        .split("\n")
        .filter((l) => l.trim());
      for (const line of lines) {
        // eslint-disable-next-line no-console
        console.error(`[relay] ${line}`);
      }
    });

    relayPort = await waitForRelayListening(relayProcess);
    await waitForRelayWebSocketReady(relayPort, 60000);
  };

  const stopRelay = async () => {
    if (!localRelay) return;
    const { child, closed } = localRelay;
    localRelay = null;
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await withTimeout(closed, 10000, "Local relay did not stop");
    expect(child.stderr?.closed).toBe(true);
  };

  test(
    "connected hosts share only separately granted workspace activity summaries",
    { timeout: 90000 },
    async () => {
      const cleanup: (() => Promise<unknown>)[] = [];
      try {
        await startRelay({ useLocalRelay: true });
        const source = await createTestPaseoDaemon();
        cleanup.push(() => source.close());
        const destination = await createTestPaseoDaemon({
          relayEnabled: true,
          relayEndpoint: `127.0.0.1:${relayPort}`,
          relayUseTls: false,
          relayPublicUseTls: false,
          agentClients: createTestAgentClients(),
        });
        cleanup.push(() => destination.close());
        const reader = createHostClient(`127.0.0.1:${source.port}`, {
          clientId: crypto.randomUUID(),
        });
        const receiver = createHostClient(`127.0.0.1:${destination.port}`, {
          clientId: crypto.randomUUID(),
        });
        cleanup.push(
          () => reader.close(),
          () => receiver.close(),
        );
        await Promise.all([reader.connect(), receiver.connect()]);
        const sourceId = reader.getLastServerInfoMessage()!.serverId;
        const serverId = receiver.getLastServerInfoMessage()!.serverId;
        const paseo = createPaseoApi(receiver);
        cleanup.push(() => paseo.dispose());
        const workspace = await paseo.workspaces.create({
          source: { kind: "directory", path: destination.workDir },
        });
        const privateDirectory = await mkdtemp(path.join(destination.workDir, "private-"));
        const other = await paseo.workspaces.create({
          source: { kind: "directory", path: privateDirectory },
        });
        const { agentStorage, agentManager } = destination.daemon;
        const updatedAt = new Date(Date.now() - 1000).toISOString();
        const ids = Array.from(
          { length: 101 },
          (_, index) => `summary-agent-${String(index).padStart(3, "0")}`,
        );
        const record = {
          provider: "claude/claude-test",
          cwd: destination.workDir,
          workspaceId: workspace.id,
          config: null,
          metadata: {},
          labels: {},
          title: "private-title",
          lastError: "private-error",
          createdAt: updatedAt,
          updatedAt,
          lastStatus: "closed" as const,
          lastTurnOutcome: "failed" as const,
          requiresAttention: true,
          attentionReason: "error" as const,
          attentionTimestamp: updatedAt,
        };
        for (const id of ids.toReversed()) await agentStorage.upsert({ ...record, id });
        await agentStorage.upsert({ ...record, id: "other", workspaceId: other.id });
        await agentStorage.upsert({ ...record, id: "hidden", background: true });
        await agentStorage.upsert({ ...record, id: "internal", internal: true });
        await agentStorage.upsert({ ...record, id: "archived", archivedAt: updatedAt });

        const mcp = new McpClient({ name: "summary-reader", version: "1" });
        cleanup.push(() => mcp.close());
        await mcp.connect(instructionMcpTransport(source));
        const target = { serverId, workspaceId: workspace.id };
        const read = async (input: Record<string, unknown> = {}) =>
          (
            await mcp.callTool({
              name: "list_host_activity_summaries",
              arguments: { ...target, ...input },
            })
          ).structuredContent;
        const grant = await receiver.manageHostInstructions({
          action: "grant_summary",
          sourceId,
          workspaceId: workspace.id,
        });
        if (!grant.registration) throw new Error("Missing activity grant");
        const register = {
          action: "register" as const,
          activitySummary: true as const,
          destinationId: serverId,
          workspaceId: workspace.id,
          offer: grant.registration.offer,
          token: grant.registration.token,
        };
        // A registration for a different workspace still reaches the receiver, which checks scope.
        await reader.manageHostInstructions({ ...register, workspaceId: other.id });
        expect(await read({ workspaceId: other.id })).toEqual({
          serverId,
          workspaceId: other.id,
          coverage: "denied",
        });
        // Rotate the test credential before registering it for the real workspace.
        const renewed = await receiver.manageHostInstructions({
          action: "grant_summary",
          sourceId,
          workspaceId: workspace.id,
        });
        if (!renewed.registration) throw new Error("Missing renewed activity grant");
        const valid = { ...register, token: renewed.registration.token };
        await reader.manageHostInstructions(valid);
        const instructions = await mcp.callTool({
          name: "list_instruction_targets",
          arguments: {},
        });
        expect(instructions.structuredContent).toEqual({ targets: [] });
        const attemptedPrompt = await mcp.callTool({
          name: "send_host_instruction",
          arguments: { ...target, agentId: ids[0], prompt: "Denied" },
        });
        expect(attemptedPrompt.isError).toBe(true);
        const first = await read();
        expect(first).toMatchObject({
          ...target,
          coverage: "available",
          rows: ids.slice(0, 100).map((agentId) => ({
            agentId,
            status: "closed",
            outcome: "failed",
            updatedAt: Date.parse(updatedAt),
            needsAttention: true,
            attentionReason: "error",
            attentionAt: Date.parse(updatedAt),
          })),
        });
        expect(JSON.stringify(first)).not.toMatch(/private-title|private-error/);
        expect(first).not.toHaveProperty("checkpoint");
        expect(typeof first?.nextCursor).toBe("string");
        const second = await read({ cursor: first?.nextCursor });
        expect(second).toMatchObject({ coverage: "available", rows: [{ agentId: ids[100] }] });
        expect(typeof second?.checkpoint).toBe("number");
        expect(second).not.toHaveProperty("nextCursor");
        expect(await read({ since: second?.checkpoint })).toMatchObject({
          coverage: "available",
          rows: [],
        });
        const writing = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const save = agentStorage.upsert.bind(agentStorage);
        const pending = vi.spyOn(agentStorage, "upsert").mockImplementationOnce(async (row) => {
          writing.resolve();
          await release.promise;
          await save(row);
        });
        const clear = agentManager.clearAgentAttention(ids[0]!);
        // SQLite writes synchronously. Hold the queued change across the read boundary.
        const drain = agentStorage.flush.bind(agentStorage);
        const flush = vi.spyOn(agentStorage, "flush").mockImplementationOnce(async () => {
          await clear;
          await drain();
        });
        try {
          await withTimeout(writing.promise, 5000, "Expected pending attention write");
          const poll = read({ since: second?.checkpoint });
          await expect.poll(() => flush.mock.calls.length).toBeGreaterThan(0);
          release.resolve();
          expect(await poll).toMatchObject({ rows: [{ agentId: ids[0], needsAttention: false }] });
        } finally {
          release.resolve();
          await clear;
          pending.mockRestore();
          flush.mockRestore();
        }
        const changedAt = new Date().toISOString();
        await agentStorage.upsert({
          ...record,
          id: ids[0]!,
          updatedAt: changedAt,
          lastTurnOutcome: "completed",
          requiresAttention: false,
        });
        await expect
          .poll(() => read({ since: second?.checkpoint }))
          .toMatchObject({
            coverage: "available",
            rows: [{ agentId: ids[0], outcome: "completed", needsAttention: false }],
          });
        expect(agentManager.getAgent(ids[0]!)).toBeNull();
        const live = await workspace.agents.create({
          config: { provider: "claude/claude-test", modeId: "default" },
        });
        const run = agentManager.runAgent(live.id, "echo hello");
        void run.catch(() => undefined);
        await expect
          .poll(() => read({ since: second?.checkpoint }))
          .toMatchObject({
            coverage: "available",
            rows: expect.arrayContaining([
              expect.objectContaining({
                agentId: live.id,
                needsAttention: true,
                attentionReason: "permission",
              }),
            ]),
          });
        const permissionId = agentManager.getAgent(live.id)?.pendingPermissions.keys().next().value;
        if (!permissionId) throw new Error("Expected a pending permission");
        expect(JSON.stringify(await read({ since: second?.checkpoint }))).not.toMatch(
          /echo hello|Test permission request|Bash/,
        );
        await agentManager.respondToPermission(live.id, permissionId, { behavior: "allow" });
        await run;
        await agentManager.flush();
        await expect
          .poll(() => read({ since: second?.checkpoint }))
          .toMatchObject({
            coverage: "available",
            rows: expect.arrayContaining([
              expect.objectContaining({ agentId: live.id, outcome: "completed" }),
            ]),
          });

        await verifyIdleCollectionSummary({
          agentManager,
          agentStorage,
          agentId: live.id,
          read,
          checkpoint: second?.checkpoint,
        });

        const protectedOffer = decodeOfferFromFragmentUrl(valid.offer);
        const otherOffer = await createConnectionOfferV2({
          ...protectedOffer,
          relay: { endpoint: `127.0.0.1:${relayPort}`, useTls: false },
          daemonPublicKeyB64: exportPublicKey(generateKeyPair().publicKey),
          minimumSecurityMode: "protected",
        });
        await expect(
          reader.manageHostInstructions({
            ...valid,
            offer: encodeOfferToFragmentUrl({
              offer: otherOffer,
              appBaseUrl: "https://app.paseo.sh",
            }),
          }),
        ).rejects.toThrow("receiver identity");

        await receiver.manageHostInstructions({
          action: "revoke_summary",
          id: renewed.registration.id,
        });
        expect(await read({ cursor: first?.nextCursor })).toEqual({
          ...target,
          coverage: "denied",
        });
        const instruction = await receiver.manageHostInstructions({
          action: "set_policy",
          sourceId,
          policy: "ask",
          workspaceOverrides: [],
        });
        if (!instruction.registration) throw new Error("Missing instruction grant");
        await reader.manageHostInstructions({
          ...valid,
          offer: instruction.registration.offer,
          token: instruction.registration.token,
        });
        expect(await read()).toEqual({ ...target, coverage: "denied" });
        await reader.manageHostInstructions({
          action: "register",
          destinationId: serverId,
          offer: instruction.registration.offer,
          token: instruction.registration.token,
        });
        expect(await read()).toEqual({ ...target, coverage: "denied" });

        const share = async (defaultAccess: "all" | "off", access: "allow" | "exclude") => {
          const { registration } = await receiver.manageHostInstructions({
            action: "grant_summary_policy",
            deferActivation: true,
            sourceId,
            policy: { defaultAccess, overrides: [{ workspaceId: other.id, access }] },
          });
          if (!registration) throw new Error("Missing policy");
          await reader.manageHostInstructions({
            action: "register",
            activitySummary: true,
            summaryPolicy: true,
            pendingSummary: true,
            destinationId: serverId,
            offer: registration.offer,
            token: registration.token,
          });
          return registration;
        };
        const shared = await share("all", "exclude");
        await receiver.manageHostInstructions({ action: "activate_summary", id: shared.id });
        const future = await paseo.workspaces.create({
          source: {
            kind: "directory",
            path: await mkdtemp(path.join(destination.workDir, "future-")),
          },
        });
        const discover = async () =>
          (await mcp.callTool({ name: "list_host_activity_summaries", arguments: { serverId } }))
            .structuredContent;
        const directory = await discover();
        expect(directory!.registrations).toContainEqual({ serverId, workspaceId: future.id });
        expect(directory!.registrations).not.toContainEqual({ serverId, workspaceId: other.id });
        expect(await read({ workspaceId: other.id })).toMatchObject({ coverage: "denied" });
        expect(await read({ workspaceId: future.id })).toMatchObject({
          coverage: "available",
          rows: [],
        });
        expect(await read()).toMatchObject({ coverage: "available" });
        await expect(
          receiver.manageHostInstructions({
            action: "grant_summary",
            sourceId,
            workspaceId: other.id,
          }),
        ).rejects.toThrow();
        const limited = await share("off", "allow");
        // The reader persisted the replacement, but the owner has not yet
        // received an acknowledgement. Only the previous scope is usable.
        expect(await read()).toMatchObject({ coverage: "available" });
        expect(await read({ workspaceId: other.id })).toMatchObject({ coverage: "denied" });
        await receiver.manageHostInstructions({ action: "activate_summary", id: limited.id });
        expect(await discover()).toMatchObject({
          registrations: [{ serverId, workspaceId: other.id }],
        });
        expect(await read()).toMatchObject({ coverage: "denied" });
        expect(await read({ workspaceId: other.id })).toMatchObject({ coverage: "available" });
        await receiver.archiveWorkspace(other.id, undefined, { force: true });
        const edited = await share("all", "allow");
        await receiver.manageHostInstructions({ action: "activate_summary", id: edited.id });
        expect(await read()).toMatchObject({ coverage: "available" });
        expect(await read({ workspaceId: other.id })).not.toMatchObject({ coverage: "available" });
        expect((await discover())!.registrations).not.toContainEqual({
          serverId,
          workspaceId: other.id,
        });
        await receiver.manageHostInstructions({ action: "revoke_summary", id: edited.id });
        await expect(share("off", "allow")).rejects.toThrow("active workspace");
        expect(await read({ workspaceId: other.id })).toMatchObject({ coverage: "denied" });
        const online = await receiver.manageHostInstructions({
          action: "grant_summary",
          sourceId,
          workspaceId: workspace.id,
        });
        if (!online.registration) throw new Error("Missing activity grant");
        const wrongReceiver = "srv_wrong_summary_receiver";
        await reader.manageHostInstructions({
          ...valid,
          destinationId: wrongReceiver,
          token: online.registration.token,
        });
        expect(await read({ serverId: wrongReceiver })).toEqual({
          serverId: wrongReceiver,
          workspaceId: workspace.id,
          coverage: "denied",
        });
        await reader.manageHostInstructions({ ...valid, token: online.registration.token });
        expect(await read({ since: second?.checkpoint })).toMatchObject({ coverage: "available" });
        await destination.close();
        expect(await read({ since: second?.checkpoint })).toEqual({
          ...target,
          coverage: "unknown",
        });
      } finally {
        for (const dispose of cleanup.toReversed()) await dispose();
        await stopRelay();
      }
    },
  );

  test(
    "connected hosts deliver a workspace override instructions according to the receiving policy",
    { timeout: 90000 },
    async () => {
      const cleanup: (() => Promise<unknown>)[] = [];
      const sent: string[] = [];
      try {
        await startRelay({ useLocalRelay: true });
        const source = await createTestPaseoDaemon();
        cleanup.push(() => source.close());
        const destination = await createTestPaseoDaemon({
          relayEnabled: true,
          relayEndpoint: `127.0.0.1:${relayPort}`,
          relayUseTls: false,
          relayPublicUseTls: false,
          agentClients: createTestAgentClients({
            onStartTurn: (prompt) => {
              sent.push(
                typeof prompt === "string"
                  ? prompt
                  : prompt
                      .flatMap((block) => (block.type === "text" ? [block.text] : []))
                      .join("\n"),
              );
            },
          }),
        });
        cleanup.push(() => destination.close());
        const sourceClient = createHostClient(`127.0.0.1:${source.port}`, {
          clientId: crypto.randomUUID(),
        });
        const destinationClient = createHostClient(`127.0.0.1:${destination.port}`, {
          clientId: crypto.randomUUID(),
        });
        cleanup.push(
          () => sourceClient.close(),
          () => destinationClient.close(),
        );
        await Promise.all([sourceClient.connect(), destinationClient.connect()]);
        const sourceId = sourceClient.getLastServerInfoMessage()!.serverId;
        const serverId = destinationClient.getLastServerInfoMessage()!.serverId;
        const paseo = createPaseoApi(destinationClient);
        cleanup.push(() => paseo.dispose());
        const workspace = await paseo.workspaces.create({
          source: { kind: "directory", path: destination.workDir },
        });
        const agent = await workspace.agents.create({
          config: { provider: "claude/claude-test" },
          title: "Local checks",
        });
        await workspace.agents.create({
          config: { provider: "claude/claude-test" },
          background: true,
        });
        const hiddenDirectory = await mkdtemp(path.join(destination.workDir, "background-"));
        const hiddenWorkspace = await paseo.workspaces.create({
          source: { kind: "directory", path: hiddenDirectory },
          background: true,
        });
        await hiddenWorkspace.agents.create({
          config: { provider: "claude/claude-test" },
          background: false,
        });
        const lastPrompt = lastHumanPrompt(destination.daemon.agentManager, agent.id);
        const accessManager = createHostClient(`127.0.0.1:${destination.port}`, {
          clientId: crypto.randomUUID(),
          sessionPermissions: ["access.manage"],
        });
        cleanup.push(() => accessManager.close());
        await accessManager.connect();
        await expect(
          accessManager.manageHostInstructions({
            action: "set_policy",
            sourceId,
            policy: "unattended",
            workspaceOverrides: [],
          }),
        ).rejects.toMatchObject({ code: "access_denied" });
        await expect(
          accessManager.manageHostInstructions({
            action: "grant",
            sourceId,
            agentId: agent.id,
            policy: "ask",
          }),
        ).rejects.toMatchObject({ code: "access_denied" });
        const { registration } = await destinationClient.manageHostInstructions({
          action: "set_policy",
          sourceId,
          policy: "unattended",
          workspaceOverrides: [{ workspaceId: workspace.id, policy: "ask" }],
        });
        if (!registration) throw new Error("Expected instruction registration");
        // Simulate losing the first response by reading back only the saved policy.
        const saved = (await destinationClient.manageHostInstructions({ action: "list" }))
          .hostPolicies?.[0];
        expect(saved?.id).toBe(registration.id);
        const registrationStatus = {
          action: "has_registration" as const,
          destinationId: serverId,
          id: registration.id,
        };
        expect(
          (await sourceClient.manageHostInstructions(registrationStatus)).hasRegistration,
        ).toBe(false);
        const recovered = await destinationClient.manageHostInstructions({
          action: "set_policy",
          sourceId,
          policy: "unattended",
          workspaceOverrides: [{ workspaceId: workspace.id, policy: "ask" }],
          recoverRegistration: true,
        });
        expect(recovered.registration).toEqual(registration);
        if (!recovered.registration) throw new Error("Expected recovered registration");
        // A sender can already hold this grant with the receiver's previous relay address.
        const staleOffer = await createConnectionOfferV2({
          ...decodeOfferFromFragmentUrl(registration.offer),
          relay: { endpoint: "127.0.0.1:1", useTls: false },
          minimumSecurityMode: "protected",
        });
        await sourceClient.manageHostInstructions({
          action: "register",
          destinationId: serverId,
          offer: encodeOfferToFragmentUrl({
            offer: staleOffer,
            appBaseUrl: "https://app.paseo.sh",
          }),
          token: registration.token,
        });
        expect(
          (await sourceClient.manageHostInstructions(registrationStatus)).hasRegistration,
        ).toBe(true);
        const mcp = new McpClient({ name: "instruction-source", version: "1" });
        cleanup.push(() => mcp.close());
        await mcp.connect(instructionMcpTransport(source));
        const queued = await mcp.callTool({
          name: "send_host_instruction",
          arguments: {
            serverId,
            agentId: agent.id,
            workspaceId: workspace.id,
            prompt: "Run the local check",
          },
        });
        expect(queued.structuredContent?.state).toBe("waiting_for_host");
        const id = queued.structuredContent?.id;
        if (typeof id !== "string") throw new Error("No submission receipt");
        await sourceClient.manageHostInstructions({
          action: "register",
          destinationId: serverId,
          offer: recovered.registration.offer,
          token: recovered.registration.token,
        });
        expect(
          (await sourceClient.manageHostInstructions(registrationStatus)).hasRegistration,
        ).toBe(true);
        const directory = await mcp.callTool({ name: "list_hosts", arguments: {} });
        expect(directory.structuredContent?.instructionHint).toContain("list_instruction_targets");
        await expect
          .poll(
            async () => {
              const list = await mcp.callTool({ name: "list_instruction_targets", arguments: {} });
              return list.structuredContent?.targets;
            },
            { timeout: 15000 },
          )
          .toEqual([
            expect.objectContaining({
              destinationId: serverId,
              agentId: agent.id,
              workspaceId: workspace.id,
            }),
          ]);
        const removePaginationFixtures = await checkInstructionTargetPagination({
          mcp,
          serverId,
          agentId: agent.id,
          storage: destination.daemon.agentStorage,
        });
        await removePaginationFixtures();
        await expect
          .poll(
            async () =>
              (await destinationClient.manageHostInstructions({ action: "list" })).requests,
            { timeout: 20000 },
          )
          .toEqual([
            expect.objectContaining({
              id,
              sourceId,
              agentId: agent.id,
              agentTitle: "Local checks",
              prompt: "Run the local check",
            }),
          ]);
        const accessOnly = await accessManager.manageHostInstructions({ action: "list" });
        expect(accessOnly.hostPolicies).toEqual([expect.objectContaining({ sourceId })]);
        expect(accessOnly).not.toHaveProperty("requests");
        expect(sent).toEqual([]);
        const { agentManager } = destination.daemon;
        const permissionId = "permission-during-admission";
        const reload = agentManager.reloadStalePluginSession.bind(agentManager);
        const permissionAdded = Promise.withResolvers<void>();
        const intercept = vi
          .spyOn(agentManager, "reloadStalePluginSession")
          .mockImplementationOnce(async (agentId) => {
            await reload(agentId);
            agentManager.getAgent(agentId)!.pendingPermissions.set(permissionId, {
              id: permissionId,
              provider: "claude",
              name: "Permission arriving during instruction dispatch",
              kind: "tool",
            });
            permissionAdded.resolve();
          });
        try {
          await destinationClient.manageHostInstructions({
            action: "decide",
            sourceId,
            id,
            approve: true,
          });
          await withTimeout(
            permissionAdded.promise,
            10000,
            "Expected a permission before admission",
          );
          const inboxFile = path.join(destination.paseoHome, "host-instructions", "inbox.json");
          await expect
            .poll(async () => JSON.parse(await readFile(inboxFile, "utf8")).requests)
            .toEqual([
              expect.objectContaining({
                instruction: expect.objectContaining({ id }),
                state: "queued",
              }),
            ]);
          expect(agentManager.getAgent(agent.id)!.pendingPermissions.has(permissionId)).toBe(true);
          expect(sent).toEqual([]);
        } finally {
          intercept.mockRestore();
          agentManager.getAgent(agent.id)!.pendingPermissions.delete(permissionId);
        }
        await expect.poll(() => sent.length, { timeout: 15000 }).toBe(1);
        expect(parseAgentMessage(sent[0])).toMatchObject({
          source: { kind: "host-instruction", serverId: sourceId },
          text: expect.stringContaining("Run the local check"),
        });
        await expect
          .poll(
            async () => {
              const status = await mcp.callTool({
                name: "get_host_instruction_status",
                arguments: { id },
              });
              return status.structuredContent?.state;
            },
            { timeout: 15000 },
          )
          .toBe("completed");
        const replay = projectAgentMessages({ type: "user_message", text: sent[0] });
        expect(replay).toEqual([
          expect.objectContaining({ type: "tool_call", name: "host_instruction" }),
        ]);
        const timeline = await destinationClient.fetchAgentTimeline(agent.id, {
          projection: "canonical",
          limit: 0,
        });
        expect(timeline.entries.map(({ item }) => item)).toEqual(expect.arrayContaining(replay));
        expect(lastHumanPrompt(destination.daemon.agentManager, agent.id)).toBe(lastPrompt);
        const change = await destinationClient.manageHostInstructions({
          action: "set_policy",
          sourceId,
          policy: "unattended",
          workspaceOverrides: [{ workspaceId: workspace.id, policy: "blocked" }],
        });
        expect(change.registration).toBeUndefined();
        const list = await mcp.callTool({ name: "list_instruction_targets", arguments: {} });
        expect(list.structuredContent?.targets).toEqual([]);
        const blocked = await mcp.callTool({
          name: "send_host_instruction",
          arguments: {
            serverId,
            agentId: agent.id,
            workspaceId: workspace.id,
            prompt: "Blocked workspace",
          },
        });
        await expect
          .poll(
            async () => {
              const status = await mcp.callTool({
                name: "get_host_instruction_status",
                arguments: { id: blocked.structuredContent?.id },
              });
              return status.structuredContent?.state;
            },
            { timeout: 15000 },
          )
          .toBe("failed");
        expect(sent).toHaveLength(1);

        const ordinary = createHostClient(registration.offer, {
          clientId: crypto.randomUUID(),
          connectTimeoutMs: 3000,
          reconnect: { enabled: false },
        });
        cleanup.push(() => ordinary.close());
        await expect(ordinary.connect()).rejects.toThrow();
        await destinationClient.manageHostInstructions({ action: "revoke", id: registration.id });
        const revoked = await mcp.callTool({
          name: "send_host_instruction",
          arguments: {
            serverId,
            agentId: agent.id,
            workspaceId: workspace.id,
            prompt: "Try again after revocation",
          },
        });
        const revokedId = revoked.structuredContent?.id;
        if (typeof revokedId !== "string")
          throw new Error("No submission receipt after revocation");
        await expect
          .poll(
            async () => {
              const status = await mcp.callTool({
                name: "get_host_instruction_status",
                arguments: { id: revokedId },
              });
              return status.structuredContent?.state;
            },
            { timeout: 15000 },
          )
          .toBe("revoked");
        expect(sent).toHaveLength(1);

        const narrow = await destinationClient.manageHostInstructions({
          action: "grant",
          sourceId,
          agentId: agent.id,
          policy: "ask",
        });
        const replacement = await destinationClient.manageHostInstructions({
          action: "set_policy",
          sourceId,
          policy: "ask",
          workspaceOverrides: [],
        });
        if (!narrow.registration || !replacement.registration)
          throw new Error("Expected both grants");
        await sourceClient.manageHostInstructions({
          action: "register",
          destinationId: serverId,
          agentId: agent.id,
          // A conversation can keep its ID after reimport into a different workspace.
          workspaceId: hiddenWorkspace.id,
          offer: narrow.registration.offer,
          token: narrow.registration.token,
        });
        await sourceClient.manageHostInstructions({
          action: "register",
          destinationId: serverId,
          offer: replacement.registration.offer,
          token: replacement.registration.token,
        });
        await expect(
          accessManager.manageHostInstructions({
            action: "revoke",
            id: replacement.registration.id,
            keepConversationGrants: true,
          }),
        ).rejects.toMatchObject({ code: "access_denied" });
        await destinationClient.manageHostInstructions({
          action: "revoke",
          id: replacement.registration.id,
          keepConversationGrants: true,
        });
        const fallback = await mcp.callTool({ name: "list_instruction_targets", arguments: {} });
        expect(fallback.structuredContent?.targets).toEqual([
          { destinationId: serverId, agentId: agent.id, workspaceId: hiddenWorkspace.id },
        ]);
        const preserved = await mcp.callTool({
          name: "send_host_instruction",
          arguments: {
            serverId,
            agentId: agent.id,
            workspaceId: workspace.id,
            prompt: "Use the preserved conversation grant",
          },
        });
        await expect
          .poll(
            async () =>
              (await destinationClient.manageHostInstructions({ action: "list" })).requests,
            { timeout: 15000 },
          )
          .toEqual([
            expect.objectContaining({
              id: preserved.structuredContent?.id,
              agentId: agent.id,
              workspaceId: workspace.id,
            }),
          ]);

        const restoredHost = await destinationClient.manageHostInstructions({
          action: "set_policy",
          sourceId,
          policy: "ask",
          workspaceOverrides: [],
        });
        if (!restoredHost.registration) throw new Error("Expected restored host grant");
        await sourceClient.manageHostInstructions({
          action: "register",
          destinationId: serverId,
          offer: restoredHost.registration.offer,
          token: restoredHost.registration.token,
        });
        await destinationClient.manageHostInstructions({
          action: "revoke",
          id: narrow.registration.id,
        });
        const hostOnly = await mcp.callTool({ name: "list_instruction_targets", arguments: {} });
        expect(hostOnly.structuredContent?.targets).toEqual([
          expect.objectContaining({
            destinationId: serverId,
            agentId: agent.id,
            workspaceId: workspace.id,
          }),
        ]);
        async function withPausedClaim(
          prompt: string,
          onClaim: (requestId: string) => Promise<void>,
        ) {
          const submitted = await mcp.callTool({
            name: "send_host_instruction",
            arguments: { serverId, agentId: agent.id, prompt },
          });
          const requestId = submitted.structuredContent?.id;
          if (typeof requestId !== "string") throw new Error("Expected instruction receipt");
          await expect
            .poll(
              async () => {
                const status = await mcp.callTool({
                  name: "get_host_instruction_status",
                  arguments: { id: requestId },
                });
                return status.structuredContent?.state;
              },
              { timeout: 15000 },
            )
            .toBe("awaiting_approval");

          // Pause the prompt's storage load after the runtime has claimed the request.
          const { agentStorage } = destination.daemon;
          const readRecord = agentStorage.get.bind(agentStorage);
          const loading = Promise.withResolvers<void>();
          const resumeLoad = Promise.withResolvers<void>();
          let targetReads = 0;
          const held = vi.spyOn(agentStorage, "get").mockImplementation(async (recordId) => {
            if (recordId === agent.id && ++targetReads === 2) {
              loading.resolve();
              await resumeLoad.promise;
            }
            return readRecord(recordId);
          });
          try {
            await destinationClient.manageHostInstructions({
              action: "decide",
              id: requestId,
              sourceId,
              approve: true,
            });
            await withTimeout(
              loading.promise,
              10000,
              "Expected a claimed instruction to load its agent",
            );
            await onClaim(requestId);
          } finally {
            resumeLoad.resolve();
            held.mockRestore();
          }
          return requestId;
        }

        async function cancelPausedClaim(requestId: string) {
          await mcp.callTool({
            name: "cancel_host_instruction",
            arguments: { id: requestId },
          });
          await expect
            .poll(
              async () => {
                const status = await mcp.callTool({
                  name: "get_host_instruction_status",
                  arguments: { id: requestId },
                });
                return status.structuredContent;
              },
              { timeout: 12000 },
            )
            .toMatchObject({ id: requestId, state: "cancelled", cancellationPending: false });
        }

        const cancelledId = await withPausedClaim("Cancel during session load", cancelPausedClaim);
        const pendingId = await withPausedClaim("Stop during session load", async () => {
          await destination.daemon.stop();
        });
        const persisted = await HostInstructionInbox.open(destination.paseoHome);
        expect(
          (await persisted.list()).map(({ instruction, state }) => ({ id: instruction.id, state })),
        ).toEqual(
          expect.arrayContaining([
            { id: cancelledId, state: "cancelled" },
            { id: pendingId, state: "queued" },
          ]),
        );
        expect(sent).toHaveLength(1);
      } finally {
        for (const close of cleanup.toReversed()) await close();
        await stopRelay();
      }
    },
  );

  test.each(["idle", "steer", "queue", "unsupported"])(
    "connected hosts return an explicit reply to the initiating agent without a reverse grant (%s)",
    async (scenario) => {
      const cleanup: (() => Promise<unknown>)[] = [];
      const received = vi.fn();
      const steer = vi.fn(async (_prompt: unknown) => ({ status: "accepted" as const }));
      const interrupt = vi.fn();
      const resume = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const answering = Promise.withResolvers<void>();
      try {
        await startRelay({ useLocalRelay: true });
        const source = await createTestPaseoDaemon({
          agentClients: createTestAgentClients({
            supportsMcpServers: true,
            onStartTurn: received,
            onInterrupt: interrupt,
            steerActiveTurn: scenario === "unsupported" ? undefined : steer,
            beforeTurnComplete: () => resume.promise,
          }),
        });
        cleanup.push(() => source.close());
        const destination = await createTestPaseoDaemon({
          relayEnabled: true,
          relayEndpoint: `127.0.0.1:${relayPort}`,
          relayUseTls: false,
          relayPublicUseTls: false,
          agentClients: createTestAgentClients({
            supportsMcpServers: true,
            beforeTurnComplete: async () => {
              answering.resolve();
              await finish.promise;
            },
          }),
        });
        cleanup.push(() => destination.close());
        async function setup(host: typeof source) {
          const client = createHostClient(`127.0.0.1:${host.port}`, {
            clientId: crypto.randomUUID(),
          });
          cleanup.push(() => client.close());
          await client.connect();
          const api = createPaseoApi(client);
          cleanup.push(() => api.dispose());
          const workspace = await api.workspaces.create({
            source: { kind: "directory", path: host.workDir },
          });
          const agent = await workspace.agents.create({
            config: { provider: "claude/claude-test", modeId: "bypassPermissions" },
          });
          const token = host.daemon.agentManager.getAgentMcpToken(agent.id);
          if (!token) throw new Error("Expected agent session");
          const mcp = new McpClient({ name: "reply-test", version: "1" });
          cleanup.push(() => mcp.close());
          await mcp.connect(
            new StreamableHTTPClientTransport(
              new URL(`http://127.0.0.1:${host.port}/_internal/mcp/agents`),
              { requestInit: { headers: { Authorization: `Bearer ${token}` } } },
            ),
          );
          return { client, mcp, agentId: agent.id, workspaceId: workspace.id };
        }
        const sender = await setup(source);
        const recipient = await setup(destination);
        const sourceId = source.daemon.getServerId();
        const serverId = destination.daemon.getServerId();
        const { registration } = await recipient.client.manageHostInstructions({
          action: "set_policy",
          sourceId,
          policy: "unattended",
          workspaceOverrides: [],
        });
        if (!registration) throw new Error("Expected registration");
        await sender.client.manageHostInstructions({
          action: "register",
          destinationId: serverId,
          offer: registration.offer,
          token: registration.token,
        });
        if (scenario !== "idle") {
          await sender.client.sendAgentMessage(sender.agentId, "Keep working");
          await expect.poll(() => received.mock.calls.length, { timeout: 10000 }).toBe(1);
        } else {
          resume.resolve();
        }
        const submitted = await sender.mcp.callTool({
          name: "send_host_instruction",
          arguments: {
            serverId,
            agentId: recipient.agentId,
            workspaceId: recipient.workspaceId,
            prompt: "Check the build",
            ...(scenario === "queue" && { replyBehavior: "queue" }),
          },
        });
        expect(submitted.isError).not.toBe(true);
        const id = submitted.structuredContent?.id;
        await withTimeout(answering.promise, 20000, "Expected remote turn");
        const response = await recipient.mcp.callTool({
          name: "reply_host_instruction",
          arguments: { sourceId, id, text: "Build passed" },
        });
        expect(response.isError).not.toBe(true);
        finish.resolve();
        if (scenario === "steer") {
          await expect.poll(() => steer.mock.calls.length, { timeout: 20000 }).toBe(1);
          expect(received).toHaveBeenCalledTimes(1);
        } else if (scenario !== "idle") {
          await expect
            .poll(async () => (await sender.client.listAgentQueue(sender.agentId)).items.length, {
              timeout: 20000,
            })
            .toBe(1);
          expect(steer).not.toHaveBeenCalled();
          expect(received).toHaveBeenCalledTimes(1);
        }
        expect(interrupt).not.toHaveBeenCalled();
        resume.resolve();
        const expectedTurns = scenario === "queue" || scenario === "unsupported" ? 2 : 1;
        await expect.poll(() => received.mock.calls.length, { timeout: 20000 }).toBe(expectedTurns);
        const reply =
          scenario === "steer" ? steer.mock.calls[0]![0] : received.mock.calls.at(-1)![0];
        expect(parseAgentMessage(reply)).toMatchObject({
          source: { kind: "host-instruction", serverId },
          text: expect.stringContaining("Build passed"),
        });
        await expect
          .poll(() => source.daemon.agentManager.getAgent(sender.agentId)?.lastTurnOutcome)
          .toBe("completed");
      } finally {
        resume.resolve();
        finish.resolve();
        for (const close of cleanup.toReversed()) await close();
        await stopRelay();
      }
    },
    60000,
  );

  test(
    "connected hosts hold a queued instruction after Stop until a new prompt releases held messages",
    { timeout: 60000 },
    async () => {
      const cleanup: (() => Promise<unknown>)[] = [];
      const started = vi.fn();
      try {
        await startRelay({ useLocalRelay: true });
        const source = await createTestPaseoDaemon();
        cleanup.push(() => source.close());
        const destination = await createTestPaseoDaemon({
          relayEnabled: true,
          relayEndpoint: `127.0.0.1:${relayPort}`,
          relayUseTls: false,
          relayPublicUseTls: false,
          agentClients: createTestAgentClients({ onStartTurn: started }),
        });
        cleanup.push(() => destination.close());
        const sourceClient = createHostClient(`127.0.0.1:${source.port}`, {
          clientId: crypto.randomUUID(),
        });
        const destinationClient = createHostClient(`127.0.0.1:${destination.port}`, {
          clientId: crypto.randomUUID(),
        });
        cleanup.push(
          () => sourceClient.close(),
          () => destinationClient.close(),
        );
        await Promise.all([sourceClient.connect(), destinationClient.connect()]);

        const sourceId = source.daemon.getServerId();
        const serverId = destination.daemon.getServerId();
        const { registration } = await destinationClient.manageHostInstructions({
          action: "set_policy",
          sourceId,
          policy: "unattended",
          workspaceOverrides: [],
        });
        if (!registration) throw new Error("Expected instruction registration");
        await sourceClient.manageHostInstructions({
          action: "register",
          destinationId: serverId,
          offer: registration.offer,
          token: registration.token,
        });
        const paseo = createPaseoApi(destinationClient);
        cleanup.push(() => paseo.dispose());
        const workspace = await paseo.workspaces.create({
          source: { kind: "directory", path: destination.workDir },
        });
        const agent = await workspace.agents.create({
          config: { provider: "claude/claude-test", modeId: "default" },
        });
        const sender = await workspace.agents.create({
          config: { provider: "claude/claude-test" },
        });
        await destinationClient.sendAgentMessage(agent.id, "Please read /etc/hosts");
        const manager = destination.daemon.agentManager;
        await expect.poll(() => manager.getAgent(agent.id)?.pendingPermissions.size).toBe(1);

        const mcp = new McpClient({ name: "stop-instruction-source", version: "1" });
        cleanup.push(() => mcp.close());
        await mcp.connect(instructionMcpTransport(source));
        const submitted = await mcp.callTool({
          name: "send_host_instruction",
          arguments: {
            serverId,
            agentId: agent.id,
            workspaceId: workspace.id,
            prompt: "Run the local check",
          },
        });
        const id = submitted.structuredContent?.id;
        if (typeof id !== "string") throw new Error("Expected instruction receipt");
        const status = async () =>
          (await mcp.callTool({ name: "get_host_instruction_status", arguments: { id } }))
            .structuredContent?.state;
        await expect.poll(status, { timeout: 15000 }).toBe("queued");
        await expect(
          destinationClient.sendAgentMessage(agent.id, "Older queued message", {
            sourceAgentId: sender.id,
            activeTurnBehavior: "queue",
          }),
        ).resolves.toMatchObject({ deliveryStatus: "queued" });
        await destinationClient.cancelAgent(agent.id);

        const session = manager.getAgent(agent.id)?.session;
        if (!(session instanceof FakeAgentSession))
          throw new Error("Expected fake provider session");
        const wake = Promise.withResolvers<void>();
        const unsubscribeWake = manager.subscribe(
          (event) => {
            if (
              event.type === "agent_stream" &&
              event.agentId === agent.id &&
              event.event.type === "turn_started" &&
              event.event.turnId === "autonomous"
            )
              wake.resolve();
          },
          { replayState: false },
        );
        try {
          await session.emitEvent({
            type: "turn_started",
            provider: "claude",
            turnId: "autonomous",
          });
          await withTimeout(
            wake.promise,
            5000,
            "Expected the manager to publish the autonomous wake",
          );
        } finally {
          unsubscribeWake();
        }
        await session.emitEvent({
          type: "turn_completed",
          provider: "claude",
          turnId: "autonomous",
          usage: { inputTokens: 1, outputTokens: 1 },
        });
        const scan = vi.spyOn(HostInstructionInbox.prototype, "list");
        try {
          // Let the idle scheduler scan twice while the recipient is stopped.
          await expect
            .poll(() => scan.mock.calls.length, { timeout: 10000 })
            .toBeGreaterThanOrEqual(2);
          expect(await status()).toBe("queued");
          expect(started).toHaveBeenCalledOnce();
        } finally {
          scan.mockRestore();
        }

        await mcp.callTool({
          name: "send_host_instruction",
          arguments: {
            serverId,
            agentId: agent.id,
            workspaceId: workspace.id,
            prompt: "Continue from the other host",
          },
        });
        await expect.poll(status, { timeout: 15000 }).toBe("completed");
        await expect.poll(() => started.mock.calls.length, { timeout: 15000 }).toBe(4);
        const [resuming, ...released] = started.mock.calls.slice(1).map(([prompt]) => {
          expect(typeof prompt).toBe("string");
          const messages = parseAgentMessages(prompt);
          expect(messages).toHaveLength(1);
          return messages?.[0];
        });
        expect(resuming).toEqual(
          expect.objectContaining({
            source: { kind: "host-instruction", serverId: sourceId },
            text: expect.stringContaining("Continue from the other host"),
          }),
        );
        expect(released).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              source: expect.objectContaining({ kind: "agent-message", agentId: sender.id }),
              text: "Older queued message",
            }),
            expect.objectContaining({
              source: { kind: "host-instruction", serverId: sourceId },
              text: expect.stringContaining("Run the local check"),
            }),
          ]),
        );
      } finally {
        for (const close of cleanup.toReversed()) await close();
        await stopRelay();
      }
    },
  );

  test(
    "connected hosts retry an unpersisted cancellation after the receiver restarts",
    { timeout: 60000 },
    async () => {
      const homeRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-cancel-instructions-"));
      const cleanup: (() => Promise<unknown>)[] = [];
      const sent = vi.fn();
      try {
        await startRelay({ useLocalRelay: true });
        const source = await createTestPaseoDaemon();
        cleanup.push(() => source.close());
        const destinationOptions = {
          paseoHomeRoot: homeRoot,
          relayEnabled: true,
          relayEndpoint: `127.0.0.1:${relayPort}`,
          relayUseTls: false,
          relayPublicUseTls: false,
          agentClients: createTestAgentClients({ onStartTurn: sent }),
        };
        const destination = await createTestPaseoDaemon({ ...destinationOptions, cleanup: false });
        cleanup.push(
          () => rm(destination.workDir, { recursive: true, force: true }),
          () => destination.close(),
        );
        const destinationClient = createHostClient(`127.0.0.1:${destination.port}`, {
          clientId: crypto.randomUUID(),
          reconnect: { enabled: false },
        });
        cleanup.push(() => destinationClient.close());
        await destinationClient.connect();
        const serverId = destinationClient.getLastServerInfoMessage()!.serverId;
        const paseo = createPaseoApi(destinationClient);
        cleanup.push(() => paseo.dispose());
        const workspace = await paseo.workspaces.create({
          source: { kind: "directory", path: destination.workDir },
        });
        const agent = await workspace.agents.create({
          config: { provider: "claude/claude-test" },
        });
        // Keep this conversation busy on both sides of the receiver restart.
        const hasInFlightRun = AgentManager.prototype.hasInFlightRun;
        vi.spyOn(AgentManager.prototype, "hasInFlightRun").mockImplementation(
          function (this: AgentManager, agentId) {
            return agentId === agent.id || hasInFlightRun.call(this, agentId);
          },
        );

        const sourceClient = createHostClient(`127.0.0.1:${source.port}`, {
          clientId: crypto.randomUUID(),
        });
        cleanup.push(() => sourceClient.close());
        await sourceClient.connect();
        const { registration } = await destinationClient.manageHostInstructions({
          action: "set_policy",
          sourceId: sourceClient.getLastServerInfoMessage()!.serverId,
          policy: "unattended",
          workspaceOverrides: [],
        });
        if (!registration) throw new Error("Expected instruction registration");
        await sourceClient.manageHostInstructions({
          action: "register",
          destinationId: serverId,
          offer: registration.offer,
          token: registration.token,
        });
        const mcp = new McpClient({ name: "cancelling-instruction-source", version: "1" });
        cleanup.push(() => mcp.close());
        await mcp.connect(instructionMcpTransport(source));
        const submitted = await mcp.callTool({
          name: "send_host_instruction",
          arguments: { serverId, agentId: agent.id, workspaceId: workspace.id, prompt: "Queued" },
        });
        const id = submitted.structuredContent?.id;
        if (typeof id !== "string") throw new Error("Expected instruction receipt");
        const status = async () =>
          (await mcp.callTool({ name: "get_host_instruction_status", arguments: { id } }))
            .structuredContent;
        await expect.poll(status, { timeout: 15000 }).toMatchObject({ id, state: "queued" });

        const authenticate = vi.spyOn(HostInstructionInbox.prototype, "authenticate");
        const originalWrite = privateFiles.writePrivateFileAtomic;
        const inboxFile = path.join(destination.paseoHome, "host-instructions", "inbox.json");
        const failedWrite = vi.fn();
        const persist = vi
          .spyOn(privateFiles, "writePrivateFileAtomic")
          .mockImplementation(async (file, data) => {
            if (file === inboxFile) {
              failedWrite();
              throw Object.assign(new Error("No space left on device"), { code: "ENOSPC" });
            }
            return originalWrite(file, data);
          });
        await mcp.callTool({ name: "cancel_host_instruction", arguments: { id } });
        await expect.poll(() => failedWrite.mock.calls.length, { timeout: 15000 }).toBe(1);
        // An additional authenticated exchange proves the outbox retried after the write failed.
        authenticate.mockClear();
        await expect
          .poll(() => authenticate.mock.calls.length, { timeout: 8000 })
          .toBeGreaterThan(0);
        expect(await status()).toMatchObject({ id, state: "queued", cancellationPending: true });
        expect(await (await HostInstructionInbox.open(destination.paseoHome)).list()).toEqual([
          expect.objectContaining({
            instruction: expect.objectContaining({ id }),
            state: "queued",
          }),
        ]);

        persist.mockRestore();
        await destinationClient.close();
        await destination.close();
        const restarted = await createTestPaseoDaemon(destinationOptions);
        cleanup.push(() => restarted.close());
        await expect.poll(status, { timeout: 15000 }).toMatchObject({
          id,
          state: "cancelled",
          cancellationPending: false,
        });
        expect(await (await HostInstructionInbox.open(restarted.paseoHome)).list()).toEqual([
          expect.objectContaining({
            instruction: expect.objectContaining({ id }),
            state: "cancelled",
          }),
        ]);
        expect(sent).not.toHaveBeenCalled();
      } finally {
        vi.restoreAllMocks();
        for (const close of cleanup.toReversed()) await close();
        await stopRelay();
        await rm(homeRoot, { recursive: true, force: true });
      }
    },
  );

  test(
    "connected hosts acknowledge the last revoked instruction grant after restart",
    { timeout: 60000 },
    async () => {
      const homeRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-revoked-instructions-"));
      const cleanup: (() => Promise<unknown>)[] = [];
      try {
        await startRelay({ useLocalRelay: true });
        const source = await createTestPaseoDaemon();
        cleanup.push(() => source.close());
        const destinationOptions = {
          paseoHomeRoot: homeRoot,
          relayEnabled: true,
          relayEndpoint: `127.0.0.1:${relayPort}`,
          relayUseTls: false,
          relayPublicUseTls: false,
        };
        const destination = await createTestPaseoDaemon({ ...destinationOptions, cleanup: false });
        cleanup.push(() => rm(destination.workDir, { recursive: true, force: true }));
        cleanup.push(() => destination.close());
        const sourceClient = createHostClient(`127.0.0.1:${source.port}`, {
          clientId: crypto.randomUUID(),
        });
        const destinationClient = createHostClient(`127.0.0.1:${destination.port}`, {
          clientId: crypto.randomUUID(),
          reconnect: { enabled: false },
        });
        cleanup.push(
          () => sourceClient.close(),
          () => destinationClient.close(),
        );
        await Promise.all([sourceClient.connect(), destinationClient.connect()]);
        const sourceId = sourceClient.getLastServerInfoMessage()!.serverId;
        const serverId = destinationClient.getLastServerInfoMessage()!.serverId;
        const { registration } = await destinationClient.manageHostInstructions({
          action: "set_policy",
          sourceId,
          policy: "ask",
          workspaceOverrides: [],
        });
        if (!registration) throw new Error("Expected instruction registration");
        await sourceClient.manageHostInstructions({
          action: "register",
          destinationId: serverId,
          offer: registration.offer,
          token: registration.token,
        });

        // No source exchange observes the revocation before the receiving daemon goes away.
        await destinationClient.manageHostInstructions({ action: "revoke", id: registration.id });
        await destinationClient.close();
        await destination.close();
        const restarted = await createTestPaseoDaemon(destinationOptions);
        cleanup.push(() => restarted.close());

        const mcp = new McpClient({ name: "revoked-instruction-source", version: "1" });
        cleanup.push(() => mcp.close());
        await mcp.connect(instructionMcpTransport(source));
        const submitted = await mcp.callTool({
          name: "send_host_instruction",
          arguments: {
            serverId,
            agentId: "conversation",
            workspaceId: "workspace",
            prompt: "Check the revoked registration",
          },
        });
        const id = submitted.structuredContent?.id;
        if (typeof id !== "string") throw new Error("Expected instruction receipt");
        await expect
          .poll(
            async () => {
              const status = await mcp.callTool({
                name: "get_host_instruction_status",
                arguments: { id },
              });
              return status.structuredContent?.state;
            },
            { timeout: 15000 },
          )
          .toBe("revoked");
        const stale = await sourceClient.manageHostInstructions({
          action: "has_registration",
          destinationId: serverId,
          id: registration.id,
        });
        expect(stale.hasRegistration).toBe(false);
      } finally {
        for (const close of cleanup.toReversed()) await close();
        await stopRelay();
        await rm(homeRoot, { recursive: true, force: true });
      }
    },
  );

  // Needs to stop and restart the relay, which only the spawned wrangler relay allows.
  test.skipIf(usesExternalRelay)(
    "connected hosts route RPC and binary traffic through local E2EE relay and recover scopes",
    async () => {
      let a: Awaited<ReturnType<typeof createTestPaseoDaemon>> | undefined;
      let b: Awaited<ReturnType<typeof createTestPaseoDaemon>> | undefined;
      let origin: ReturnType<typeof createHostClient> | undefined;
      let api: PaseoApi | undefined;
      let remote: PaseoApi | undefined;
      let sibling: PaseoApi | undefined;
      let terminalRoute: Awaited<ReturnType<typeof openConnectedHostTerminal>> | undefined;
      let wire: Awaited<ReturnType<typeof relayWire>> | undefined;
      try {
        await startRelay({ useLocalRelay: true });
        const port = relayPort;
        b = await createTestPaseoDaemon({
          relayEnabled: true,
          relayEndpoint: `127.0.0.1:${port}`,
          relayUseTls: false,
          relayPublicUseTls: false,
          auth: { password: hashSync("relay-password", 4) },
        });
        a = await createTestPaseoDaemon();
        origin = createHostClient(`127.0.0.1:${a.port}`, { clientId: crypto.randomUUID() });
        await origin.connect();
        api = createPaseoApi(origin);
        const offerUrl = await getPairingOfferUrl({
          paseoHome: b.paseoHome,
          relayEnabled: true,
          relayEndpoint: b.config.relayEndpoint,
        });
        const { serverId, daemonPublicKeyB64 } = decodeOfferFromFragmentUrl(offerUrl);
        wire = await relayWire(port);
        const connection = new URL(`relay://127.0.0.1:${wire.port}/${serverId}`);
        connection.searchParams.set("key", daemonPublicKeyB64);
        connection.searchParams.set("password", "wrong-password");
        const saved = await api.hosts.add({ connection: connection.toString() });
        await expect
          .poll(async () => (await api!.hosts.list()).hosts[0]?.error?.code, { timeout: 20000 })
          .toBe("authentication_failed");
        expect(JSON.stringify(await api.hosts.list())).not.toMatch(/wrong-password|relay-password/);
        connection.searchParams.set("password", "relay-password");
        await api.hosts.update(saved.registrationId, { connection: connection.toString() });
        await expect
          .poll(async () => (await api!.hosts.list()).hosts[0]?.status, { timeout: 20000 })
          .toBe("online");
        const admittedConnections = wire.connections();
        expect(wire.active()).toBe(1);
        remote = await api.hosts.client(serverId);
        sibling = await api.hosts.client(serverId);
        expect(wire.connections()).toBe(admittedConnections);
        expect(wire.active()).toBe(1);
        expect((await remote.workspaces.list()).entries).toEqual([]);
        const observed = await remote.workspaces.list({ subscribe: {} });
        let snapshots = 0;
        observed.subscription.subscribe({
          snapshot: () => {
            snapshots++;
          },
          update() {},
        });
        const workspace = await remote.workspaces.create({
          source: { kind: "directory", path: b.workDir },
          title: "Relayed workspace",
        });
        const terminal = await workspace.terminals.create({
          command: process.execPath,
          args: ["-e", "process.stdin.on('data', data => process.stdout.write(data))"],
        });
        terminalRoute = await openConnectedHostTerminal(origin, serverId, terminal.id);
        expect(wire.connections()).toBe(admittedConnections);
        terminalRoute.write("ENCRYPTED_BINARY_BEFORE\n");
        await expect.poll(() => terminalRoute!.output()).toContain("ENCRYPTED_BINARY_BEFORE");
        terminalRoute.close();
        terminalRoute = undefined;
        const before = snapshots;
        await stopRelay();
        await expect
          .poll(
            async () => {
              try {
                await remote!.workspaces.list();
                return "online";
              } catch (error) {
                return (error as { code: string }).code;
              }
            },
            { timeout: 15000 },
          )
          .toBe("DAEMON_CONNECTION_LOST");
        await startRelay({ useLocalRelay: true, port });
        await expect
          .poll(
            async () => {
              try {
                return (await remote!.workspaces.list()).entries.length;
              } catch {
                return -1;
              }
            },
            { timeout: 30000 },
          )
          .toBe(1);
        await expect.poll(() => snapshots, { timeout: 15000 }).toBeGreaterThan(before);
        expect(wire.active()).toBe(1);
        terminalRoute = await openConnectedHostTerminal(origin, serverId, terminal.id);
        terminalRoute.write("ENCRYPTED_BINARY_AFTER\n");
        await expect.poll(() => terminalRoute!.output()).toContain("ENCRYPTED_BINARY_AFTER");
        terminalRoute.close();
        terminalRoute = undefined;
        await remote.dispose();
        remote = undefined;
        expect((await sibling.workspaces.list()).entries).toHaveLength(1);
        await sibling.terminals.ref(terminal.id).kill();
        await api.dispose();
        await expect(sibling.workspaces.list()).rejects.toThrow();
        const direct = createHostClient(`127.0.0.1:${b.port}`, {
          clientId: crypto.randomUUID(),
          password: "relay-password",
          reconnect: { enabled: false },
        });
        try {
          await direct.connect();
          const directApi = createPaseoApi(direct);
          expect((await directApi.workspaces.list()).entries).toHaveLength(1);
          await directApi.dispose();
        } finally {
          await direct.close();
        }
      } finally {
        terminalRoute?.close();
        await remote?.dispose();
        await sibling?.dispose();
        await api?.dispose();
        await origin?.close();
        await a?.close();
        await b?.close();
        await wire?.close();
        await stopRelay();
      }
    },
    120000,
  );

  test("password-protected daemon refuses a relay client without the password", async () => {
    let daemon: Awaited<ReturnType<typeof createTestPaseoDaemon>> | undefined;
    const clients: HostClient[] = [];
    try {
      await startRelay({ useLocalRelay: true });
      daemon = await createTestPaseoDaemon({
        relayEnabled: true,
        relayEndpoint: `127.0.0.1:${relayPort}`,
        relayUseTls: false,
        relayPublicUseTls: false,
        auth: { password: hashSync("relay-password", 4) },
      });
      const offerUrl = await getPairingOfferUrl({
        paseoHome: daemon.paseoHome,
        relayEnabled: true,
        relayEndpoint: daemon.config.relayEndpoint,
      });
      const { serverId, daemonPublicKeyB64 } = decodeOfferFromFragmentUrl(offerUrl);
      const connectOverRelay = (password?: string): Promise<void> => {
        const connection = new URL(`relay://127.0.0.1:${relayPort}/${serverId}`);
        connection.searchParams.set("key", daemonPublicKeyB64);
        if (password) connection.searchParams.set("password", password);
        const client = createHostClient(connection.toString(), {
          clientId: crypto.randomUUID(),
          reconnect: { enabled: false },
        });
        clients.push(client);
        return client.connect();
      };

      // The pairing offer alone must not grant access to a password-protected daemon.
      const rejection = await connectOverRelay().then(
        () => null,
        (error: unknown) => error,
      );
      expect(getDaemonAuthFailureReason(rejection)).toBe("password_required");
      await expect(connectOverRelay("wrong-password")).rejects.toThrow("Incorrect password");

      await connectOverRelay("relay-password");
      expect((await createPaseoApi(clients.at(-1)!).workspaces.list()).entries).toEqual([]);
    } finally {
      try {
        await Promise.all(clients.map((client) => client.close()));
        await daemon?.close();
      } finally {
        await stopRelay();
      }
    }
  }, 90000);

  test.each([true, false])(
    "large messages cross the relay with unpaced upload admission preserved (supportsDrain=%s)",
    async (supportsDrain) => {
      await startRelay({ useLocalRelay: true });
      const daemon = await createTestPaseoDaemon({
        relayEnabled: true,
        relayEndpoint: `127.0.0.1:${relayPort}`,
        relayUseTls: false,
        relayPublicUseTls: false,
      });
      let client: HostClient | null = null;
      try {
        const offerUrl = await getPairingOfferUrl({
          paseoHome: daemon.paseoHome,
          relayEnabled: true,
          relayEndpoint: daemon.config.relayEndpoint,
        });
        const { serverId, daemonPublicKeyB64 } = decodeOfferFromFragmentUrl(offerUrl);
        client = new HostClient({
          clientId: "paced-relay-regression",
          webSocketFactory: Object.assign((url: string) => new WebSocket(url), { supportsDrain }),
          url: buildRelayWebSocketUrl({
            endpoint: `127.0.0.1:${relayPort}`,
            useTls: false,
            serverId,
            role: "client",
          }),
          e2ee: { enabled: true, daemonPublicKeyB64 },
          reconnect: { baseDelayMs: 100, maxDelayMs: 100 },
        });
        await client.connect();
        const statuses: string[] = [];
        client.subscribeConnectionStatus((state) => statuses.push(state.status));
        for (const imageMiB of [30, 61]) {
          const images = [
            {
              data: "A".repeat(4 * Math.ceil((imageMiB * 1024 * 1024) / 3)),
              mimeType: "image/png",
            },
          ];
          const creation = client.createWorkspace({
            source: { kind: "directory", path: daemon.workDir },
            agent: {
              provider: "claude",
              cwd: daemon.workDir,
              initialPrompt: "Describe these screens.",
              images,
            },
          });
          if (supportsDrain)
            await withTimeout(creation, 30000, "Chunked workspace creation did not settle");
          else await expect(creation).rejects.toThrow(/too large.*32\.0 MiB/);
        }
        expect((await client.fetchAgents()).entries).toHaveLength(supportsDrain ? 2 : 0);
        await expect(
          client.createWorkspace({
            source: { kind: "directory", path: daemon.workDir },
            agent: {
              provider: "claude",
              cwd: daemon.workDir,
              initialPrompt: "Describe these screens.",
              images: [{ data: "A".repeat(101 * 1024 * 1024), mimeType: "image/png" }],
            },
          }),
        ).rejects.toThrow(/too large.*100\.0 MiB/);
        expect((await client.fetchAgents()).entries).toHaveLength(supportsDrain ? 2 : 0);
        const agent = await client.createAgent({ provider: "claude", cwd: daemon.workDir });
        const attachment = client.sendMessage(agent.id, "Describe these screens.", {
          images: [{ data: "A".repeat(40 * 1024 * 1024), mimeType: "image/png" }],
        });
        if (supportsDrain) await attachment;
        else await expect(attachment).rejects.toThrow(/too large.*32\.0 MiB/);
        await expect(
          client.sendMessage(agent.id, "Describe these screens.", {
            images: [{ data: "A".repeat(101 * 1024 * 1024), mimeType: "image/png" }],
          }),
        ).rejects.toThrow(/too large.*100\.0 MiB/);
        await client.sendMessage(agent.id, "A small follow-up still works.");
        expect((await client.fetchAgents()).entries).toHaveLength(supportsDrain ? 3 : 1);
        // Respect the per-item content budget while exceeding the relay frame limit.
        const text = "x".repeat(240 * 1024);
        for (let row = 0; row < 220; row++)
          await daemon.daemon.agentManager.appendTimelineItem(agent.id, {
            type: "user_message",
            text,
          });
        const timeline = await client.fetchAgentTimeline(agent.id, {
          projection: "canonical",
          limit: 0,
          timeout: 30000,
        });
        const delivered = timeline.entries.filter(
          (row) => row.item.type === "user_message" && row.item.text === text,
        );
        expect(delivered).toHaveLength(220);
        expect(delivered.length * Buffer.byteLength(text)).toBeGreaterThan(50 * 1024 * 1024);
        await client.ping();
        expect(statuses).toEqual(["connected"]);
      } finally {
        await client?.close();
        await daemon.close();
        await stopRelay();
      }
    },
    120000,
  );

  test("multi-photo >24 MiB batch crosses encrypted relay via file.upload.request with supportsDrain=false", async () => {
    await startRelay({ useLocalRelay: true });
    const daemon = await createTestPaseoDaemon({
      relayEnabled: true,
      relayEndpoint: `127.0.0.1:${relayPort}`,
      relayUseTls: false,
      relayPublicUseTls: false,
    });
    let client: HostClient | null = null;
    let maxOutboundFrameBytes = 0;
    try {
      const offerUrl = await getPairingOfferUrl({
        paseoHome: daemon.paseoHome,
        relayEnabled: true,
        relayEndpoint: daemon.config.relayEndpoint,
      });
      const { serverId, daemonPublicKeyB64 } = decodeOfferFromFragmentUrl(offerUrl);
      client = new HostClient({
        clientId: "uploaded-images-relay-mobile",
        webSocketFactory: Object.assign(
          (url: string) => {
            const ws = new WebSocket(url);
            const origSend = ws.send.bind(ws);
            ws.send = ((data: Parameters<WebSocket["send"]>[0], ...rest: unknown[]) => {
              let byteLength = 0;
              if (typeof data === "string") {
                byteLength = Buffer.byteLength(data, "utf8");
              } else if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
                byteLength = data.byteLength;
              }
              if (byteLength > maxOutboundFrameBytes) {
                maxOutboundFrameBytes = byteLength;
              }
              return (origSend as (...args: unknown[]) => unknown)(data, ...rest);
            }) as WebSocket["send"];
            return ws;
          },
          { supportsDrain: false },
        ),
        url: buildRelayWebSocketUrl({
          endpoint: `127.0.0.1:${relayPort}`,
          useTls: false,
          serverId,
          role: "client",
        }),
        e2ee: { enabled: true, daemonPublicKeyB64 },
        reconnect: { baseDelayMs: 100, maxDelayMs: 100 },
      });
      await client.connect();
      const statuses: string[] = [];
      client.subscribeConnectionStatus((state) => statuses.push(state.status));

      const agent = await client.createAgent({ provider: "claude", cwd: daemon.workDir });

      // 13 photos × 2 MiB = 26 MiB (> 24 MiB) uploaded sequentially over encrypted relay
      const photoCount = 13;
      const photoSize = 2 * 1024 * 1024;
      const uploadedImageAttachments = [];
      for (let index = 0; index < photoCount; index += 1) {
        const bytes = new Uint8Array(photoSize);
        bytes.fill((index + 17) & 0xff);
        bytes[0] = 0xff;
        bytes[1] = 0xd8;
        bytes[photoSize - 1] = index;

        const upload = await client.uploadFile({
          fileName: `relay-photo-${index + 1}.jpg`,
          mimeType: "image/jpeg",
          bytes,
        });
        expect(upload.error).toBeNull();
        expect(upload.file).not.toBeNull();
        uploadedImageAttachments.push({
          ...upload.file!,
          role: "image" as const,
        });
      }

      await client.sendMessage(agent.id, "Check all 13 relay photos", {
        messageId: "relay-batch-13",
        attachments: uploadedImageAttachments,
      });

      // Every frame stayed tiny (well under 16 MiB OkHttp and 32 MiB relay caps).
      expect(maxOutboundFrameBytes).toBeLessThan(256 * 1024);

      // Connection never dropped or reconnected.
      await client.ping();
      expect(statuses).toEqual(["connected"]);

      const timeline = await client.fetchAgentTimeline(agent.id, { projection: "canonical" });
      const userRow = timeline.entries.find(
        (entry) =>
          entry.item.type === "user_message" && entry.item.clientMessageId === "relay-batch-13",
      );
      expect(userRow?.item.type).toBe("user_message");
      if (userRow?.item.type === "user_message") {
        expect(userRow.item.images).toHaveLength(photoCount);
      }
    } finally {
      await client?.close();
      await daemon.close();
      await stopRelay();
    }
  }, 120000);

  test("daemon connects to relay and client ping/pong works through relay when protected security is opted out", async () => {
    process.env.PASEO_PRIMARY_LAN_IP = "192.168.1.12";

    const { logger, lines } = createCapturingLogger();
    await startRelay();

    const daemon = await createTestPaseoDaemon({
      listen: "127.0.0.1",
      logger,
      relayEnabled: true,
      relayEndpoint: `127.0.0.1:${relayPort}`,
      relayRequireProtectedSecurity: false,
    });

    try {
      const offerUrl = await getPairingOfferUrl({
        paseoHome: daemon.paseoHome,
        relayEnabled: daemon.config.relayEnabled,
        relayEndpoint: daemon.config.relayEndpoint,
        relayPublicEndpoint: daemon.config.relayPublicEndpoint,
        relayRequireProtectedSecurity: daemon.config.relayRequireProtectedSecurity,
        appBaseUrl: daemon.config.appBaseUrl,
      });
      const offer = ConnectionOfferSchema.parse(
        JSON.parse(
          Buffer.from(
            offerUrl.slice(offerUrl.indexOf("#offer=") + "#offer=".length),
            "base64url",
          ).toString("utf8"),
        ),
      );
      expect(offer.minimumSecurityMode).toBeUndefined();
      const { serverId, daemonPublicKeyB64 } = offer;

      const stableClientId = `cid_test_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
      const ws = new WebSocket(
        buildRelayWebSocketUrl({
          endpoint: `127.0.0.1:${relayPort}`,
          useTls: false,
          serverId,
          role: "client",
        }),
      );

      const received = await new Promise<unknown>((resolve, reject) => {
        let pendingResolve: ((value: unknown) => void) | null = resolve;
        let pendingReject: ((reason: unknown) => void) | null = reject;
        const settleResolve = (value: unknown) => {
          if (!pendingResolve) return;
          const fn = pendingResolve;
          pendingResolve = null;
          pendingReject = null;
          clearTimeout(timeout);
          fn(value);
        };
        const settleReject = (reason: unknown) => {
          if (!pendingReject) return;
          const fn = pendingReject;
          pendingResolve = null;
          pendingReject = null;
          clearTimeout(timeout);
          fn(reason);
        };
        const timeout = setTimeout(() => {
          ws.close();
          settleReject(new Error("timed out waiting for pong"));
        }, 20000);

        const transport: Transport = {
          send: (data) => ws.send(data),
          close: (code?: number, reason?: string) => ws.close(code, reason),
          onmessage: null,
          onclose: null,
          onerror: null,
        };

        ws.on("message", (data, isBinary) => {
          transport.onmessage?.({
            data: isBinary
              ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
              : data.toString(),
            isBinary,
          });
        });
        ws.on("close", (code, reason) => {
          transport.onclose?.(code, reason.toString());
        });
        ws.on("error", (err) => {
          transport.onerror?.(err);
        });

        ws.on("open", async () => {
          try {
            let pingSent = false;
            let channelRef: Awaited<ReturnType<typeof createClientChannel>> | null = null;
            const channel = await createClientChannel(transport, daemonPublicKeyB64, {
              onmessage: (data) => {
                try {
                  const payload = typeof data === "string" ? JSON.parse(data) : data;
                  const wsMsg = WSOutboundMessageSchema.safeParse(payload);
                  if (
                    wsMsg.success &&
                    wsMsg.data.type === "session" &&
                    wsMsg.data.message.type === "status" &&
                    wsMsg.data.message.payload?.status === "server_info"
                  ) {
                    if (!pingSent && channelRef) {
                      pingSent = true;
                      void channelRef.send(JSON.stringify({ type: "ping" }));
                    }
                    return;
                  }
                  if (wsMsg.success && wsMsg.data.type === "pong") {
                    settleResolve(wsMsg.data);
                    ws.close();
                  }
                } catch (err) {
                  settleReject(err);
                }
              },
              onerror: (err) => {
                settleReject(err);
              },
            });
            channelRef = channel;
            await channel.send(
              JSON.stringify({
                type: "hello",
                clientId: stableClientId,
                clientType: "cli",
                protocolVersion: 1,
              }),
            );
          } catch (err) {
            settleReject(err);
          }
        });
      });

      expect(received).toEqual({ type: "pong" });
    } catch (err) {
      const tail = lines.slice(-50).join("");
      // Only prints on failure to help diagnose relay handshake issues.
      // eslint-disable-next-line no-console
      console.error("daemon logs (tail):\n", tail);
      throw err;
    } finally {
      await daemon.close();
      await stopRelay();
    }
  }, 90000);

  test("updated client negotiates protected endpoint security through the relay", async () => {
    process.env.PASEO_PRIMARY_LAN_IP = "192.168.1.12";

    const { logger, lines } = createCapturingLogger();
    await startRelay();

    const daemon = await createTestPaseoDaemon({
      listen: "127.0.0.1",
      logger,
      relayEnabled: true,
      relayEndpoint: `127.0.0.1:${relayPort}`,
    });

    try {
      const offerUrl = await getPairingOfferUrl({
        paseoHome: daemon.paseoHome,
        relayEnabled: daemon.config.relayEnabled,
        relayEndpoint: daemon.config.relayEndpoint,
        relayPublicEndpoint: daemon.config.relayPublicEndpoint,
        appBaseUrl: daemon.config.appBaseUrl,
      });
      const { serverId, daemonPublicKeyB64 } = decodeOfferFromFragmentUrl(offerUrl);
      const client = await openUpdatedRelayClient({
        relayPort,
        serverId,
        daemonPublicKeyB64,
        clientId: "cid_relay_protected_client",
      });
      try {
        expect(client.channel.securityMode()).toBe("protected");
        expect(client.serverInfo.features?.relayProtectedSecurity).toBe(true);

        const pingPayload = JSON.stringify({ type: "ping" });
        const inboundBeforeRetry = client.wireInbound.length;
        client.retryHello();
        const outboundBeforePing = client.wireOutbound.length;
        await client.channel.send(pingPayload);
        const pong = await client.waitFor(
          (message) => (message as { type?: string }).type === "pong",
        );
        expect(pong).toEqual({ type: "pong" });
        // Handshake frames (e2ee_hello / e2ee_ready) are text; every protected
        // application JSON frame (hello, server_info, ping, pong) crosses as binary.
        expect(client.wireOutbound[0]?.isBinary).toBe(false);
        const readyText = client.wireInbound[0]?.text;
        if (readyText == null) throw new Error("Missing text relay handshake ready");
        expect(JSON.parse(readyText)).toMatchObject({ type: "e2ee_ready" });
        expect(client.wireInbound.slice(inboundBeforeRetry)).toContainEqual({
          isBinary: false,
          text: readyText,
        });
        const pingWire = client.wireOutbound[outboundBeforePing];
        expect(pingWire?.isBinary).toBe(true);
        expect(pingWire?.byteLength).toBe(client.channel.outboundWireByteLength(pingPayload));
        const applicationFrames = client.wireInbound.filter((frame) => frame.text !== readyText);
        expect(applicationFrames.length).toBeGreaterThanOrEqual(2);
        expect(applicationFrames.every((frame) => frame.isBinary)).toBe(true);
        await waitForCapturedLog(
          lines,
          (line) => line.includes('"securityMode":"protected"'),
          5_000,
        );
      } finally {
        client.close();
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("daemon logs (tail):\n", lines.slice(-50).join(""));
      throw err;
    } finally {
      await daemon.close();
      await stopRelay();
    }
  }, 90000);

  test("daemon defaults to requiring protected security: rejects a legacy relay client and admits an updated one", async () => {
    process.env.PASEO_PRIMARY_LAN_IP = "192.168.1.12";

    const { logger, lines } = createCapturingLogger();
    await startRelay();

    const daemon = await createTestPaseoDaemon({
      listen: "127.0.0.1",
      logger,
      relayEnabled: true,
      relayEndpoint: `127.0.0.1:${relayPort}`,
    });

    try {
      const offerUrl = await getPairingOfferUrl({
        paseoHome: daemon.paseoHome,
        relayEnabled: daemon.config.relayEnabled,
        relayEndpoint: daemon.config.relayEndpoint,
        relayPublicEndpoint: daemon.config.relayPublicEndpoint,
        relayRequireProtectedSecurity: daemon.config.relayRequireProtectedSecurity,
        appBaseUrl: daemon.config.appBaseUrl,
      });
      const offer = ConnectionOfferSchema.parse(
        JSON.parse(
          Buffer.from(
            offerUrl.slice(offerUrl.indexOf("#offer=") + "#offer=".length),
            "base64url",
          ).toString("utf8"),
        ),
      );
      expect(offer.minimumSecurityMode).toBe("protected");
      const { serverId, daemonPublicKeyB64 } = offer;

      // A client that only speaks the legacy construction is refused before admission.
      const legacyWs = new WebSocket(
        buildRelayWebSocketUrl({
          endpoint: `127.0.0.1:${relayPort}`,
          useTls: false,
          serverId,
          role: "client",
        }),
      );
      const legacyTransport: Transport = {
        send: (data) => legacyWs.send(data),
        close: (code?: number, reason?: string) => legacyWs.close(code, reason),
        onmessage: null,
        onclose: null,
        onerror: null,
      };
      legacyWs.on("message", (data, isBinary) => {
        const buffer = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer);
        legacyTransport.onmessage?.({
          data: isBinary
            ? buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)
            : buffer.toString("utf8"),
          isBinary,
        });
      });
      const legacyClosed = new Promise<{ code: number; reason: string }>((resolve) => {
        legacyWs.on("close", (code, reason) => resolve({ code, reason: reason.toString() }));
      });
      await once(legacyWs, "open");
      const legacyMessages: unknown[] = [];
      void createClientChannel(legacyTransport, daemonPublicKeyB64, {
        onmessage: (data) => legacyMessages.push(data),
      }).catch(() => undefined);
      const closed = await withTimeout(legacyClosed, 20_000, "legacy client close");
      // The daemon closes its side with 1008; the relay reports its own close code to
      // the client (the wrangler relay sends 1012 "Server disconnected"), so only the
      // daemon log carries the policy reason.
      expect(closed.code).not.toBe(1000);
      expect(legacyMessages).toEqual([]);
      await waitForCapturedLog(
        lines,
        (line) =>
          line.includes("relay_e2ee_handshake_rejected") &&
          line.includes("legacy endpoint security"),
      );

      // An updated client pinned by the offer is admitted in protected mode.
      const client = await openUpdatedRelayClient({
        relayPort,
        serverId,
        daemonPublicKeyB64,
        clientId: "cid_relay_protected_required",
        minimumMode: offer.minimumSecurityMode,
      });
      try {
        expect(client.channel.securityMode()).toBe("protected");
        expect(client.serverInfo.features?.relayProtectedSecurity).toBe(true);
      } finally {
        client.close();
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("daemon logs (tail):\n", lines.slice(-50).join(""));
      throw err;
    } finally {
      await daemon.close();
      await stopRelay();
    }
  }, 90000);

  // The Elixir relay rejects the invalid key itself, so the daemon never sees this hello.
  test.skipIf(usesExternalRelay)(
    "daemon closes a relay client that sends an unsupported handshake key",
    async () => {
      process.env.PASEO_PRIMARY_LAN_IP = "192.168.1.12";

      const { logger, lines } = createCapturingLogger();
      await startRelay({ useLocalRelay: true });

      const daemon = await createTestPaseoDaemon({
        listen: "127.0.0.1",
        logger,
        relayEnabled: true,
        relayEndpoint: `127.0.0.1:${relayPort}`,
        relayRequireProtectedSecurity: false,
      });

      try {
        const offerUrl = await getPairingOfferUrl({
          paseoHome: daemon.paseoHome,
          relayEnabled: daemon.config.relayEnabled,
          relayEndpoint: daemon.config.relayEndpoint,
          relayPublicEndpoint: daemon.config.relayPublicEndpoint,
          appBaseUrl: daemon.config.appBaseUrl,
        });
        const { serverId } = decodeOfferFromFragmentUrl(offerUrl);
        const ws = new WebSocket(
          buildRelayWebSocketUrl({
            endpoint: `127.0.0.1:${relayPort}`,
            useTls: false,
            serverId,
            role: "client",
          }),
        );

        let receivedServerInfo = false;
        const isRelayDataConnectedLog = (line: string) => line.includes("relay_data_connected");
        const outcome = await new Promise<
          { type: "closed"; code: number; reason: string } | { type: "errored"; error: Error }
        >((resolve, reject) => {
          const timeout = setTimeout(() => {
            ws.close();
            reject(new Error("timed out waiting for daemon to reject unsupported handshake key"));
          }, 20_000);

          ws.on("open", async () => {
            try {
              await waitForCapturedLog(lines, isRelayDataConnectedLog);
              ws.send(
                JSON.stringify({
                  type: "e2ee_hello",
                  key: exportPublicKey(new Uint8Array(32)),
                }),
              );
              ws.send(
                encodeCiphertext(
                  encrypt(
                    UNSUPPORTED_PEER_TRANSPORT_KEY,
                    JSON.stringify({
                      type: "hello",
                      clientId: "cid_relay_unsupported_key",
                      clientType: "cli",
                      protocolVersion: 1,
                    }),
                  ),
                ),
              );
            } catch (error) {
              clearTimeout(timeout);
              reject(error);
            }
          });

          ws.on("message", (data) => {
            try {
              const parsed = WSOutboundMessageSchema.parse(
                parseEncryptedJson(UNSUPPORTED_PEER_TRANSPORT_KEY, data.toString()),
              );
              if (
                parsed.type === "session" &&
                parsed.message.type === "status" &&
                parsed.message.payload?.status === "server_info"
              ) {
                receivedServerInfo = true;
                clearTimeout(timeout);
                reject(
                  new Error("daemon sent server_info after accepting an unsupported handshake key"),
                );
              }
            } catch {
              // Plaintext e2ee_ready cannot be decrypted and is irrelevant to this assertion.
            }
          });
          ws.on("close", (code, reason) => {
            clearTimeout(timeout);
            resolve({ type: "closed", code, reason: reason.toString() });
          });
          ws.on("error", (error) => {
            clearTimeout(timeout);
            resolve({ type: "errored", error });
          });
        });

        expect(receivedServerInfo).toBe(false);
        if (outcome.type === "closed") {
          expect(outcome.code).toBeGreaterThan(0);
        } else {
          expect(outcome.error).toBeInstanceOf(Error);
        }

        const isRejectedHandshakeLog = (line: string) =>
          line.includes("relay_e2ee_handshake_failed") && line.includes("Invalid peer public key");
        await waitForCapturedLog(lines, isRejectedHandshakeLog);
        expect(lines.some(isRejectedHandshakeLog)).toBe(true);
      } finally {
        await daemon.close();
        await stopRelay();
      }
    },
    90000,
  );

  test("daemon keeps relay socket open while idle (no handshake timeout loop)", async () => {
    process.env.PASEO_PRIMARY_LAN_IP = "192.168.1.12";

    const { logger, lines } = createCapturingLogger();
    await startRelay();

    const daemon = await createTestPaseoDaemon({
      listen: "127.0.0.1",
      logger,
      relayEnabled: true,
      relayEndpoint: `127.0.0.1:${relayPort}`,
      relayRequireProtectedSecurity: false,
    });

    try {
      const offerUrl = await getPairingOfferUrl({
        paseoHome: daemon.paseoHome,
        relayEnabled: daemon.config.relayEnabled,
        relayEndpoint: daemon.config.relayEndpoint,
        relayPublicEndpoint: daemon.config.relayPublicEndpoint,
        relayRequireProtectedSecurity: daemon.config.relayRequireProtectedSecurity,
        appBaseUrl: daemon.config.appBaseUrl,
      });
      const { serverId, daemonPublicKeyB64 } = decodeOfferFromFragmentUrl(offerUrl);

      // Previously, the daemon would time out waiting for `hello` and reconnect every ~10s.
      // Wait long enough to catch that regression.
      await new Promise((r) => setTimeout(r, 12_000));

      const handshakeFailures = lines.filter((line) =>
        line.includes("relay_e2ee_handshake_failed"),
      );
      expect(handshakeFailures.length).toBe(0);

      // Protocol pings (RFC 6455 control frames) are auto-answered at the Cloudflare edge
      // without waking the hibernated relay Durable Object. After 12s, the keepalive interval
      // (10s) must have fired at least once and received a pong. If this assertion fails, the
      // daemon may have regressed to app-level JSON pings (which wake the DO and cost CPU).
      const pongLines = lines.filter((l) => l.includes("relay_control_pong_received"));
      expect(pongLines.length).toBeGreaterThan(0);
      const staleLines = lines.filter((l) => l.includes("relay_control_stale_terminating"));
      expect(staleLines.length).toBe(0);
      // Guard against the dual-ping regression: if a JSON {type:"ping"} reaches the DO during
      // the idle window, the DO logs `legacy_json_ping_received`. The current daemon code must
      // not send JSON pings on the control socket — only protocol pings via socket.ping().
      const legacyPingLines = relayStdoutLines.filter((l) =>
        l.includes("legacy_json_ping_received"),
      );
      expect(legacyPingLines.length).toBe(0);

      const ws = new WebSocket(
        buildRelayWebSocketUrl({
          endpoint: `127.0.0.1:${relayPort}`,
          useTls: false,
          serverId,
          role: "client",
        }),
      );
      const stableClientId = `cid_test_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;

      const received = await new Promise<unknown>((resolve, reject) => {
        const timeout = setTimeout(() => {
          ws.close();
          reject(new Error("timed out waiting for pong"));
        }, 20000);

        const transport: Transport = {
          send: (data) => ws.send(data),
          close: (code?: number, reason?: string) => ws.close(code, reason),
          onmessage: null,
          onclose: null,
          onerror: null,
        };

        ws.on("message", (data, isBinary) => {
          transport.onmessage?.({
            data: isBinary
              ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
              : data.toString(),
            isBinary,
          });
        });
        ws.on("close", (code, reason) => {
          transport.onclose?.(code, reason.toString());
        });
        ws.on("error", (err) => {
          transport.onerror?.(err);
        });

        ws.on("open", async () => {
          try {
            let pingSent = false;
            let channelRef: Awaited<ReturnType<typeof createClientChannel>> | null = null;
            const channel = await createClientChannel(transport, daemonPublicKeyB64, {
              onmessage: (data) => {
                const payload = typeof data === "string" ? JSON.parse(data) : data;
                const wsMsg = WSOutboundMessageSchema.safeParse(payload);
                if (
                  wsMsg.success &&
                  wsMsg.data.type === "session" &&
                  wsMsg.data.message.type === "status" &&
                  wsMsg.data.message.payload?.status === "server_info"
                ) {
                  if (!pingSent && channelRef) {
                    pingSent = true;
                    void channelRef.send(JSON.stringify({ type: "ping" }));
                  }
                  return;
                }
                if (wsMsg.success && wsMsg.data.type === "pong") {
                  clearTimeout(timeout);
                  resolve(wsMsg.data);
                  ws.close();
                }
              },
              onerror: (err) => {
                clearTimeout(timeout);
                reject(err);
              },
            });
            channelRef = channel;
            await channel.send(
              JSON.stringify({
                type: "hello",
                clientId: stableClientId,
                clientType: "cli",
                protocolVersion: 1,
              }),
            );
          } catch (err) {
            clearTimeout(timeout);
            reject(err);
          }
        });
      });

      expect(received).toEqual({ type: "pong" });
    } catch (err) {
      const tail = lines.slice(-50).join("");
      // eslint-disable-next-line no-console
      console.error("daemon logs (tail):\n", tail);
      throw err;
    } finally {
      await daemon.close();
      await stopRelay();
    }
  }, 90000);

  test("daemon accepts a relay client that pipelines app hello after E2EE hello", async () => {
    process.env.PASEO_PRIMARY_LAN_IP = "192.168.1.12";

    const { logger, lines } = createCapturingLogger();
    await startRelay();

    const daemon = await createTestPaseoDaemon({
      listen: "127.0.0.1",
      logger,
      relayEnabled: true,
      relayEndpoint: `127.0.0.1:${relayPort}`,
      relayRequireProtectedSecurity: false,
    });

    try {
      const offerUrl = await getPairingOfferUrl({
        paseoHome: daemon.paseoHome,
        relayEnabled: daemon.config.relayEnabled,
        relayEndpoint: daemon.config.relayEndpoint,
        relayPublicEndpoint: daemon.config.relayPublicEndpoint,
        relayRequireProtectedSecurity: daemon.config.relayRequireProtectedSecurity,
        appBaseUrl: daemon.config.appBaseUrl,
      });
      const { serverId, daemonPublicKeyB64 } = decodeOfferFromFragmentUrl(offerUrl);
      const clientKeyPair = generateKeyPair();
      const sharedKey = deriveSharedKey(
        clientKeyPair.secretKey,
        importPublicKey(daemonPublicKeyB64),
      );

      const ws = new WebSocket(
        buildRelayWebSocketUrl({
          endpoint: `127.0.0.1:${relayPort}`,
          useTls: false,
          serverId,
          role: "client",
        }),
      );

      const received = await new Promise<unknown>((resolve, reject) => {
        const timeout = setTimeout(() => {
          ws.close();
          reject(new Error("timed out waiting for server_info"));
        }, 20000);

        const settleResolve = (value: unknown) => {
          clearTimeout(timeout);
          resolve(value);
          ws.close();
        };
        const settleReject = (reason: unknown) => {
          clearTimeout(timeout);
          reject(reason);
          ws.close();
        };

        ws.on("open", () => {
          ws.send(
            JSON.stringify({
              type: "e2ee_hello",
              key: exportPublicKey(clientKeyPair.publicKey),
            }),
          );
          ws.send(
            encodeCiphertext(
              encrypt(
                sharedKey,
                JSON.stringify({
                  type: "hello",
                  clientId: "cid_relay_pipelined_hello",
                  clientType: "cli",
                  protocolVersion: 1,
                }),
              ),
            ),
          );
        });

        ws.on("message", (data) => {
          try {
            const text = typeof data === "string" ? data : data.toString();
            const maybePlaintext = JSON.parse(text) as unknown;
            if (
              maybePlaintext &&
              typeof maybePlaintext === "object" &&
              "type" in maybePlaintext &&
              maybePlaintext.type === "e2ee_ready"
            ) {
              return;
            }
          } catch {
            // encrypted frame; parse below
          }

          try {
            const parsed = WSOutboundMessageSchema.parse(
              parseEncryptedJson(sharedKey, data.toString()),
            );
            if (
              parsed.type === "session" &&
              parsed.message.type === "status" &&
              parsed.message.payload?.status === "server_info"
            ) {
              settleResolve({
                type: parsed.type,
                message: {
                  type: parsed.message.type,
                  payload: { status: parsed.message.payload.status },
                },
              });
            }
          } catch (error) {
            settleReject(error);
          }
        });

        ws.on("close", (code, reason) => {
          settleReject(new Error(`relay client closed before server_info: ${code} ${reason}`));
        });
        ws.on("error", (err) => {
          settleReject(err);
        });
      });

      expect(received).toEqual({
        type: "session",
        message: {
          type: "status",
          payload: { status: "server_info" },
        },
      });
    } catch (err) {
      const tail = lines.slice(-50).join("");
      // eslint-disable-next-line no-console
      console.error("daemon logs (tail):\n", tail);
      throw err;
    } finally {
      await daemon.close();
      await stopRelay();
    }
  }, 90000);

  test("reads a workspace file over the E2EE relay session byte-for-byte", async () => {
    process.env.PASEO_PRIMARY_LAN_IP = "192.168.1.12";

    const { logger, lines } = createCapturingLogger();
    let daemon: Awaited<ReturnType<typeof createTestPaseoDaemon>> | null = null;
    let workspaceDir: string | null = null;
    const fileName = "rapport données.bin";
    const source = randomBytes(4 * FILE_EXPLORER_STREAM_CHUNK_BYTES + 123);
    let client: DaemonClient | null = null;

    try {
      await startRelay({ useLocalRelay: true });
      daemon = await createTestPaseoDaemon({
        listen: "127.0.0.1",
        logger,
        relayEnabled: true,
        relayEndpoint: `127.0.0.1:${relayPort}`,
      });
      workspaceDir = await mkdtemp(path.join(os.tmpdir(), "paseo-relay-download-"));
      await writeFile(path.join(workspaceDir, fileName), source);
      const offerUrl = await getPairingOfferUrl({
        paseoHome: daemon.paseoHome,
        relayEnabled: daemon.config.relayEnabled,
        relayEndpoint: daemon.config.relayEndpoint,
        relayPublicEndpoint: daemon.config.relayPublicEndpoint,
        appBaseUrl: daemon.config.appBaseUrl,
      });
      const { serverId, daemonPublicKeyB64 } = decodeOfferFromFragmentUrl(offerUrl);

      client = new DaemonClient({
        url: buildRelayWebSocketUrl({
          endpoint: `127.0.0.1:${relayPort}`,
          useTls: false,
          serverId,
          role: "client",
        }),
        clientType: "cli",
        connectTimeoutMs: 30_000,
        e2ee: { enabled: true, daemonPublicKeyB64 },
        reconnect: { enabled: false },
      });
      await client.connect();

      const result = await client.readFile(workspaceDir, fileName, undefined, undefined, 0);

      expect(result.size).toBe(source.byteLength);
      expect(result.bytes.byteLength).toBe(source.byteLength);
      expect(sha256(result.bytes)).toBe(sha256(source));
    } catch (err) {
      const tail = lines.slice(-50).join("");
      // eslint-disable-next-line no-console
      console.error("daemon logs (tail):\n", tail);
      throw err;
    } finally {
      await client?.close().catch(() => undefined);
      await daemon?.close();
      await stopRelay();
      if (workspaceDir) {
        await rm(workspaceDir, { recursive: true, force: true });
      }
    }
  }, 90000);
});

async function openConnectedHostTerminal(origin: HostClient, serverId: string, terminalId: string) {
  const routeId = await origin.openHostRoute(serverId, crypto.randomUUID());
  const messages: SessionOutboundMessage[] = [];
  let output = "";
  const detachBinary = origin.subscribeHostFrames((routed) => {
    if (routed.routeId !== routeId) return;
    const frame = decodeTerminalStreamFrame(routed.payload);
    if (frame?.opcode === TerminalStreamOpcode.Output)
      output += new TextDecoder().decode(frame.payload);
  });
  const detach = origin.subscribeRawMessages((message) => {
    if (message.type !== "hosts.route.frame" || message.payload.subscriptionId !== routeId) return;
    const frame = WSOutboundMessageSchema.parse(JSON.parse(message.payload.data));
    if (frame.type === "session") messages.push(frame.message);
  });
  const close = () => {
    detach();
    detachBinary();
    origin.closeHostRoute(routeId);
  };
  try {
    origin.sendHostFrame(
      routeId,
      JSON.stringify({
        type: "hello",
        clientId: "relay-binary",
        clientType: "cli",
        protocolVersion: 1,
      }),
    );
    await expect
      .poll(() =>
        messages.some(
          (message) => message.type === "status" && message.payload.status === "server_info",
        ),
      )
      .toBe(true);
    origin.sendHostFrame(
      routeId,
      JSON.stringify({
        type: "session",
        message: { type: "subscribe_terminal_request", terminalId, requestId: "binary" },
      }),
    );
    await expect
      .poll(() => messages.some((message) => message.type === "subscribe_terminal_response"))
      .toBe(true);
    const response = messages.find((message) => message.type === "subscribe_terminal_response");
    if (response?.type !== "subscribe_terminal_response" || response.payload.slot == null)
      throw new Error("Missing binary stream slot");
    const slot = response.payload.slot;
    return {
      close,
      output: () => output,
      write: (payload: string) =>
        origin.sendHostFrame(
          routeId,
          encodeTerminalStreamFrame({ opcode: TerminalStreamOpcode.Input, slot, payload }),
        ),
    };
  } catch (error) {
    close();
    throw error;
  }
}

async function relayWire(relayPort: number) {
  const sockets = new Set<net.Socket>();
  let connections = 0;
  let active = 0;
  const server = net.createServer((source) => {
    const target = net.connect(relayPort, "127.0.0.1");
    sockets.add(source);
    sockets.add(target);
    let counted = false;
    target.on("connect", () => {
      counted = true;
      connections++;
      active++;
    });
    target.on("error", () => source.destroy());
    source.on("error", () => target.destroy());
    target.on("close", () => {
      if (counted) active--;
      sockets.delete(target);
      source.destroy();
    });
    source.on("close", () => {
      sockets.delete(source);
      target.destroy();
    });
    source.pipe(target);
    target.pipe(source);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing relay wire port");
  return {
    port: address.port,
    connections: () => connections,
    active: () => active,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
