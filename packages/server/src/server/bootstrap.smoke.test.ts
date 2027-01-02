import { hash } from "bcryptjs";
import { resolveDaemonVersion } from "./daemon-version.js";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import type { ChildProcess } from "node:child_process";
import type { Options, Query } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeAgentClient } from "./agent/providers/claude/agent.js";
import http from "node:http";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import path from "node:path";
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import pino from "pino";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { WebSocket } from "ws";

import { createPaseoDaemon, parseListenString, type PaseoDaemonConfig } from "./bootstrap.js";
import { BuiltinPluginLoader } from "./plugins/builtin/index.js";
import { loadConfig } from "./config.js";
import {
  FileBackedProjectRegistry,
  createPersistedProjectRecord,
  createPersistedWorkspaceRecord,
} from "./workspace-registry.js";
import { parseStoredAgentRecord, type StoredAgentRecord } from "./agent/agent-storage.js";
import { readAllHomeAgentRecords, withHomeAgentStorage } from "./test-utils/agent-storage.js";
import { ensureAgentLoaded, loadAgentHistory } from "./agent/agent-loading.js";
import { AgentManagerShuttingDownError } from "./agent/agent-manager.js";
import { generateLocalPairingOffer } from "./pairing-offer.js";
import { ownerRequest } from "./test-utils/owner-request.js";
import { createSpeechService, type SpeechService } from "./speech/speech-runtime.js";
import { gate } from "./test-utils/gate.js";
import { createTestPaseoDaemon } from "./test-utils/paseo-daemon.js";
import { createTestAgentClient, createTestAgentClients } from "./test-utils/fake-agent-client.js";
import { DaemonClient } from "./test-utils/daemon-client.js";
import { isPlatform } from "../test-utils/platform.js";
import { buildServiceTunnelExposureId } from "./tunnels/index.js";
import { findFreePort } from "./workspace-service-port-allocator.js";
import * as spawnUtils from "../utils/spawn.js";
import {
  configureGitProcessPolicy,
  snapshotGitCommandRuntimeMetrics,
} from "../utils/run-git-command.js";
import { DEFAULT_GIT_PROCESS_POLICY } from "../utils/git-process-scheduler.js";
import {
  type HubEnrollment,
  type HubEnrollmentResult,
  type HubRelationshipRemote,
  type HubRevocation,
  type HubSocketConnection,
  type HubSocketCredentials,
  type HubSocketEvents,
} from "./hub/relationship-remote.js";

interface HeldAgentClose {
  started: Promise<void>;
  arm(): void;
  closeSession(): Promise<void>;
  finish(): void;
}

interface BlockedDaemonShutdown {
  probeReconnect(): Promise<WebSocketProbeResult>;
  tryCreateAgent(): Promise<"created" | "rejected">;
  finish(): Promise<void>;
}

type WebSocketProbeResult =
  | { status: "connected" }
  | { status: "rejected"; statusCode: number | null };

function listenOn(server: NetServer, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

/**
 * Listens on ::1 at a port nothing holds on 127.0.0.1. The daemon probes 127.0.0.1 first, so
 * another test listening there on the same port would be picked instead. The port sits below the
 * ephemeral range, where other tests' port 0 listeners never land.
 */
async function listenOnIpv6LoopbackOnly(): Promise<{ server: NetServer; port: number }> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const port = 20_000 + Math.floor(Math.random() * 12_000);
    const ipv4 = createNetServer();
    try {
      await listenOn(ipv4, port, "127.0.0.1");
    } catch {
      continue;
    }
    await new Promise<void>((resolve) => ipv4.close(() => resolve()));
    const server = createNetServer((socket) => socket.destroy());
    try {
      await listenOn(server, port, "::1");
      return { server, port };
    } catch {
      server.close();
    }
  }
  throw new Error("No port is free on both loopback addresses");
}

/** Leaves a Hub enrollment for startup to finish. The Hub replies once `answered` resolves. */
async function leavePendingHubEnrollment(
  paseoHome: string,
  answered: () => Promise<void>,
): Promise<HubRelationshipRemote> {
  await mkdir(paseoHome, { recursive: true });
  await writeFile(
    path.join(paseoHome, "hub-relationship.json"),
    `${JSON.stringify({
      version: 1,
      state: "pending",
      relationship: {
        daemonId: "daemon-pending-enrollment",
        idempotencyKey: "enrollment-pending",
        hubOrigin: "https://hub.test",
        createdAt: "2026-07-31T00:00:00.000Z",
        scopes: ["hub.execution.*"],
      },
      credential: { secret: "credential" },
      enrollment: { token: "enrollment-token" },
      identity: { serverId: "server-pending-enrollment", daemonPublicKey: "public-key" },
    })}\n`,
    "utf-8",
  );
  return {
    async enroll(input: HubEnrollment): Promise<HubEnrollmentResult> {
      await answered();
      return {
        daemonId: input.daemonId,
        permissions: input.permissions,
        webSocketUrl: "wss://hub.test/daemon",
      };
    },
    async updatePermissions(input) {
      return { permissions: input.permissions };
    },
    async revoke(_input: HubRevocation): Promise<void> {},
    openSocket(_input: HubSocketCredentials, _events: HubSocketEvents): HubSocketConnection {
      return { close: () => undefined };
    },
  };
}

/** Speech starts last, so this fails a startup that has already done everything else. */
function speechFailingToStart(): SpeechService {
  return {
    ...createSpeechService({ logger: pino({ level: "silent" }) }),
    start: () => {
      throw new Error("speech failed to start");
    },
  };
}

describe("paseo daemon bootstrap", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("switches Tailscale live and requires confirmation from the extra listener", async () => {
    let tailscaleAddress: string | null = null;
    const daemon = await createTestPaseoDaemon({
      relayEnabled: false,
      getTailscaleNetwork: () => ({
        addresses: tailscaleAddress ? [tailscaleAddress] : [],
        otherAddresses: new Set(),
      }),
    });
    const local = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    const address = `127.0.0.2:${daemon.port}`;
    const remote = new DaemonClient({ url: `ws://${address}/ws` });

    try {
      const configPath = path.join(daemon.paseoHome, "config.json");
      await writeFile(
        configPath,
        JSON.stringify({ version: 1, daemon: { listen: daemon.config.listen } }),
      );
      await local.connect();
      expect(local.getLastServerInfoMessage()?.features?.tailscale).toBe(true);
      const initial = await local.getDaemonStatus();
      expect(initial.tailscale?.state).toBe("unavailable");

      tailscaleAddress = "127.0.0.2";
      expect((await local.getDaemonStatus()).tailscale?.state).toBe("off");
      expect(await local.setTailscaleEnabled(true)).toMatchObject({
        tailscale: { address, state: "on" },
        extraListeners: [{ address, state: "listening" }],
      });
      expect(JSON.parse(await readFile(configPath, "utf8")).daemon.listen).toBe(
        `${daemon.config.listen},${address}`,
      );

      await remote.connect();
      expect(remote.getLastServerInfoMessage()?.serverId).toBe(initial.serverId);
      const [mainStatus, tailscaleStatus] = await Promise.all([
        local.getDaemonStatus({ includeProviders: false }),
        remote.getDaemonStatus({ includeProviders: false }),
      ]);
      expect([mainStatus.tailscale, tailscaleStatus.tailscale]).toMatchObject([
        { address, state: "on", disconnectsCurrentConnection: false },
        { address, state: "on", disconnectsCurrentConnection: true },
      ]);
      expect(await remote.setTailscaleEnabled(false)).toMatchObject({
        confirmationRequired: true,
        tailscale: tailscaleStatus.tailscale,
      });
      expect(await local.setTailscaleEnabled(true)).toMatchObject({
        confirmationRequired: false,
        tailscale: mainStatus.tailscale,
      });
      expect(await remote.setTailscaleEnabled(false, true)).toMatchObject({
        confirmationRequired: false,
        tailscale: { state: "off", disconnectsCurrentConnection: false },
      });
      await expect.poll(() => remote.isConnected).toBe(false);

      expect(JSON.parse(await readFile(configPath, "utf8")).daemon.listen).toBe(
        daemon.config.listen,
      );
      expect(await local.getDaemonStatus()).toMatchObject({
        pid: initial.pid,
        listen: initial.listen,
        tailscale: { state: "off" },
        extraListeners: [],
      });
    } finally {
      await Promise.all([remote.close(), local.close()]);
      await daemon.close();
    }
  });

  test.each([
    { condition: "the interface goes away", nextAddress: null, nextState: "unavailable" },
    { condition: "the interface gets a new IP", nextAddress: "100.127.255.253", nextState: "off" },
  ])(
    "turns off a saved Tailscale listener after $condition",
    async ({ nextAddress, nextState }) => {
      let tailscaleAddress: string | null = "100.127.255.254";
      const daemon = await createTestPaseoDaemon({
        relayEnabled: false,
        getTailscaleNetwork: () => ({
          addresses: tailscaleAddress ? [tailscaleAddress] : [],
          otherAddresses: new Set(),
        }),
      });
      const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
      const configPath = path.join(daemon.paseoHome, "config.json");
      const originalAddress = `100.127.255.254:${daemon.port}`;
      const unrelatedAddress = `127.0.0.3:${daemon.port}`;
      const originalListen = `${daemon.config.listen},${unrelatedAddress}`;
      const readListen = async () => JSON.parse(await readFile(configPath, "utf8")).daemon.listen;

      try {
        await writeFile(
          configPath,
          JSON.stringify({ version: 1, daemon: { listen: originalListen } }),
        );
        await client.connect();
        await client.reloadDaemonConfig();
        await client.setTailscaleEnabled(true);
        expect(await readListen()).toBe(`${originalListen},${originalAddress}`);

        tailscaleAddress = nextAddress;
        expect((await client.getDaemonStatus()).tailscale).toMatchObject({
          address: originalAddress,
          state: "waiting",
        });
        expect(await client.setTailscaleEnabled(false)).toMatchObject({
          tailscale: { address: null, state: nextState },
          extraListeners: [{ address: unrelatedAddress }],
        });
        expect(await readListen()).toBe(originalListen);
      } finally {
        await client.close();
        await daemon.close();
      }
    },
  );

  test("re-probes a waiting Tailscale listener immediately on getDaemonStatus", async () => {
    const blocker = createNetServer().listen(0, "127.0.0.2");
    await once(blocker, "listening");
    const bound = blocker.address();
    if (!bound || typeof bound === "string") throw new Error("Expected TCP");
    const address = `127.0.0.2:${bound.port}`;
    const daemon = await createTestPaseoDaemon({
      relayEnabled: false,
      listenPort: bound.port,
      getTailscaleNetwork: () => ({ addresses: ["127.0.0.2"], otherAddresses: new Set() }),
    });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });

    try {
      const configPath = path.join(daemon.paseoHome, "config.json");
      await writeFile(
        configPath,
        JSON.stringify({ version: 1, daemon: { listen: daemon.config.listen } }),
      );
      await client.connect();
      expect(await client.setTailscaleEnabled(true)).toMatchObject({
        tailscale: { address, state: "waiting" },
        extraListeners: [{ address, state: "waiting" }],
      });

      await new Promise<void>((resolve) => blocker.close(() => resolve()));
      expect(await client.getDaemonStatus({ includeProviders: false })).toMatchObject({
        tailscale: { address, state: "on" },
        extraListeners: [{ address, state: "listening" }],
      });
      expect((await fetch(`http://${address}/api/health`)).ok).toBe(true);
    } finally {
      await client.close();
      await daemon.close();
      blocker.close();
    }
  });

  test("keeps Tailscale on its original port across a main port change", async () => {
    const tailscaleIp = "127.0.0.2";
    const carrierNatIp = "100.127.255.254";
    const dependencies = {
      getTailscaleNetwork: () => ({
        addresses: [tailscaleIp],
        otherAddresses: new Set([carrierNatIp]),
      }),
    };
    const original = await createTestPaseoDaemon({ ...dependencies, cleanup: false });
    const oldAddress = `${tailscaleIp}:${original.port}`;
    const first = new DaemonClient({ url: `ws://127.0.0.1:${original.port}/ws` });
    const configPath = path.join(original.paseoHome, "config.json");
    const persist = (listen: string) =>
      writeFile(configPath, JSON.stringify({ version: 1, daemon: { listen } }));
    const readListen = async () => JSON.parse(await readFile(configPath, "utf8")).daemon.listen;
    let restarted: Awaited<ReturnType<typeof createPaseoDaemon>> | undefined;
    let local: DaemonClient | undefined;
    let remote: DaemonClient | undefined;
    try {
      await first.connect();
      await first.setTailscaleEnabled(true);
      const [, savedExtra] = (await readListen()).split(",");
      expect(savedExtra).toBe(oldAddress);

      const newPort = await findFreePort();
      const newMain = `127.0.0.1:${newPort}`;
      await persist(`${newMain},${savedExtra}`);
      await first.close();
      await original.close();
      restarted = await createPaseoDaemon(
        { ...original.config, listen: loadConfig(original.paseoHome, { env: {} }).listen },
        pino({ level: "silent" }),
        {
          ...dependencies,
          builtinPlugins: new BuiltinPluginLoader(undefined, []),
          lazyTerminalWorker: true,
        },
      );
      await restarted.start();

      local = new DaemonClient({ url: `ws://${newMain}/ws` });
      remote = new DaemonClient({ url: `ws://${oldAddress}/ws` });
      await Promise.all([local.connect(), remote.connect()]);
      expect((await local.getDaemonStatus()).tailscale).toMatchObject({
        state: "on",
        address: oldAddress,
      });
      expect(await local.setTailscaleEnabled(true)).toMatchObject({
        extraListeners: [{ address: oldAddress, state: "listening" }],
      });
      expect(await readListen()).toBe(`${newMain},${oldAddress}`);

      const anotherTailscale = `${tailscaleIp}:${newPort}`;
      const carrierNat = `${carrierNatIp}:${original.port}`;
      await persist(`${newMain},${oldAddress},${carrierNat},${anotherTailscale}`);
      await local.reloadDaemonConfig();
      expect((await fetch(`http://${anotherTailscale}/api/health`)).ok).toBe(true);
      expect((await local.getDaemonStatus()).tailscale?.address).toBe(oldAddress);
      expect(await remote.setTailscaleEnabled(false)).toMatchObject({
        confirmationRequired: true,
        tailscale: { state: "on", address: oldAddress },
      });
      expect(await remote.setTailscaleEnabled(false, true)).toMatchObject({
        confirmationRequired: false,
        tailscale: { state: "off" },
        extraListeners: [{ address: carrierNat }],
      });
      await expect.poll(() => remote.isConnected).toBe(false);
      await expect(fetch(`http://${anotherTailscale}/api/health`)).rejects.toThrow();
      expect(await readListen()).toBe(`${newMain},${carrierNat}`);
    } finally {
      await Promise.all([first.close(), local?.close(), remote?.close()]);
      if (restarted) await restarted.stop();
      else await original.close();
      await Promise.all([
        rm(path.dirname(original.paseoHome), { recursive: true, force: true }),
        rm(original.workDir, { recursive: true, force: true }),
      ]);
    }
  });

  test("reload changes only the extra TCP listeners without replacing the main endpoint", async () => {
    const daemon = await createTestPaseoDaemon({ relayEnabled: false, hostnames: [] });
    const local = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    const address = `127.0.0.2:${daemon.port}`;
    const configPath = path.join(daemon.paseoHome, "config.json");
    try {
      await local.connect();
      const persist = (listen: string) =>
        writeFile(
          configPath,
          JSON.stringify({ version: 1, daemon: { listen, relay: { enabled: false } } }),
        );
      await persist(`${daemon.config.listen},${address}`);
      expect(await local.reloadDaemonConfig()).toMatchObject({
        appliedPaths: expect.arrayContaining(["daemon.listen"]),
        restartRequiredPaths: [],
      });
      expect((await fetch(`http://${address}/api/health`)).ok).toBe(true);
      const rejectedHost = await new Promise<number | undefined>((resolve, reject) => {
        const request = http.get(
          `http://${address}/api/health`,
          { headers: { host: "unlisted.example.test" } },
          (response) => {
            response.resume();
            resolve(response.statusCode);
          },
        );
        request.on("error", reject);
      });
      expect(rejectedHost).toBe(403);

      await persist("127.0.0.3:0");
      expect(await local.reloadDaemonConfig()).toMatchObject({
        appliedPaths: expect.arrayContaining(["daemon.listen"]),
        restartRequiredPaths: ["daemon.listen"],
      });
      expect((await local.getDaemonStatus()).listen).toBe(`127.0.0.1:${daemon.port}`);
      await expect(fetch(`http://${address}/api/health`)).rejects.toThrow();
    } finally {
      await local.close();
      await daemon.close();
    }
  });

  test("switching Tailscale preserves unrelated live listeners and pending listen edits", async () => {
    const carrierNatIp = "100.127.255.254";
    const daemon = await createTestPaseoDaemon({
      relayEnabled: false,
      getTailscaleNetwork: () => ({
        addresses: ["127.0.0.2"],
        otherAddresses: new Set([carrierNatIp]),
      }),
    });
    const tailscale = `127.0.0.2:${daemon.port}`;
    const live = `127.0.0.3:${daemon.port}`;
    const pending = `127.0.0.4:${daemon.port}`;
    const carrierNat = `${carrierNatIp}:${daemon.port}`;
    const local = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    const other = new DaemonClient({ url: `ws://${live}/ws` });
    const configPath = path.join(daemon.paseoHome, "config.json");
    const persist = (listen: string) =>
      writeFile(configPath, JSON.stringify({ version: 1, daemon: { listen } }));
    try {
      await local.connect();
      await persist(`${daemon.config.listen},${live},${carrierNat}`);
      await local.reloadDaemonConfig();
      await other.connect();

      // Leave another addition and removal pending in config.json across both toggles.
      await persist(`${daemon.config.listen},${carrierNat},${pending}`);
      expect(await local.setTailscaleEnabled(true)).toMatchObject({
        extraListeners: [{ address: live }, { address: carrierNat }, { address: tailscale }],
      });
      expect(JSON.parse(await readFile(configPath, "utf8")).daemon.listen).toBe(
        `${daemon.config.listen},${carrierNat},${pending},${tailscale}`,
      );

      expect(await other.setTailscaleEnabled(false)).toMatchObject({
        confirmationRequired: false,
        extraListeners: [{ address: live }, { address: carrierNat }],
      });
      expect((await other.getDaemonStatus({ includeProviders: false })).tailscale?.state).toBe(
        "off",
      );
      expect(JSON.parse(await readFile(configPath, "utf8")).daemon.listen).toBe(
        `${daemon.config.listen},${carrierNat},${pending}`,
      );
    } finally {
      await Promise.all([other.close(), local.close()]);
      await daemon.close();
    }
  });

  test("starts and serves health endpoint", async () => {
    const daemonHandle = await createTestPaseoDaemon({
      openai: { stt: { apiKey: "test-openai-api-key" }, tts: { apiKey: "test-openai-api-key" } },
      speech: {
        providers: {
          dictationStt: { provider: "openai", explicit: true },
          voiceStt: { provider: "openai", explicit: true },
          voiceTts: { provider: "openai", explicit: true },
        },
      },
    });
    try {
      const response = await fetch(`http://127.0.0.1:${daemonHandle.port}/api/health`, {
        headers: daemonHandle.agentMcpAuthHeader
          ? { Authorization: daemonHandle.agentMcpAuthHeader }
          : undefined,
      });
      expect(response.ok).toBe(true);
      const payload = await response.json();
      expect(payload.status).toBe("ok");
      expect(typeof payload.timestamp).toBe("string");
    } finally {
      await daemonHandle.close();
    }
  });

  test("does not serve files from a /public static directory", async () => {
    const daemonHandle = await createTestPaseoDaemon();
    try {
      await writeFile(path.join(daemonHandle.workDir, "asset.txt"), "static asset", "utf8");

      const response = await fetch(`http://127.0.0.1:${daemonHandle.port}/public/asset.txt`);

      expect(response.status).toBe(404);
    } finally {
      await daemonHandle.close();
    }
  });

  test("reads and appends plugin items after a restart without loading the agent", async () => {
    const paseoHomeRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-timeline-restart-"));
    const paseoHome = path.join(paseoHomeRoot, ".paseo");
    const obsoleteTimelineDirectory = path.join(paseoHome, "agent-timelines");
    const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-timeline-agent-"));
    await mkdir(obsoleteTimelineDirectory, { recursive: true });
    await writeFile(path.join(obsoleteTimelineDirectory, "obsolete.json"), "{}\n", "utf-8");
    try {
      const first = await createTestPaseoDaemon({ paseoHomeRoot, cleanup: false });
      let agentId: string;
      try {
        await expect(access(obsoleteTimelineDirectory)).rejects.toMatchObject({ code: "ENOENT" });
        const agent = await first.daemon.agentManager.createAgent(
          { provider: "codex", cwd: agentCwd },
          undefined,
          { workspaceId: undefined },
        );
        agentId = agent.id;
        await first.daemon.agentManager.appendTimelineItem(agent.id, {
          type: "assistant_message",
          text: "kept across the restart",
        });
        await first.daemon.agentManager.flush();
      } finally {
        await first.close();
      }
      await access(path.join(paseoHome, "paseo.db"));

      const second = await createTestPaseoDaemon({ paseoHomeRoot, cleanup: false });
      try {
        const { agentManager, agentStorage } = second.daemon;
        const source = await loadAgentHistory(agentId, {
          agentManager,
          agentStorage,
          logger: pino({ level: "silent" }),
          purpose: "history",
        });
        expect(source.kind).toBe("stored");
        const report = {
          type: "plugin",
          id: "report-1",
          pluginId: "example",
          kind: "report",
          version: 1,
          data: { status: "completed" },
        } as const;
        const { seq } = await agentManager.appendTimelineItem(agentId, report);
        const page = await agentManager.fetchTimeline(agentId, { direction: "tail" });
        expect(page.rows.map((row) => row.item)).toContainEqual({
          type: "assistant_message",
          text: "kept across the restart",
        });
        expect(page.rows.find((row) => row.seq === seq)?.item).toEqual(report);
        expect(agentManager.getAgent(agentId)).toBeNull();
        await expect(agentManager.appendTimelineItem(randomUUID(), report)).rejects.toThrow(
          "Unknown agent",
        );
        await agentManager.archiveAgent(agentId);
        await expect(agentManager.appendTimelineItem(agentId, report)).rejects.toThrow(
          "Unknown agent",
        );
      } finally {
        await second.close();
      }
    } finally {
      // Windows can hold a closed daemon's directory handles briefly, as in `removeDirs`.
      const retry = { recursive: true, force: true, maxRetries: 3, retryDelay: 100 };
      await Promise.all([rm(paseoHomeRoot, retry), rm(agentCwd, retry)]);
    }
  });

  test("reload applies live HTTP, MCP, Git, provider, relay, and app policies", async () => {
    const paseoHomeRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-config-reload-runtime-"));
    const paseoHome = path.join(paseoHomeRoot, ".paseo");
    const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-config-reload-agent-"));
    await mkdir(paseoHome, { recursive: true });
    const configPath = path.join(paseoHome, "config.json");
    const initialPersisted = {
      version: 1 as const,
      daemon: {
        listen: "127.0.0.1:0",
        hostnames: ["127.0.0.1", "before.example.test"],
        cors: { allowedOrigins: ["https://before.example.test"] },
        trustedProxies: [],
        mcp: { enabled: true, injectIntoAgents: false },
        git: { maxProcessesPerSecond: 64, maxProcessConcurrency: 8 },
        relay: {
          enabled: false,
          endpoint: "127.0.0.1:9",
          publicEndpoint: "127.0.0.1:9",
          useTls: false,
          publicUseTls: false,
        },
      },
      app: { baseUrl: "https://before.example.test" },
    };
    await writeFile(configPath, `${JSON.stringify(initialPersisted, null, 2)}\n`, "utf-8");
    const config = loadConfig(paseoHome, { env: {} });
    config.agentClients = createTestAgentClients();
    config.agentStoragePath = path.join(paseoHome, "agents");
    config.isDev = true;
    config.speech = {
      providers: {
        dictationStt: { provider: "local", explicit: true, enabled: false },
        voiceTurnDetection: { provider: "local", explicit: true, enabled: false },
        voiceStt: { provider: "local", explicit: true, enabled: false },
        voiceTts: { provider: "local", explicit: true, enabled: false },
      },
    };
    const daemon = await createPaseoDaemon(config, pino({ level: "silent" }), {
      builtinPlugins: new BuiltinPluginLoader(undefined, []),
      lazyTerminalWorker: true,
    });
    let client: DaemonClient | null = null;

    try {
      await daemon.start();
      const target = daemon.getListenTarget();
      if (!target || target.type !== "tcp") throw new Error("Expected a TCP listener");
      client = new DaemonClient({
        url: `ws://127.0.0.1:${target.port}/ws`,
        appVersion: "0.4.0",
      });
      await client.connect();

      expect(
        (await httpGetWithHost(target.port, "before.example.test", "/api/health")).status,
      ).toBe(200);
      expect((await httpGetWithHost(target.port, "after.example.test", "/api/health")).status).toBe(
        403,
      );
      const beforeCors = await fetch(`http://127.0.0.1:${target.port}/api/health`, {
        headers: { Origin: "https://before.example.test" },
      });
      expect(beforeCors.headers.get("access-control-allow-origin")).toBe(
        "https://before.example.test",
      );
      const localRequest = ownerRequest(daemon.getOwnerEndpoint()!);
      const beforeMcp = await fetch(`http://127.0.0.1:${target.port}/_internal/mcp/agents`, {
        method: "POST",
        ...localRequest,
      });
      // Any answer from the agent MCP handler proves the route is live; the handler
      // rejects a body-less POST as an unsupported media type.
      expect(beforeMcp.status).toBe(415);

      const reloadedPersisted = {
        ...initialPersisted,
        daemon: {
          ...initialPersisted.daemon,
          hostnames: ["127.0.0.1", "after.example.test"],
          cors: { allowedOrigins: ["https://after.example.test"] },
          trustedProxies: true as const,
          mcp: { enabled: false, injectIntoAgents: false },
          git: { maxProcessesPerSecond: 5, maxProcessConcurrency: 1 },
          relay: { ...initialPersisted.daemon.relay, enabled: true },
        },
        app: { baseUrl: "https://after.example.test" },
        agents: {
          catalogRefreshTimeoutMs: 5_000,
          providers: { codex: { enabled: false } },
        },
      };
      await writeFile(configPath, `${JSON.stringify(reloadedPersisted, null, 2)}\n`, "utf-8");

      const result = await client.reloadDaemonConfig("runtime-policies");

      expect(result).toEqual({
        requestId: "runtime-policies",
        appliedPaths: [
          "agents.catalogRefreshTimeoutMs",
          "agents.providers",
          "app.baseUrl",
          "daemon.cors.allowedOrigins",
          "daemon.git.maxProcessConcurrency",
          "daemon.git.maxProcessesPerSecond",
          "daemon.hostnames",
          "daemon.mcp.enabled",
          "daemon.relay.enabled",
          "daemon.trustedProxies",
        ],
        restartRequiredPaths: [],
        overrideControlledPaths: [],
      });
      expect(
        (await httpGetWithHost(target.port, "before.example.test", "/api/health")).status,
      ).toBe(403);
      expect((await httpGetWithHost(target.port, "after.example.test", "/api/health")).status).toBe(
        200,
      );
      const afterCors = await fetch(`http://127.0.0.1:${target.port}/api/health`, {
        headers: { Origin: "https://after.example.test" },
      });
      expect(afterCors.headers.get("access-control-allow-origin")).toBe(
        "https://after.example.test",
      );
      await expect(
        probeWebSocketConnection(`ws://127.0.0.1:${target.port}/ws`, {
          host: "after.example.test",
          origin: "https://after.example.test",
        }),
      ).resolves.toEqual({ status: "connected" });
      await expect(
        probeWebSocketConnection(`ws://127.0.0.1:${target.port}/ws`, {
          host: "after.example.test",
          origin: "https://before.example.test",
        }),
      ).resolves.toEqual({ status: "rejected", statusCode: 403 });
      expect(
        (
          await fetch(`http://127.0.0.1:${target.port}/_internal/mcp/agents`, {
            method: "POST",
            ...localRequest,
          })
        ).status,
      ).toBe(404);
      expect(snapshotGitCommandRuntimeMetrics()).toMatchObject({
        concurrencyLimit: 1,
        maxProcessesPerSecond: 5,
      });
      await expect(
        daemon.agentManager.createAgent({ provider: "codex", cwd: agentCwd }, undefined, {
          workspaceId: undefined,
        }),
      ).rejects.toThrow(/disabled/i);
      expect((await client.getDaemonStatus()).relay?.enabled).toBe(true);
      expect((await client.getDaemonPairingOffer()).url).toContain(
        "https://after.example.test/#offer=",
      );
    } finally {
      configureGitProcessPolicy(DEFAULT_GIT_PROCESS_POLICY);
      await client?.close().catch(() => undefined);
      await daemon.stop().catch(() => undefined);
      await Promise.all([
        rm(paseoHomeRoot, { recursive: true, force: true }),
        rm(agentCwd, { recursive: true, force: true }),
      ]);
    }
  });

  function httpGetWithHost(
    port: number,
    host: string,
    requestPath: string,
    headers: Record<string, string> = {},
  ): Promise<Response> {
    return new Promise((resolve, reject) => {
      const req = http.get(
        { hostname: "127.0.0.1", port, path: requestPath, headers: { host, ...headers } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            resolve(
              new Response(Buffer.concat(chunks), {
                status: res.statusCode ?? 0,
                headers: res.headers as HeadersInit,
              }),
            );
          });
        },
      );
      req.on("error", reject);
    });
  }

  test("logs a startup deprecation warning when daemon.serviceProxy is configured and boots cleanly", async () => {
    const paseoHomeRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-service-proxy-deprecated-"));
    const paseoHome = path.join(paseoHomeRoot, ".paseo");
    await mkdir(paseoHome, { recursive: true });
    await writeFile(
      path.join(paseoHome, "config.json"),
      JSON.stringify({
        version: 1,
        daemon: {
          listen: "127.0.0.1:0",
          relay: { enabled: false },
          serviceProxy: {
            enabled: true,
            listen: "127.0.0.1:9999",
            publicBaseUrl: "https://services.example.com",
          },
        },
      }),
      "utf-8",
    );

    const logLines: string[] = [];
    const logger = pino(
      { level: "warn" },
      {
        write: (line: string) => {
          logLines.push(line);
        },
      },
    );
    const config = loadConfig(paseoHome, { env: {} });
    config.agentClients = createTestAgentClients();
    config.agentStoragePath = path.join(paseoHome, "agents");
    config.speech = {
      providers: {
        dictationStt: { provider: "local", explicit: true, enabled: false },
        voiceTurnDetection: { provider: "local", explicit: true, enabled: false },
        voiceStt: { provider: "local", explicit: true, enabled: false },
        voiceTts: { provider: "local", explicit: true, enabled: false },
      },
    };
    const daemon = await createPaseoDaemon(config, logger, {
      builtinPlugins: new BuiltinPluginLoader(undefined, []),
      lazyTerminalWorker: true,
    });
    try {
      await daemon.start();
      const target = daemon.getListenTarget();
      if (!target || target.type !== "tcp") throw new Error("Expected TCP listener");
      const health = await fetch(`http://127.0.0.1:${target.port}/api/health`);
      expect(health.status).toBe(200);
      expect(
        logLines.some((line) =>
          line.includes("`daemon.serviceProxy` was removed in favor of tunnel providers"),
        ),
      ).toBe(true);
    } finally {
      await daemon.stop().catch(() => undefined);
      await rm(paseoHomeRoot, { recursive: true, force: true });
    }
  });

  test("pushes live script_status_update on workspace service tunnel transitions and closes tunnels on archive", async () => {
    const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "paseo-service-tunnel-ws-"));
    await writeFile(
      path.join(workspaceDir, "paseo.json"),
      JSON.stringify({
        scripts: {
          web: { type: "service", command: "npm run dev", port: 4123 },
        },
      }),
      "utf-8",
    );

    const daemonHandle = await createTestPaseoDaemon();
    const client = new DaemonClient({
      url: `ws://127.0.0.1:${daemonHandle.port}/ws`,
      appVersion: "0.18.2",
    });

    type TunnelEventFn = (event: {
      type: "connecting" | "ready" | "reconnecting" | "error" | "closed";
      url?: string;
      stability?: "ephemeral" | "stable";
      detail?: string;
      reason?: string;
      message?: string;
      recoverable?: boolean;
    }) => void;
    let emitTunnelEvent: TunnelEventFn | null = null;
    const closedExposureIds: string[] = [];
    const openedTargets: Array<{ host: string; port: number }> = [];
    // An IPv6-only service: the daemon must target ::1, not a fixed 127.0.0.1.
    const { server: service, port: servicePort } = await listenOnIpv6LoopbackOnly();

    daemonHandle.daemon.tunnelManager.registerProvider({
      id: "cloudflared",
      pluginId: "cloudflared-tunnel",
      label: "Cloudflare Tunnel",
      status: async () => ({ status: "available", detail: "quick tunnel" }),
      open(exposureId, target, callbacks) {
        openedTargets.push({ host: target.host, port: target.port });
        emitTunnelEvent = (event) =>
          callbacks.onEvent(event as Parameters<typeof callbacks.onEvent>[0]);
        return {
          async close() {
            closedExposureIds.push(exposureId);
            callbacks.onClosed();
          },
        };
      },
    });

    const scriptUpdates: Array<{
      workspaceId: string;
      scripts: Array<{
        scriptName: string;
        tunnel?: { state: string; url: string | null; error: string | null } | null;
        proxyUrl?: string | null;
      }>;
    }> = [];
    let unsubscribeScripts: (() => void) | null = null;

    try {
      await client.connect();
      const subscription = client.observeEvents(["script_status_update"]);
      unsubscribeScripts = subscription.subscribe({
        snapshot: () => {},
        update: (message) => {
          if (message.type === "script_status_update") {
            scriptUpdates.push(message.payload);
          }
        },
      });
      await subscription.ready;
      const created = await client.createWorkspace({
        source: { kind: "directory", path: workspaceDir },
      });
      const workspaceId = created.workspace?.id;
      if (!workspaceId) throw new Error("Expected workspace id");

      daemonHandle.daemon.scriptRuntimeStore.set({
        workspaceId,
        scriptName: "web",
        type: "service",
        lifecycle: "running",
        terminalId: "term-web",
        exitCode: null,
        port: servicePort,
      });

      const exposureId = buildServiceTunnelExposureId(workspaceId, "web");
      const opening = client.openWorkspaceScriptTunnel({
        workspaceId,
        scriptName: "web",
        providerId: "cloudflared",
      });

      await vi.waitFor(() => {
        expect(scriptUpdates.at(-1)?.scripts[0]?.tunnel).toMatchObject({
          state: "connecting",
          url: null,
        });
      });

      emitTunnelEvent?.({
        type: "ready",
        url: "https://live-demo.trycloudflare.com",
        stability: "ephemeral",
      });
      await vi.waitFor(() => {
        expect(scriptUpdates.at(-1)?.scripts[0]).toMatchObject({
          proxyUrl: "https://live-demo.trycloudflare.com",
          tunnel: {
            state: "ready",
            url: "https://live-demo.trycloudflare.com",
          },
        });
      });
      await expect(opening).resolves.toMatchObject({
        error: null,
        script: { tunnel: { exposureId, state: "ready" } },
      });
      expect(openedTargets).toEqual([{ host: "::1", port: servicePort }]);

      emitTunnelEvent?.({ type: "reconnecting", reason: "network switch" });
      await vi.waitFor(() => {
        expect(scriptUpdates.at(-1)?.scripts[0]).toMatchObject({
          proxyUrl: null,
          tunnel: {
            state: "reconnecting",
            url: "https://live-demo.trycloudflare.com",
          },
        });
      });

      emitTunnelEvent?.({ type: "error", message: "edge timeout", recoverable: true });
      await vi.waitFor(() => {
        expect(scriptUpdates.at(-1)?.scripts[0]?.tunnel).toMatchObject({
          state: "error",
          error: "edge timeout",
        });
      });

      await client.archiveWorkspace(workspaceId);
      await vi.waitFor(() => {
        expect(closedExposureIds).toContain(exposureId);
        expect(daemonHandle.daemon.tunnelManager.getExposure(exposureId)).toBeNull();
      });
    } finally {
      unsubscribeScripts?.();
      await client.close().catch(() => undefined);
      await daemonHandle.close();
      await new Promise<void>((resolve) => service.close(() => resolve()));
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  // SQLite removes paseo.db's WAL file when the last connection closes cleanly.
  test("closes paseo.db when the daemon fails to start", async () => {
    const paseoHomeRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-failed-start-"));
    const paseoHome = path.join(paseoHomeRoot, ".paseo");
    // A directory where the keypair file belongs makes construction throw after paseo.db opens.
    const keyPairPath = path.join(paseoHome, "daemon-keypair.json");
    await mkdir(path.join(keyPairPath, "blocked"), { recursive: true });
    const config: PaseoDaemonConfig = {
      listen: "127.0.0.1:0",
      paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: false,
      mcpDebug: false,
      agentClients: createTestAgentClients(),
      agentStoragePath: path.join(paseoHome, "agents"),
      relayEnabled: false,
      appBaseUrl: "https://app.paseo.sh",
      openai: undefined,
      speech: undefined,
    };
    try {
      await expect(
        createPaseoDaemon(config, pino({ level: "silent" }), {
          builtinPlugins: new BuiltinPluginLoader(undefined, []),
          lazyTerminalWorker: true,
        }),
      ).rejects.toThrow();
      await access(path.join(paseoHome, "paseo.db"));
      await expect(access(path.join(paseoHome, "paseo.db-wal"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      // The keypair loader narrows the directory's mode to a private file's.
      await chmod(keyPairPath, 0o700);
      await rm(paseoHomeRoot, { recursive: true, force: true });
    }
  });

  test("removes the owner socket on shutdown", async () => {
    const daemon = await createTestPaseoDaemon();
    const endpoint = daemon.ownerEndpoint!;
    await daemon.daemon.stop();
    if (process.platform !== "win32") {
      await expect(access(endpoint)).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
    await daemon.close();
  });

  test("daemon websocket upgrades cleanly on /ws", async () => {
    const daemonHandle = await createTestPaseoDaemon();
    const ws = new WebSocket(`ws://127.0.0.1:${daemonHandle.port}/ws`);
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      expect(ws.readyState).toBe(WebSocket.OPEN);
    } finally {
      ws.close();
      await daemonHandle.close();
    }
  });

  test("rejects cross-origin .localhost subdomain and sibling 127.x.y.z origins on /ws and HTTP CORS", async () => {
    const daemonHandle = await createTestPaseoDaemon();
    const { port } = daemonHandle;
    const wsUrl = `ws://127.0.0.1:${port}/ws`;
    try {
      for (const host of [`localhost:${port}`, `127.0.0.1:${port}`]) {
        for (const badOrigin of [`http://evil.localhost:${port}`, `http://127.0.0.2:${port}`]) {
          await expect(
            probeWebSocketConnection(wsUrl, { host, origin: badOrigin }),
          ).resolves.toEqual({ status: "rejected", statusCode: 403 });

          const corsRes = await httpGetWithHost(port, host, "/api/health", { Origin: badOrigin });
          expect(corsRes.status).toBe(200);
          expect(corsRes.headers.get("access-control-allow-origin")).toBeNull();
        }
      }

      // Canonical loopback aliases and exact same-origin requests remain allowed.
      const allowedCases = [
        { host: `localhost:${port}`, origin: `http://127.0.0.1:${port}` },
        { host: `127.0.0.1:${port}`, origin: `http://localhost:${port}` },
        { host: `localhost:${port}`, origin: `http://[::1]:${port}` },
        { host: `evil.localhost:${port}`, origin: `http://evil.localhost:${port}` },
        { host: `127.0.0.2:${port}`, origin: `http://127.0.0.2:${port}` },
      ];
      for (const { host, origin } of allowedCases) {
        await expect(probeWebSocketConnection(wsUrl, { host, origin })).resolves.toEqual({
          status: "connected",
        });

        const corsRes = await httpGetWithHost(port, host, "/api/health", { Origin: origin });
        expect(corsRes.status).toBe(200);
        expect(corsRes.headers.get("access-control-allow-origin")).toBe(origin);
      }
    } finally {
      await daemonHandle.close();
    }
  });

  test("relay config changes during Hub enrollment reach the live runtime", async () => {
    const paseoHomeRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-relay-startup-"));
    const paseoHome = path.join(paseoHomeRoot, ".paseo");
    const enrollment = gate();
    const remote = await leavePendingHubEnrollment(paseoHome, () => enrollment.pass());
    const config: PaseoDaemonConfig = {
      listen: "127.0.0.1:0",
      paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: false,
      mcpDebug: false,
      agentClients: createTestAgentClients(),
      agentStoragePath: path.join(paseoHome, "agents"),
      relayEnabled: false,
      relayEndpoint: "127.0.0.1:9",
      relayUseTls: false,
      appBaseUrl: "https://app.paseo.sh",
      openai: undefined,
      speech: undefined,
    };
    const daemon = await createPaseoDaemon(config, pino({ level: "silent" }), {
      builtinPlugins: new BuiltinPluginLoader(undefined, []),
      lazyTerminalWorker: true,
      hubRelationshipRemote: remote,
    });
    const starting = daemon.start();
    let client: DaemonClient | null = null;

    try {
      await enrollment.entered;
      const listenTarget = daemon.getListenTarget();
      if (!listenTarget || listenTarget.type !== "tcp") {
        throw new Error("Expected daemon TCP listener during Hub enrollment");
      }
      client = new DaemonClient({
        url: `ws://127.0.0.1:${listenTarget.port}/ws`,
        appVersion: "0.1.82",
      });
      await client.connect();
      await client.patchDaemonConfig({ relay: { enabled: true } });
      enrollment.release();
      await starting;

      const status = await client.getDaemonStatus();
      expect(status.relay?.enabled).toBe(true);
    } finally {
      enrollment.release();
      await starting.catch(() => undefined);
      await client?.close().catch(() => undefined);
      await daemon.stop().catch(() => undefined);
      await rm(paseoHomeRoot, { recursive: true, force: true });
    }
  });

  test("a failed startup keeps the resumes it had not started for the next start", async () => {
    const paseoHomeRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-resume-rollback-"));
    // The resumed agents start git here, and Windows cannot remove the folder until it exits.
    onTestFinished(() => rm(paseoHomeRoot, { recursive: true, force: true, maxRetries: 10 }));
    const paseoHome = path.join(paseoHomeRoot, ".paseo");
    const agentStoragePath = path.join(paseoHome, "agents");
    const createdAt = "2026-07-31T00:00:00.000Z";
    await withHomeAgentStorage(paseoHome, async (storage) => {
      for (let index = 0; index < 6; index++) {
        await storage.upsert(
          parseStoredAgentRecord({
            id: randomUUID(),
            provider: "codex",
            cwd: paseoHomeRoot,
            lastStatus: "running",
            createdAt,
            updatedAt: createdAt,
          }),
        );
      }
    });
    let loading = 0;
    const loads = gate();
    const codex = createTestAgentClient("codex", {
      beforeCreateSession: async () => {
        loading += 1;
        if (loading === 4) loads.enter();
        await loads.released;
      },
    });
    // Rollback shuts providers down, which lets the resumes it interrupted finish.
    codex.shutdown = async () => loads.release();
    const daemon = await createPaseoDaemon(
      {
        listen: "127.0.0.1:0",
        paseoHome,
        corsAllowedOrigins: [],
        mcpEnabled: false,
        agentClients: { ...createTestAgentClients(), codex },
        agentStoragePath,
        relayEnabled: false,
        appBaseUrl: "https://app.paseo.sh",
        resumeOnStartup: true,
      },
      pino({ level: "silent" }),
      {
        builtinPlugins: new BuiltinPluginLoader(undefined, []),
        lazyTerminalWorker: true,
        speechService: speechFailingToStart(),
        // Startup waits for this enrollment, so every resume slot is taken when it goes on.
        hubRelationshipRemote: await leavePendingHubEnrollment(paseoHome, () => loads.entered),
      },
    );
    onTestFinished(async () => {
      loads.release();
      // The failed start has already torn most of this down.
      await Promise.allSettled([daemon.stop()]);
    });

    await expect(daemon.start()).rejects.toThrow("speech failed to start");

    const stored = await readAllHomeAgentRecords(paseoHome);
    expect(stored.filter((record) => record.resumeOnStartup)).toHaveLength(2);
  });

  test.each(["a failed start", "stop"] as const)(
    "%s waits for the checkout read under way",
    async (ending) => {
      const paseoHomeRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-git-teardown-"));
      onTestFinished(() => rm(paseoHomeRoot, { recursive: true, force: true }));
      const paseoHome = path.join(paseoHomeRoot, ".paseo");
      const createdAt = "2026-07-31T00:00:00.000Z";
      // A stored agent gives startup a project, whose checkout it then reads in the background.
      await withHomeAgentStorage(paseoHome, (storage) =>
        storage.upsert(
          parseStoredAgentRecord({
            id: randomUUID(),
            provider: "codex",
            cwd: paseoHomeRoot,
            createdAt,
            updatedAt: createdAt,
          }),
        ),
      );
      const read = gate();
      const disposal = gate();
      const daemon = await createPaseoDaemon(
        {
          listen: "127.0.0.1:0",
          paseoHome,
          corsAllowedOrigins: [],
          mcpEnabled: false,
          agentClients: createTestAgentClients(),
          agentStoragePath: path.join(paseoHome, "agents"),
          relayEnabled: false,
          appBaseUrl: "https://app.paseo.sh",
        },
        pino({ level: "silent" }),
        {
          builtinPlugins: new BuiltinPluginLoader(undefined, []),
          lazyTerminalWorker: true,
          reconciliationCheckouts: {
            getCheckout: async (cwd, options) => {
              options?.signal?.addEventListener("abort", () => disposal.enter());
              await read.pass();
              return {
                cwd,
                isGit: false,
                currentBranch: null,
                remoteUrl: null,
                worktreeRoot: null,
                isPaseoOwnedWorktree: false,
                mainRepoRoot: null,
              };
            },
          },
          speechService:
            ending === "stop"
              ? createSpeechService({ logger: pino({ level: "silent" }) })
              : speechFailingToStart(),
        },
      );
      onTestFinished(async () => {
        read.release();
        await Promise.allSettled([daemon.stop()]);
      });
      await read.entered;

      let ended = false;
      const teardown = (async () => {
        if (ending === "stop") {
          await daemon.start();
          await daemon.stop();
        } else {
          await expect(daemon.start()).rejects.toThrow("speech failed to start");
        }
        ended = true;
      })();
      // Teardown has asked for the read to stop. Give it time to finish if it is not waiting.
      await disposal.entered;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(ended).toBe(false);
      read.release();
      await teardown;
    },
  );

  test("stops new connections and agent registrations before closing agents", async () => {
    const shutdown = await beginDaemonShutdownWithAgentClosing();
    try {
      await expect(
        Promise.all([shutdown.probeReconnect(), shutdown.tryCreateAgent()]),
      ).resolves.toEqual([{ status: "rejected", statusCode: 503 }, "rejected"]);
    } finally {
      await shutdown.finish();
    }
  });

  test("does not start plugins when main listen fails", async () => {
    const mainPort = await findFreePort();
    const occupiedMain = http.createServer((_req, res) => {
      res.end("occupied-main");
    });
    await new Promise<void>((resolve) => occupiedMain.listen(mainPort, "127.0.0.1", resolve));

    const paseoHomeRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-main-rollback-"));
    const paseoHome = path.join(paseoHomeRoot, ".paseo");
    const pluginDirectory = path.join(paseoHomeRoot, "plugin");
    const pluginPidPath = path.join(pluginDirectory, "plugin.pid");
    await mkdir(paseoHome, { recursive: true });
    if (!isPlatform("win32")) {
      await mkdir(pluginDirectory);
      await writeFile(
        path.join(pluginDirectory, "paseo-plugin.json"),
        JSON.stringify({
          id: "startup-rollback",
          requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
        }),
      );
      await writeFile(
        path.join(pluginDirectory, "index.server.ts"),
        `import { writeFileSync } from "node:fs";
export default function contribute(plugin: unknown) {
  void plugin;
  writeFileSync(${JSON.stringify(pluginPidPath)}, String(process.pid));
}`,
      );
    }
    const config: PaseoDaemonConfig = {
      listen: `127.0.0.1:${mainPort}`,
      paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: false,
      mcpDebug: false,
      agentClients: createTestAgentClients(),
      agentStoragePath: path.join(paseoHome, "agents"),
      relayEnabled: false,
      appBaseUrl: "https://app.paseo.sh",
      openai: undefined,
      speech: undefined,
      pluginsEnabled: !isPlatform("win32"),
      plugins: isPlatform("win32")
        ? {}
        : { "startup-rollback": { source: "directory", path: pluginDirectory } },
    };
    const daemon = await createPaseoDaemon(config, pino({ level: "silent" }), {
      builtinPlugins: new BuiltinPluginLoader(undefined, []),
      lazyTerminalWorker: true,
    });

    try {
      await expect(daemon.start()).rejects.toThrow();
      if (!isPlatform("win32")) {
        await expect(readFile(pluginPidPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      }
    } finally {
      await daemon.stop().catch(() => undefined);
      await new Promise<void>((resolve) => occupiedMain.close(() => resolve()));
      await rm(paseoHomeRoot, { recursive: true, force: true });
    }
  });

  test("redacts Agent MCP debug request credentials and bodies", async () => {
    const logLines: string[] = [];
    const logger = pino(
      { level: "debug" },
      {
        write: (line: string) => {
          logLines.push(line);
        },
      },
    );
    const daemonHandle = await createTestPaseoDaemon({
      logger,
      mcpDebug: true,
      auth: { password: await hash("test-owner-password", 4) },
    });

    try {
      const response = await fetch(`http://127.0.0.1:${daemonHandle.port}/_internal/mcp/agents`, {
        method: "POST",
        headers: {
          Authorization: "Bearer test-owner-password",
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            apiKey: "secret-body-token",
          },
        }),
      });

      await response.text();
      const logs = logLines.join("\n");
      expect(logs).toContain("Agent MCP request");
      expect(logs).toContain("[redacted]");
      expect(logs).toContain('"method":"tools/call"');
      expect(logs).toContain('"hasParams":true');
      expect(logs).not.toContain("secret-body-token");
      expect(logs).not.toContain("test-owner-password");
      expect(logs).not.toContain("apiKey");
    } finally {
      await daemonHandle.close();
    }
  });

  test("starts when OpenAI speech provider is configured without credentials", async () => {
    const paseoHomeRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-openai-config-"));
    const paseoHome = path.join(paseoHomeRoot, ".paseo");
    await mkdir(paseoHome, { recursive: true });

    const config: PaseoDaemonConfig = {
      listen: "127.0.0.1:0",
      paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: false,
      mcpDebug: false,
      agentClients: createTestAgentClients(),
      agentStoragePath: path.join(paseoHome, "agents"),
      relayEnabled: false,
      appBaseUrl: "https://app.paseo.sh",
      openai: undefined,
      speech: {
        providers: {
          dictationStt: { provider: "openai", explicit: true },
          voiceStt: { provider: "openai", explicit: true },
          voiceTts: { provider: "openai", explicit: true },
        },
      },
    };

    try {
      const daemon = await createPaseoDaemon(config, pino({ level: "silent" }), {
        builtinPlugins: new BuiltinPluginLoader(undefined, []),
        lazyTerminalWorker: true,
      });
      try {
        await daemon.start();
        expect(daemon.getListenTarget()).toBeDefined();
        // Must also stop without throwing
      } finally {
        await daemon.stop();
      }
    } finally {
      await rm(paseoHomeRoot, { recursive: true, force: true });
    }
  });

  test("does not block daemon start on local speech model downloads", async () => {
    const originalFetch = globalThis.fetch;
    let releaseFetch: ((value: Response) => void) | null = null;
    const fetchGate = new Promise<Response>((resolve) => {
      releaseFetch = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => fetchGate),
    );

    const daemonHandle = await createTestPaseoDaemon({
      speech: {
        providers: {
          dictationStt: { provider: "local", explicit: true, enabled: true },
          voiceTurnDetection: { provider: "local", explicit: true, enabled: false },
          voiceStt: { provider: "local", explicit: true, enabled: false },
          voiceTts: { provider: "local", explicit: true, enabled: false },
        },
        local: {
          modelsDir: path.join(os.tmpdir(), `paseo-missing-models-${Date.now()}`),
          models: {
            dictationStt: "parakeet-tdt-0.6b-v2-int8",
            voiceStt: "parakeet-tdt-0.6b-v2-int8",
            voiceTts: "kokoro-en-v0_19",
          },
        },
      },
    });

    try {
      const response = await originalFetch(`http://127.0.0.1:${daemonHandle.port}/api/health`);
      expect(response.ok).toBe(true);
    } finally {
      releaseFetch?.(
        new Response(null, {
          status: 500,
          statusText: "test cleanup",
        }),
      );
      vi.unstubAllGlobals();
      globalThis.fetch = originalFetch;
      await daemonHandle.close();
    }
  });

  test("parses whitespace-padded numeric port strings", () => {
    expect(parseListenString(" 6767 ")).toEqual({
      type: "tcp",
      host: "127.0.0.1",
      port: 6767,
    });
  });

  test("parses IPv6 listen targets correctly", () => {
    expect(parseListenString("[::1]:6767")).toEqual({
      type: "tcp",
      host: "::1",
      port: 6767,
    });
    expect(parseListenString("[::]:6767")).toEqual({
      type: "tcp",
      host: "::",
      port: 6767,
    });
  });

  test("rejects Windows absolute paths that are not named pipes", () => {
    // A Windows drive path like C:\daemon must NOT be silently parsed as TCP
    // (split(":") would yield host="C" and port="\\daemon" which is nonsensical).
    expect(() => parseListenString(String.raw`C:\daemon`)).toThrow();
    expect(() => parseListenString(String.raw`D:\Users\foo\.paseo\daemon.sock`)).toThrow();
    // Single-letter "host" with no valid port is not a valid listen string
    expect(() => parseListenString(String.raw`C:\some\path`)).toThrow();
  });

  test("parses Windows named pipes as managed IPC listen targets", () => {
    expect(parseListenString(String.raw`\\.\pipe\paseo-managed-test`)).toEqual({
      type: "pipe",
      path: String.raw`\\.\pipe\paseo-managed-test`,
    });
    expect(parseListenString(`pipe://${String.raw`\\.\pipe\paseo-managed-test`}`)).toEqual({
      type: "pipe",
      path: String.raw`\\.\pipe\paseo-managed-test`,
    });
  });

  test.skipIf(isPlatform("win32"))(
    "keeps network listeners closed when a socket daemon reloads a staged TCP main address",
    async () => {
      const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-socket-listen-"));
      const socketPath = path.join(paseoHome, "daemon.sock");
      const configPath = path.join(paseoHome, "config.json");
      const persist = (listen: string) =>
        writeFile(
          configPath,
          JSON.stringify({ version: 1, daemon: { listen, relay: { enabled: false } } }),
        );
      await persist(socketPath);
      const config = loadConfig(paseoHome, { env: {} });
      config.agentClients = createTestAgentClients();
      const daemon = await createPaseoDaemon(config, pino({ level: "silent" }), {
        builtinPlugins: new BuiltinPluginLoader(undefined, []),
        lazyTerminalWorker: true,
      });
      const client = new DaemonClient({ url: `ws+unix://${socketPath}:/ws` });
      try {
        await daemon.start();
        await client.connect();
        const extra = `127.0.0.1:${await findFreePort()}`;
        await persist(`127.0.0.1:6767,${extra}`);
        expect(await client.reloadDaemonConfig()).toMatchObject({
          appliedPaths: [],
          restartRequiredPaths: ["daemon.listen"],
        });
        expect(await client.getDaemonStatus({ includeProviders: false })).toMatchObject({
          listen: socketPath,
          extraListeners: [],
        });
        await expect(fetch(`http://${extra}/api/health`)).rejects.toThrow();
      } finally {
        await client.close();
        await daemon.stop();
        await rm(paseoHome, { recursive: true, force: true });
      }
    },
  );

  // POSIX-only: Unix socket listen paths are invalid Windows listen targets.
  test.skipIf(isPlatform("win32"))(
    "generates a relay pairing offer for unix socket listeners",
    async () => {
      const paseoHomeRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-socket-relay-"));
      const paseoHome = path.join(paseoHomeRoot, ".paseo");
      const socketPath = path.join(paseoHomeRoot, "run", "paseo.sock,127.0.0.1:12345");
      await mkdir(path.dirname(socketPath), { recursive: true });
      await mkdir(paseoHome, { recursive: true });
      const logger = pino({ level: "silent" });

      const config: PaseoDaemonConfig = {
        listen: socketPath,
        paseoHome,
        corsAllowedOrigins: [],
        hostnames: true,
        mcpEnabled: false,
        mcpDebug: false,
        agentClients: createTestAgentClients(),
        agentStoragePath: path.join(paseoHome, "agents"),
        relayEnabled: true,
        relayEndpoint: "127.0.0.1:9",
        relayPublicEndpoint: "127.0.0.1:9",
        appBaseUrl: "https://app.paseo.sh",
        openai: undefined,
        speech: undefined,
      };

      const daemon = await createPaseoDaemon(config, logger, {
        builtinPlugins: new BuiltinPluginLoader(undefined, []),
        lazyTerminalWorker: true,
      });

      try {
        await daemon.start();
        expect(daemon.getListenTarget()).toEqual({ type: "socket", path: socketPath });
        const pairing = await generateLocalPairingOffer({
          paseoHome,
          relayEnabled: true,
          relayEndpoint: "127.0.0.1:9",
          relayPublicEndpoint: "127.0.0.1:9",
          appBaseUrl: "https://app.paseo.sh",
          includeQr: false,
        });
        expect(pairing.relayEnabled).toBe(true);
        expect(pairing.url?.startsWith("https://app.paseo.sh/#offer=")).toBe(true);
      } finally {
        await daemon.stop().catch(() => undefined);
        await daemon.agentManager.flush().catch(() => undefined);
        await rm(paseoHomeRoot, { recursive: true, force: true });
      }
    },
  );
});

function holdAgentClose(): HeldAgentClose {
  let armed = false;
  let markStarted = () => {};
  let finish = () => {};
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return {
    started,
    arm() {
      armed = true;
    },
    async closeSession() {
      if (!armed) {
        return;
      }
      markStarted();
      await finished;
    },
    finish: () => finish(),
  };
}

async function beginDaemonShutdownWithAgentClosing(): Promise<BlockedDaemonShutdown> {
  const heldAgentClose = holdAgentClose();
  const daemonHandle = await createTestPaseoDaemon({
    cleanup: false,
    agentClients: createTestAgentClients({ closeSession: heldAgentClose.closeSession }),
  });
  const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-shutdown-agent-"));
  await daemonHandle.daemon.agentManager.createAgent(
    {
      provider: "codex",
      cwd: agentCwd,
    },
    undefined,
    { workspaceId: undefined },
  );

  heldAgentClose.arm();
  const stopPromise = daemonHandle.daemon.stop();
  await heldAgentClose.started;

  return {
    probeReconnect: () => probeWebSocketConnection(`ws://127.0.0.1:${daemonHandle.port}/ws`),
    async tryCreateAgent() {
      try {
        await daemonHandle.daemon.agentManager.createAgent(
          {
            provider: "codex",
            cwd: agentCwd,
          },
          undefined,
          { workspaceId: undefined },
        );
        return "created";
      } catch (error) {
        if (error instanceof AgentManagerShuttingDownError) {
          return "rejected";
        }
        throw error;
      }
    },
    async finish() {
      heldAgentClose.finish();
      await stopPromise;
      await daemonHandle.daemon.agentManager.flush().catch(() => undefined);
      await Promise.all([
        rm(path.dirname(daemonHandle.paseoHome), { recursive: true, force: true }),
        rm(daemonHandle.workDir, { recursive: true, force: true }),
        rm(agentCwd, { recursive: true, force: true }),
      ]);
    },
  };
}

function probeWebSocketConnection(
  url: string,
  headers?: { host?: string; origin?: string },
): Promise<WebSocketProbeResult> {
  const ws = new WebSocket(url, {
    headers: {
      ...(headers?.host ? { Host: headers.host } : {}),
      ...(headers?.origin ? { Origin: headers.origin } : {}),
    },
  });
  return new Promise((resolve) => {
    ws.once("open", () => {
      ws.close();
      resolve({ status: "connected" });
    });
    ws.once("error", () => resolve({ status: "rejected", statusCode: null }));
    ws.once("unexpected-response", (_request, response) => {
      response.resume();
      resolve({ status: "rejected", statusCode: response.statusCode ?? null });
    });
  });
}

test("disabled recovery closes stale active records without resuming sessions", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-stale-status-"));
  const logger = pino({ level: "silent" });
  const paseoHome = path.join(root, ".paseo");
  const timestamp = "2025-01-01T00:00:00.000Z";
  const registryDir = path.join(root, ".paseo", "projects");
  await new FileBackedProjectRegistry(path.join(registryDir, "projects.json"), logger).upsert(
    createPersistedProjectRecord({
      projectId: "existing-project",
      rootPath: root,
      kind: "non_git",
      displayName: "Existing",
      createdAt: timestamp,
      updatedAt: timestamp,
    }),
  );
  await writeFile(
    path.join(registryDir, "workspaces.json"),
    JSON.stringify([
      createPersistedWorkspaceRecord({
        workspaceId: "existing-workspace",
        projectId: "existing-project",
        cwd: root,
        kind: "directory",
        displayName: "Existing",
        createdAt: timestamp,
        updatedAt: timestamp,
      }),
    ]),
  );
  const records: StoredAgentRecord[] = ["running", "initializing", "idle", "error", "closed"].map(
    (status, index) => ({
      id: randomUUID(),
      workspaceId: "existing-workspace",
      provider: "codex",
      cwd: root,
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: "2025-01-02T00:00:00.000Z",
      lastActivityAt: "2025-01-02T00:00:00.000Z",
      lastStatus: status as StoredAgentRecord["lastStatus"],
      title: `Keep ${status}`,
      labels: { "paseo.parent-agent-id": "parent", custom: "keep" },
      metadata: {},
      persistence: { provider: "codex", sessionId: `session-${index}` },
      config: { modeId: "full-access" },
      requiresAttention: true,
      attentionReason: "permission",
      attentionTimestamp: "2025-01-02T00:00:00.000Z",
      archivedAt: index === 1 ? "2025-01-03T00:00:00.000Z" : null,
    }),
  );
  await withHomeAgentStorage(paseoHome, async (storage) => {
    for (const record of records) await storage.upsert(record);
  });
  let sessionsCreated = 0;
  let sessionsResumed = 0;
  const handle = await createTestPaseoDaemon({
    paseoHomeRoot: root,
    resumeOnStartup: false,
    agentClients: createTestAgentClients({
      beforeResumeSession: async () => {
        sessionsResumed++;
      },
      beforeCreateSession: async () => {
        sessionsCreated++;
      },
    }),
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${handle.port}/ws` });
  try {
    const expected = records.map((record) =>
      record.lastStatus === "running" || record.lastStatus === "initializing"
        ? { ...record, resumeOnStartup: false, lastStatus: "closed" as const }
        : record,
    );
    const sortedExpected = expected.sort((a, b) => a.id.localeCompare(b.id));
    expect(await handle.daemon.agentStorage.countAll()).toBe(sortedExpected.length);
    expect(
      Array.from(
        (await handle.daemon.agentStorage.getMany(records.map((record) => record.id))).values(),
      ).sort((a, b) => a.id.localeCompare(b.id)),
    ).toEqual(sortedExpected);
    // A fresh reader proves the repaired states were written, rather than projected only in memory.
    expect(
      (await readAllHomeAgentRecords(paseoHome)).sort((a, b) => a.id.localeCompare(b.id)),
    ).toEqual(sortedExpected);
    expect(handle.daemon.agentManager.listAgents()).toEqual([]);
    expect(sessionsCreated).toBe(0);
    expect(sessionsResumed).toBe(0);
    await client.connect();
    const snapshot = await client.fetchAgents({ filter: { includeArchived: true } });
    expect(
      Object.fromEntries(snapshot.entries.map((entry) => [entry.agent.id, entry.agent.status])),
    ).toEqual(Object.fromEntries(expected.map((record) => [record.id, record.lastStatus])));
    const closedId = records.find((record) => record.lastStatus === "closed")!.id;
    const beforeStop = structuredClone(await handle.daemon.agentStorage.get(closedId));
    await expect(client.cancelAgent(closedId)).resolves.toBeUndefined();
    await expect(client.cancelAgent(closedId)).resolves.toBeUndefined();
    expect(await handle.daemon.agentStorage.get(closedId)).toEqual(beforeStop);
    expect(handle.daemon.agentManager.listAgents()).toEqual([]);
    expect(sessionsCreated).toBe(0);
    expect(sessionsResumed).toBe(0);
    await expect(client.cancelAgent("missing-agent")).rejects.toThrow("not found");
    const opened = await ensureAgentLoaded(records[0]!.id, {
      agentManager: handle.daemon.agentManager,
      agentStorage: handle.daemon.agentStorage,
      logger,
    });
    expect(opened.id).toBe(records[0]!.id);
    expect(opened.persistence?.sessionId).toBe("session-0");
    expect(sessionsResumed).toBe(1);
    expect(opened.lifecycle).toBe("idle");
    await handle.daemon.agentManager.runAgent(opened.id, "hello");
    expect(handle.daemon.agentManager.getAgent(opened.id)?.lifecycle).toBe("idle");
  } finally {
    await client.close();
    await handle.close();
  }
}, 30_000);

test.each(["reject", "stall"] as const)(
  "shutdown closes Claude and its process despite a %s peer and stalled SDK handshake",
  async (failure) => {
    let child: ChildProcess | undefined;
    let ready!: () => void;
    const processReady = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let finishStream!: () => void;
    const streamFinished = new Promise<void>((resolve) => {
      finishStream = resolve;
    });
    const never = new Promise<never>(() => {});
    const claude = new ClaudeAgentClient({
      logger: pino({ level: "silent" }),
      resolveBinary: async () => process.execPath,
      queryFactory: ({ options }) => {
        child = options.spawnClaudeCodeProcess!({
          command: process.execPath,
          args: [
            "-e",
            "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)",
          ],
          cwd: process.cwd(),
          env: process.env,
          signal: new AbortController().signal,
        }) as ChildProcess;
        child.stdout!.once("data", ready);
        let initialized = false;
        // An injected SDK adapter leaves an active turn and both close requests unanswered.
        return {
          async next() {
            if (!initialized) {
              initialized = true;
              return {
                done: false,
                value: {
                  type: "system",
                  subtype: "init",
                  session_id: "shutdown-session",
                  permissionMode: "default",
                },
              };
            }
            await streamFinished;
            return { done: true, value: undefined };
          },
          interrupt: () => never,
          return: () => never,
          close() {},
          async supportedModels() {
            return [];
          },
          async supportedCommands() {
            return [];
          },
          async setPermissionMode() {},
          async setModel() {},
          async applyFlagSettings() {},
          [Symbol.asyncIterator]() {
            return this;
          },
        } as Query;
      },
    });
    let armed = false;
    let peerRunning!: () => void;
    const peerReady = new Promise<void>((resolve) => {
      peerRunning = resolve;
    });
    const peers = createTestAgentClients({
      beforeTurnComplete: async () => {
        peerRunning();
        await streamFinished;
      },
      closeSession: async () => {
        if (!armed) return;
        if (failure === "reject") throw new Error("peer close rejected");
        await never;
      },
    });
    const handle = await createTestPaseoDaemon({ agentClients: { claude, codex: peers.codex } });
    let run: Promise<unknown> | undefined;
    let peerRun: Promise<unknown> | undefined;
    try {
      const agent = await handle.daemon.agentManager.createAgent(
        { provider: "claude", cwd: handle.paseoHome },
        undefined,
        { workspaceId: undefined },
      );
      run = handle.daemon.agentManager.runAgent(agent.id, "keep working").catch(() => undefined);
      await processReady;
      expect(handle.daemon.agentManager.getAgent(agent.id)?.lifecycle).toBe("running");
      const peer = await handle.daemon.agentManager.createAgent(
        { provider: "codex", cwd: handle.paseoHome, modeId: "full-access" },
        undefined,
        { workspaceId: undefined },
      );
      peerRun = handle.daemon.agentManager.runAgent(peer.id, "keep working").catch(() => undefined);
      await peerReady;
      armed = true;
      await handle.daemon.stop();
      // Windows taskkill is forceful on the first signal; POSIX escalates after SIGTERM.
      expect(child!.exitCode !== null || child!.signalCode !== null).toBe(true);
      expect((await handle.daemon.agentStorage.get(agent.id))?.lastStatus).toBe("closed");
      expect(handle.daemon.agentManager.getAgent(agent.id)).toBeNull();
      expect((await handle.daemon.agentStorage.get(peer.id))?.lastStatus).toBe("running");
    } finally {
      finishStream();
      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      }
      await handle.close();
      await Promise.all([run, peerRun]);
    }
  },
  30_000,
);

test("shutdown finishes promptly when a persisted ACP plugin reopen is still streaming history replay", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-shutdown-acp-replay-"));
  const pluginDirectory = path.join(root, "plugin");
  const agentScriptPath = path.join(root, "streaming-acp-agent.mjs");
  const replayStartedPath = path.join(root, "replay-started.pid");
  const workspace = path.join(root, "workspace");
  await mkdir(pluginDirectory, { recursive: true });
  await mkdir(workspace, { recursive: true });
  const pluginId = "streaming-replay-plugin";
  const providerId = "streaming-replay-acp";

  await writeFile(
    agentScriptPath,
    `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
let stream;
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: "new-session", configOptions: [] } });
  } else if (msg.method === "session/load") {
    const sid = msg.params.sessionId;
    send({ id: msg.id, result: { configOptions: [] } });
    writeFileSync(${JSON.stringify(replayStartedPath)}, String(process.pid));
    let count = 0;
    stream = setInterval(() => {
      count += 1;
      send({
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "chunk-" + count,
            content: { type: "text", text: "replayed message " + count },
          },
        },
      });
    }, 20);
  } else if (msg.method === "session/close") {
    clearInterval(stream);
    send({ id: msg.id, result: {} });
  }
});
process.on("SIGTERM", () => {
  clearInterval(stream);
  process.exit(0);
});
`,
  );
  await writeFile(
    path.join(pluginDirectory, "paseo-plugin.json"),
    JSON.stringify({
      id: pluginId,
      requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
    }),
  );
  await writeFile(
    path.join(pluginDirectory, "index.server.ts"),
    `import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";

const provider: ProviderRegistration = runAcpProvider({
  id: ${JSON.stringify(providerId)},
  label: "Streaming replay ACP",
  command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(agentScriptPath)}],
  // Replay must still be streaming when the daemon stops. The agent sends a chunk every 20 ms, so
  // only a runner stall longer than this period can end replay first and let the reopen finish.
  acpOptions: { loadReplayQuietPeriodMs: 1_000 },
});

export default function contribute(server: { registerProvider(p: ProviderRegistration): void }) {
  server.registerProvider(provider);
  return () => undefined;
}
`,
  );

  const paseoHomeRoot = path.join(root, "home");
  const paseoHome = path.join(paseoHomeRoot, ".paseo");
  const agentId = randomUUID();
  const persistence = { version: 1, data: { sessionId: "persisted-acp-session" } };
  await withHomeAgentStorage(paseoHome, (storage) =>
    storage.upsert({
      id: agentId,
      workspaceId: "workspace-1",
      provider: providerId,
      cwd: workspace,
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: "2025-01-02T00:00:00.000Z",
      lastActivityAt: "2025-01-02T00:00:00.000Z",
      lastStatus: "closed",
      title: "Streaming replay agent",
      labels: {},
      metadata: {},
      persistence: {
        provider: providerId,
        sessionId: `plugin:${JSON.stringify(persistence)}`,
        metadata: { pluginProviderPersistence: persistence },
      },
      config: {},
      requiresAttention: false,
      attentionReason: null,
      attentionTimestamp: null,
      archivedAt: null,
    }),
  );

  const handle = await createTestPaseoDaemon({
    paseoHomeRoot,
    workDir: path.join(root, "static"),
    pluginsEnabled: true,
    plugins: {
      [pluginId]: { source: "directory", path: pluginDirectory, enabled: true },
    },
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${handle.port}/ws` });
  let stopped = false;
  let childPid: number | null = null;
  try {
    await client.connect();
    const timelineRequest = client
      .fetchAgentTimeline(agentId, { direction: "tail", limit: 20 })
      .catch(() => "rejected");

    await expect
      .poll(
        async () => {
          try {
            const raw = (await readFile(replayStartedPath, "utf8")).trim();
            const pid = Number(raw);
            if (Number.isInteger(pid) && pid > 0) {
              childPid = pid;
              return pid;
            }
            return null;
          } catch {
            return null;
          }
        },
        { timeout: 10_000 },
      )
      .not.toBeNull();

    const outcome = await Promise.race([
      handle.daemon.stop().then(() => {
        stopped = true;
        return "stopped";
      }),
      new Promise<string>((resolve) => setTimeout(() => resolve("timed_out"), 12_000)),
    ]);
    expect(outcome).toBe("stopped");
    await expect(timelineRequest).resolves.toBe("rejected");
    // The ACP child process must be terminated when provider shutdown cancels replay.
    await expect
      .poll(
        () => {
          if (!childPid) return false;
          try {
            process.kill(childPid, 0);
            return true;
          } catch {
            return false;
          }
        },
        { timeout: 3_000 },
      )
      .toBe(false);
  } finally {
    await client.close().catch(() => undefined);
    if (!stopped && childPid) {
      try {
        process.kill(childPid, "SIGKILL");
      } catch {
        // already exited
      }
    }
    if (!stopped) await handle.daemon.stop().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("an idle Claude runtime killed by the same stop signal does not fail its agent", async () => {
  // A stop signal sent to the daemon's process group also reaches the Claude child, which can
  // exit while shutdown is still awaiting the steps before it closes agents.
  const child = new EventEmitter() as ChildProcess;
  child.stderr = new EventEmitter() as ChildProcess["stderr"];
  child.kill = (() => {
    child.emit("exit", null, "SIGTERM");
    return true;
  }) as ChildProcess["kill"];
  const spawnSpy = vi.spyOn(spawnUtils, "spawnProcess").mockReturnValue(child);
  onTestFinished(() => spawnSpy.mockRestore());
  let spawnClaude: Options["spawnClaudeCodeProcess"];
  const turnEvents: unknown[] = [
    {
      type: "system",
      subtype: "init",
      session_id: "shutdown-idle-session",
      permissionMode: "default",
      model: "opus",
    },
    { type: "assistant", message: { content: "done" } },
    {
      type: "result",
      subtype: "success",
      usage: { input_tokens: 1, cache_read_input_tokens: 0, output_tokens: 1 },
      total_cost_usd: 0,
    },
  ];
  const claude = new ClaudeAgentClient({
    logger: pino({ level: "silent" }),
    resolveBinary: async () => "/test/claude/bin",
    queryFactory: ({ options }) => {
      spawnClaude = options.spawnClaudeCodeProcess;
      let index = 0;
      return {
        async next() {
          return index < turnEvents.length
            ? { done: false, value: turnEvents[index++] }
            : { done: true, value: undefined };
        },
        async return() {
          return { done: true, value: undefined };
        },
        async interrupt() {},
        close() {},
        async supportedModels() {
          return [];
        },
        async supportedCommands() {
          return [];
        },
        async setPermissionMode() {},
        async setModel() {},
        async applyFlagSettings() {},
        [Symbol.asyncIterator]() {
          return this;
        },
      } as unknown as Query;
    },
  });
  const handle = await createTestPaseoDaemon({ agentClients: { claude } });
  let stopped = false;
  try {
    const { agentManager, agentStorage } = handle.daemon;
    const agent = await agentManager.createAgent(
      { provider: "claude", cwd: handle.paseoHome },
      undefined,
      { workspaceId: undefined },
    );
    await agentManager.runAgent(agent.id, "finish a task");
    await agentManager.flush();
    spawnClaude!({
      command: "node",
      args: ["claude.js"],
      cwd: handle.paseoHome,
      env: {},
      signal: new AbortController().signal,
    });
    expect(agentManager.getAgent(agent.id)?.lifecycle).toBe("idle");
    await agentManager.clearAgentAttention(agent.id);
    await agentManager.flush();
    expect(agentManager.getAgent(agent.id)?.attention).toEqual({ requiresAttention: false });

    const stopping = handle.daemon.stop();
    child.emit("exit", null, "SIGTERM");
    await stopping;
    stopped = true;

    expect(await agentStorage.get(agent.id)).toMatchObject({
      lastStatus: "closed",
      requiresAttention: false,
      attentionReason: null,
    });
    expect((await agentStorage.get(agent.id))?.lastError ?? undefined).toBeUndefined();
  } finally {
    if (!stopped) await handle.daemon.stop().catch(() => undefined);
    await rm(path.dirname(handle.paseoHome), { recursive: true, force: true });
    await rm(handle.workDir, { recursive: true, force: true });
  }
}, 30_000);
