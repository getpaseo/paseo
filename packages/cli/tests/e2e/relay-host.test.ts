import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildRelayWebSocketUrl } from "@getpaseo/protocol/daemon-endpoints";
import { parseConnectionOfferFromUrl } from "@getpaseo/protocol/connection-offer";
import { generateLocalPairingOffer } from "@getpaseo/server/pairing";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { WebSocket } from "ws";
import { getAvailablePort } from "../helpers/network.ts";
import { createE2ETestContext } from "../helpers/test-daemon.ts";

const nodeMajor = Number((process.versions.node ?? "0").split(".")[0] ?? "0");
const shouldRunRelayE2e = process.env.FORCE_RELAY_E2E === "1" || nodeMajor < 25;
const wranglerCliPath = createRequire(import.meta.url).resolve("wrangler/bin/wrangler.js");
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const relayDir = path.resolve(__dirname, "../../../relay");
const STARTUP_HOOK_TIMEOUT_MS = 120_000;
const SHUTDOWN_TIMEOUT_MS = 15_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function emitRelayLines(chunk: Buffer, prefix: "stdout" | "stderr"): void {
  const lines = chunk.toString().split("\n");
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    // eslint-disable-next-line no-console
    if (prefix === "stderr") console.error(`[relay] ${line}`);
    // eslint-disable-next-line no-console
    else console.log(`[relay] ${line}`);
  }
}

function forwardRelayStdout(data: Buffer): void {
  emitRelayLines(data, "stdout");
}

function forwardRelayStderr(data: Buffer): void {
  emitRelayLines(data, "stderr");
}

function spawnRelayDevServer(port: number): ChildProcess {
  return spawn(
    process.execPath,
    [
      wranglerCliPath,
      "dev",
      "--local",
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--live-reload=false",
      "--show-interactive-dev-session=false",
      "--var",
      "PASEO_RELAY_UPSTREAM:",
    ],
    {
      cwd: relayDir,
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
      detached: false,
    },
  );
}

function assertRelayStillRunning(relayProcess: ChildProcess): void {
  if (relayProcess.exitCode !== null) {
    throw new Error(
      `relay process exited before startup completed (code: ${relayProcess.exitCode})`,
    );
  }
}

function tryConnect(port: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.end();
      resolve();
    });
    socket.on("error", reject);
  });
}

async function waitForServer(
  port: number,
  relayProcess: ChildProcess,
  timeout = 30000,
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    assertRelayStillRunning(relayProcess);
    try {
      await tryConnect(port);
      return;
    } catch {
      await sleep(150);
    }
  }
  throw new Error(`Server did not start on port ${port} within ${timeout}ms`);
}

async function waitForProcessExit(relayProcess: ChildProcess, deadline: number): Promise<void> {
  while (relayProcess.exitCode === null && Date.now() < deadline) {
    await sleep(50);
  }
}

async function stopRelayProcess(relayProcess: ChildProcess): Promise<void> {
  if (relayProcess.exitCode !== null) return;
  relayProcess.kill("SIGTERM");
  await waitForProcessExit(relayProcess, Date.now() + SHUTDOWN_TIMEOUT_MS);
  if (relayProcess.exitCode !== null) return;
  relayProcess.kill("SIGKILL");
  await waitForProcessExit(relayProcess, Date.now() + 2000);
}

async function withSlowRelay<T>(
  relayPort: number,
  run: (endpoint: string) => Promise<T>,
): Promise<T> {
  const clients = new Set<net.Socket>();
  const proxy = net.createServer((client) => {
    clients.add(client);
    // Delay the client handshake past the old 15-second command deadline.
    const connect = setTimeout(() => {
      const relay = net.connect(relayPort, "127.0.0.1");
      relay.on("error", () => client.destroy());
      relay.on("close", () => client.destroy());
      client.on("close", () => relay.destroy());
      client.pipe(relay).pipe(client);
    }, 17_000);
    client.on("error", () => client.destroy());
    client.on("close", () => {
      clearTimeout(connect);
      clients.delete(client);
    });
  });
  await new Promise<void>((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = proxy.address();
    if (!address || typeof address === "string") throw new Error("Relay proxy did not bind TCP");
    return await run(`127.0.0.1:${address.port}`);
  } finally {
    for (const client of clients) client.destroy();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  }
}

async function probeRelayConnection(offerUrl: string): Promise<boolean> {
  const offer = parseConnectionOfferFromUrl(offerUrl);
  if (!offer) return false;
  const url = buildRelayWebSocketUrl({
    endpoint: offer.relay.endpoint,
    serverId: offer.serverId,
    role: "client",
  });
  const client = new DaemonClient({
    url,
    clientId: `relay-probe-${Date.now()}`,
    clientType: "cli",
    connectTimeoutMs: 4000,
    e2ee: { enabled: true, daemonPublicKeyB64: offer.daemonPublicKeyB64 },
    reconnect: { enabled: false },
    webSocketFactory: (target: string, opts?: { headers?: Record<string, string> }) =>
      new WebSocket(target, { headers: opts?.headers }) as unknown as ReturnType<
        NonNullable<ConstructorParameters<typeof DaemonClient>[0]["webSocketFactory"]>
      >,
  });
  try {
    await client.connect();
    return true;
  } catch {
    return false;
  } finally {
    await client.close().catch(() => {});
  }
}

async function waitForDaemonRelayRegistered(offerUrl: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probeRelayConnection(offerUrl)) return;
    await sleep(500);
  }
  throw new Error("Daemon failed to register with the relay within timeout");
}

(shouldRunRelayE2e ? describe : describe.skip)("CLI --host offer URL via relay", () => {
  let relayPort: number;
  let relayProcess: ChildProcess | null = null;
  let ctx: Awaited<ReturnType<typeof createE2ETestContext>> | null = null;
  let offerUrl: string;

  beforeAll(async () => {
    relayPort = await getAvailablePort();
    relayProcess = spawnRelayDevServer(relayPort);
    relayProcess.stdout?.on("data", forwardRelayStdout);
    relayProcess.stderr?.on("data", forwardRelayStderr);

    try {
      await waitForServer(relayPort, relayProcess, 60_000);
    } catch (error) {
      await stopRelayProcess(relayProcess);
      relayProcess = null;
      throw error;
    }

    const relayEndpoint = `127.0.0.1:${relayPort}`;
    ctx = await createE2ETestContext({
      timeout: 60_000,
      env: {
        PASEO_RELAY_ENABLED: "true",
        PASEO_RELAY_ENDPOINT: relayEndpoint,
        PASEO_RELAY_PUBLIC_ENDPOINT: relayEndpoint,
      },
    });

    const offer = await generateLocalPairingOffer({
      paseoHome: ctx.paseoHome,
      relayEnabled: true,
      relayEndpoint,
      relayPublicEndpoint: relayEndpoint,
      includeQr: false,
    });
    if (!offer.url) throw new Error("generateLocalPairingOffer returned no URL");
    offerUrl = offer.url;

    await waitForDaemonRelayRegistered(offerUrl, 30_000);
  }, STARTUP_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    if (ctx) {
      await ctx.stop();
      ctx = null;
    }
    if (relayProcess) {
      await stopRelayProcess(relayProcess);
      relayProcess = null;
    }
  }, SHUTDOWN_TIMEOUT_MS);

  it("runs `paseo --host <offer-url> ls` over the relay and matches direct ls output", async () => {
    if (!ctx) throw new Error("test context not initialized");

    const direct = await ctx.paseo(["ls", "--json"]);
    expect(direct.exitCode, `direct ls failed: ${direct.stderr}`).toBe(0);
    const directAgents = JSON.parse(direct.stdout.trim() || "[]");
    expect(Array.isArray(directAgents)).toBe(true);

    const relay = await ctx.paseo(["ls", "--json", "--host", offerUrl], {
      timeout: 30_000,
      env: { PASEO_HOST: offerUrl },
    });
    expect(relay.exitCode, `relay ls failed: ${relay.stderr}\nstdout: ${relay.stdout}`).toBe(0);
    const relayAgents = JSON.parse(relay.stdout.trim() || "[]");
    expect(Array.isArray(relayAgents)).toBe(true);
    expect(relayAgents.length).toBe(directAgents.length);
  }, 60_000);

  it("runs status and ls when the relay handshake takes longer than 15 seconds", async () => {
    const context = ctx;
    if (!context) throw new Error("test context not initialized");

    const direct = await context.paseo(["ls", "--json"]);
    expect(direct.exitCode, direct.stderr).toBe(0);
    await withSlowRelay(relayPort, async (endpoint) => {
      const offer = await generateLocalPairingOffer({
        paseoHome: context.paseoHome,
        relayEnabled: true,
        relayEndpoint: `127.0.0.1:${relayPort}`,
        relayPublicEndpoint: endpoint,
        includeQr: false,
      });
      if (!offer.url) throw new Error("generateLocalPairingOffer returned no URL");
      const [status, agents] = await Promise.all([
        context.paseo(["--host", offer.url, "daemon", "status", "--json"], { timeout: 35_000 }),
        context.paseo(["--host", offer.url, "ls", "--json"], { timeout: 35_000 }),
      ]);
      expect(status.exitCode, status.stdout || status.stderr).toBe(0);
      expect(JSON.parse(status.stdout).connectedDaemon).toBe("reachable");
      expect(agents.exitCode, agents.stdout || agents.stderr).toBe(0);
      expect(JSON.parse(agents.stdout)).toEqual(JSON.parse(direct.stdout));
    });
  }, 45_000);
});
