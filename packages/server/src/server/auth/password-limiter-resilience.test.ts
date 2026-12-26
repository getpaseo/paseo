import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { hashDaemonPassword } from "../auth.js";
import { loadConfig } from "../config.js";
import { loadOrCreateDaemonKeyPair } from "../daemon-keypair.js";
import {
  connectClient,
  createDeviceKey,
  type DaemonAddress,
  type Route,
} from "../test-utils/admission-client.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { startLocalRelayBridge, type LocalRelayBridge } from "../test-utils/local-relay.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const HOST_PASSWORD = "correct-host-password";
const WRONG_PASSWORD = "wrong-host-password";

interface RealHost {
  daemon: TestPaseoDaemon;
  relay: LocalRelayBridge;
  address: DaemonAddress;
  wsUrl: string;
  httpBase: string;
  close(): Promise<void>;
}

async function startRealHost(options: {
  password?: string;
  envPassword?: string;
  mcpEnabled?: boolean;
}): Promise<RealHost> {
  const relay = await startLocalRelayBridge();
  const homeRoot = await createTempDir("paseo-pw-limiter-", { cleanup: "manual" });
  const paseoHome = path.join(homeRoot, ".paseo");
  const workDir = path.join(homeRoot, "work");
  await mkdir(paseoHome, { recursive: true });
  await mkdir(workDir, { recursive: true });

  let auth: Parameters<typeof createTestPaseoDaemon>[0]["auth"];
  if (options.envPassword !== undefined) {
    await writeFile(path.join(paseoHome, "config.json"), JSON.stringify({ version: 1 }));
    auth = loadConfig(paseoHome, { env: { PASEO_PASSWORD: options.envPassword } }).auth;
  } else if (options.password !== undefined) {
    // Real bcrypt cost-12 hash as stored in config.json.
    auth = { password: hashDaemonPassword(options.password), managedByEnv: false };
  }

  let daemon: TestPaseoDaemon | undefined;
  try {
    daemon = await createTestPaseoDaemon({
      paseoHomeRoot: homeRoot,
      workDir,
      cleanup: false,
      auth,
      mcpEnabled: options.mcpEnabled ?? false,
      relayEnabled: true,
      relayEndpoint: `127.0.0.1:${relay.port}`,
      relayUseTls: false,
      trustedProxies: ["loopback"],
    });
    await relay.waitForServerControl();
    const keyPair = await loadOrCreateDaemonKeyPair(daemon.paseoHome);
    const address: DaemonAddress = {
      serverId: daemon.daemon.getServerId(),
      port: daemon.port,
      socketPath: daemon.ownerEndpoint ?? "",
      relay: { port: relay.port, daemonPublicKeyB64: keyPair.publicKeyB64 },
    };
    return {
      daemon,
      relay,
      address,
      wsUrl: `ws://127.0.0.1:${daemon.port}/ws`,
      httpBase: `http://127.0.0.1:${daemon.port}`,
      async close() {
        await daemon?.close();
        await relay.close();
        await removeTempDir(homeRoot);
      },
    };
  } catch (error) {
    await daemon?.close();
    await relay.close();
    await removeTempDir(homeRoot);
    throw error;
  }
}

function startWrongPasswordFlood(
  address: DaemonAddress,
  route: Exclude<Route, "socket">,
  concurrency: number,
  retryDelayMs: number,
) {
  const state = { stopped: false, attempts: 0, throttledCount: 0 };
  const outcomes: string[] = [];

  const workers = Array.from({ length: concurrency }, async () => {
    while (!state.stopped) {
      state.attempts += 1;
      try {
        const conn = await connectClient(address, route, {
          password: `${WRONG_PASSWORD}-${state.attempts}`,
          keepsHostPassword: true,
        });
        outcomes.push(conn.outcome);
        if (conn.outcome.includes("1013")) {
          state.throttledCount += 1;
        }
        conn.close();
      } catch {
        // Ignore transient disconnect when stopping the flood.
      }
      if (!state.stopped && retryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
    }
  });

  return {
    get attempts() {
      return state.attempts;
    },
    get outcomes() {
      return outcomes;
    },
    get hasThrottledOutcome() {
      return state.throttledCount > 0;
    },
    async stop() {
      state.stopped = true;
      await Promise.allSettled(workers);
    },
  };
}

function startHttpWrongPasswordFlood(
  url: string,
  concurrency: number,
  headers?: Record<string, string>,
) {
  const controller = new AbortController();
  const statuses: number[] = [];

  const workers = Array.from({ length: concurrency }, async (_, index) => {
    let n = 0;
    while (!controller.signal.aborted) {
      n += 1;
      try {
        const res = await fetch(url, {
          headers: {
            Authorization: `Bearer ${WRONG_PASSWORD}-${index}-${n}`,
            ...headers,
          },
          signal: controller.signal,
        });
        statuses.push(res.status);
        await res.arrayBuffer();
      } catch {
        // Ignore disconnect or abort during teardown.
      }
    }
  });

  return {
    get statuses() {
      return statuses;
    },
    async stop() {
      controller.abort();
      await Promise.allSettled(workers);
    },
  };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("password limiter resilience under real host load", () => {
  const hosts: RealHost[] = [];

  afterEach(async () => {
    while (hosts.length > 0) {
      await hosts.pop()!.close();
    }
  });

  test("direct WS wrong-password floods (3 every 1.5s and 24 non-stop) do not block legitimate current or keyless clients", async () => {
    const host = await startRealHost({ password: HOST_PASSWORD });
    hosts.push(host);

    // Warm the host with one initial valid login.
    const warmup = await connectClient(host.address, "direct", {
      password: HOST_PASSWORD,
      keepsHostPassword: true,
    });
    expect(warmup.outcome).toBe("owner");
    warmup.close();

    // 1. Repro from adversarial review: 3 wrong-password clients retrying every 1.5s.
    const steadyFlood = startWrongPasswordFlood(host.address, "direct", 3, 1_500);
    try {
      // Wait until backoff is well into throttling (past the 3 free failures).
      await waitUntil(() => steadyFlood.outcomes.length >= 6, 15_000);

      // Current app (keeps_host_password + device key) connects via real DaemonClient in <1s.
      const currentStart = Date.now();
      const currentClient = new DaemonClient({
        url: host.wsUrl,
        clientId: "current-app-steady",
        password: HOST_PASSWORD,
        reconnect: { enabled: false },
      });
      await currentClient.connect();
      const currentElapsedMs = Date.now() - currentStart;
      await currentClient.close();
      expect(currentElapsedMs).toBeLessThan(1_000);

      // Keyless v0.22.4-style client connects in <1s.
      const keylessStart = Date.now();
      const keyless = await connectClient(host.address, "direct", {
        password: HOST_PASSWORD,
      });
      const keylessElapsedMs = Date.now() - keylessStart;
      keyless.close();
      expect(keyless.outcome).toBe("owner");
      expect(keylessElapsedMs).toBeLessThan(1_000);
    } finally {
      await steadyFlood.stop();
    }

    // 2. Heavy flood: 24 non-stop wrong-password clients on direct WS.
    const heavyFlood = startWrongPasswordFlood(host.address, "direct", 24, 0);
    try {
      await waitUntil(() => heavyFlood.hasThrottledOutcome, 15_000);

      const currentStart = Date.now();
      const current = await connectClient(host.address, "direct", {
        password: HOST_PASSWORD,
        key: createDeviceKey(),
        keepsHostPassword: true,
      });
      const currentElapsedMs = Date.now() - currentStart;
      current.close();
      expect(current.outcome).toBe("owner");
      expect(currentElapsedMs).toBeLessThan(1_000);

      const keylessStart = Date.now();
      const keyless = await connectClient(host.address, "direct", {
        password: HOST_PASSWORD,
      });
      const keylessElapsedMs = Date.now() - keylessStart;
      keyless.close();
      expect(keyless.outcome).toBe("owner");
      expect(keylessElapsedMs).toBeLessThan(1_000);
    } finally {
      await heavyFlood.stop();
    }
  }, 45_000);

  test("relay WS wrong-password flood does not block legitimate current or keyless clients over relay", async () => {
    const host = await startRealHost({ password: HOST_PASSWORD });
    hosts.push(host);

    const warmup = await connectClient(host.address, "relay", {
      password: HOST_PASSWORD,
      keepsHostPassword: true,
    });
    expect(warmup.outcome).toBe("owner");
    warmup.close();

    const relayFlood = startWrongPasswordFlood(host.address, "relay", 12, 0);
    try {
      await waitUntil(() => relayFlood.hasThrottledOutcome, 15_000);

      const currentStart = Date.now();
      const current = await connectClient(host.address, "relay", {
        password: HOST_PASSWORD,
        key: createDeviceKey(),
        keepsHostPassword: true,
      });
      const currentElapsedMs = Date.now() - currentStart;
      current.close();
      expect(current.outcome).toBe("owner");
      expect(currentElapsedMs).toBeLessThan(1_000);

      const keylessStart = Date.now();
      const keyless = await connectClient(host.address, "relay", {
        password: HOST_PASSWORD,
      });
      const keylessElapsedMs = Date.now() - keylessStart;
      keyless.close();
      expect(keyless.outcome).toBe("owner");
      expect(keylessElapsedMs).toBeLessThan(1_000);
    } finally {
      await relayFlood.stop();
    }
  }, 45_000);

  test("cross-surface HTTP flood does not block legitimate WS, relay, HTTP, or remote setPassword while still rejecting wrong callers", async () => {
    const host = await startRealHost({ password: HOST_PASSWORD, mcpEnabled: true });
    hosts.push(host);

    // Connect an authenticated remote Owner before the flood starts (also warms password).
    const owner = new DaemonClient({
      url: host.wsUrl,
      clientId: "remote-owner",
      password: HOST_PASSWORD,
      reconnect: { enabled: false },
    });
    await owner.connect();

    const httpFlood = startHttpWrongPasswordFlood(`${host.httpBase}/api/status`, 16);
    try {
      await waitUntil(() => httpFlood.statuses.includes(429), 15_000);
      expect(httpFlood.statuses.includes(401)).toBe(true);

      // Legitimate direct WS succeeds quickly.
      const directStart = Date.now();
      const direct = await connectClient(host.address, "direct", {
        password: HOST_PASSWORD,
        keepsHostPassword: true,
      });
      expect(direct.outcome).toBe("owner");
      expect(Date.now() - directStart).toBeLessThan(1_000);
      direct.close();

      // Legitimate relay WS succeeds quickly.
      const relayStart = Date.now();
      const relayConn = await connectClient(host.address, "relay", {
        password: HOST_PASSWORD,
        keepsHostPassword: true,
      });
      expect(relayConn.outcome).toBe("owner");
      expect(Date.now() - relayStart).toBeLessThan(1_000);
      relayConn.close();

      // Legitimate HTTP /api/status succeeds quickly.
      const httpStart = Date.now();
      const statusRes = await fetch(`${host.httpBase}/api/status`, {
        headers: { Authorization: `Bearer ${HOST_PASSWORD}` },
      });
      expect(statusRes.status).toBe(200);
      expect(Date.now() - httpStart).toBeLessThan(1_000);

      // Legitimate /_internal/mcp/agents succeeds quickly while wrong bearer gets 401/429.
      const mcpStart = Date.now();
      const mcpRes = await fetch(`${host.httpBase}/_internal/mcp/agents`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          Authorization: `Bearer ${HOST_PASSWORD}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test", version: "1.0.0" },
          },
        }),
      });
      expect(mcpRes.status).toBe(200);
      expect(Date.now() - mcpStart).toBeLessThan(1_000);

      const wrongMcpRes = await fetch(`${host.httpBase}/_internal/mcp/agents`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer still-wrong-mcp",
        },
        body: "{}",
      });
      expect([401, 429]).toContain(wrongMcpRes.status);

      // Wrong-password WS client is still rejected (401/incorrect_password or 1013).
      const wrongWs = await connectClient(host.address, "direct", {
        password: "still-wrong-password",
      });
      expect(wrongWs.outcome).toMatch(/incorrect_password|1013/);
      wrongWs.close();

      // Remote Owner can rotate the password quickly despite the ongoing HTTP flood.
      const rotateStart = Date.now();
      const rotated = await owner.setDaemonPassword({
        password: "rotated-host-password",
        currentPassword: HOST_PASSWORD,
      });
      expect(rotated.passwordConfigured).toBe(true);
      expect(Date.now() - rotateStart).toBeLessThan(2_000);
    } finally {
      await httpFlood.stop();
      await owner.close();
    }
  }, 45_000);

  test("cold-start distinct-IP isolation and PASEO_PASSWORD boot-time immunity under flood", async () => {
    // 1. Cold host loaded from config.json hash (0 prior valid logins).
    const coldHost = await startRealHost({ password: HOST_PASSWORD });
    hosts.push(coldHost);

    // Attacker floods from IP A (via trusted loopback proxy header).
    const ipAFlood = startHttpWrongPasswordFlood(`${coldHost.httpBase}/api/status`, 12, {
      "X-Forwarded-For": "198.51.100.10",
    });
    try {
      await waitUntil(() => ipAFlood.statuses.includes(429), 15_000);

      // Legitimate cold-start caller from distinct IP B succeeds without waiting on IP A's backoff.
      const ipBStart = Date.now();
      const resB = await fetch(`${coldHost.httpBase}/api/status`, {
        headers: {
          Authorization: `Bearer ${HOST_PASSWORD}`,
          "X-Forwarded-For": "198.51.100.20",
        },
      });
      expect(resB.status).toBe(200);
      expect(Date.now() - ipBStart).toBeLessThan(2_000);
    } finally {
      await ipAFlood.stop();
    }

    // 2. Host booted with PASEO_PASSWORD is already warm at boot (0 prior logins).
    const envHost = await startRealHost({ envPassword: HOST_PASSWORD });
    hosts.push(envHost);

    const bootFlood = startWrongPasswordFlood(envHost.address, "direct", 16, 0);
    try {
      await waitUntil(() => bootFlood.hasThrottledOutcome, 15_000);

      const start = Date.now();
      const legit = await connectClient(envHost.address, "direct", {
        password: HOST_PASSWORD,
        keepsHostPassword: true,
      });
      const elapsedMs = Date.now() - start;
      legit.close();
      expect(legit.outcome).toBe("owner");
      expect(elapsedMs).toBeLessThan(1_000);
    } finally {
      await bootFlood.stop();
    }
  }, 45_000);

  test("30 devices reconnecting simultaneously with the right password all succeed on the first try", async () => {
    const host = await startRealHost({ password: HOST_PASSWORD });
    hosts.push(host);

    const warmup = await connectClient(host.address, "direct", {
      password: HOST_PASSWORD,
      keepsHostPassword: true,
    });
    expect(warmup.outcome).toBe("owner");
    warmup.close();

    const start = Date.now();
    const connections = await Promise.all(
      Array.from({ length: 30 }, () =>
        connectClient(host.address, "direct", {
          password: HOST_PASSWORD,
          key: createDeviceKey(),
          keepsHostPassword: true,
        }),
      ),
    );
    const elapsedMs = Date.now() - start;

    try {
      const outcomes = connections.map((c) => c.outcome);
      expect(outcomes.filter((o) => o === "owner")).toHaveLength(30);
      expect(outcomes.filter((o) => o.includes("1013"))).toHaveLength(0);
      expect(elapsedMs).toBeLessThan(3_000);
    } finally {
      for (const conn of connections) {
        conn.close();
      }
    }
  }, 30_000);
});
