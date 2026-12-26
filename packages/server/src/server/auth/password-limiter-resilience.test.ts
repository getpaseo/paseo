import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, describe, expect, test } from "vitest";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { hashDaemonPassword } from "../auth.js";
import { loadConfig } from "../config.js";
import {
  connectClient,
  createDeviceKey,
  type DaemonAddress,
  type Route,
} from "../test-utils/admission-client.js";
import {
  createAdmissionHosts,
  createCountingPassword,
  type RunningHost,
} from "../test-utils/admission-host.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { gate } from "../test-utils/gate.js";

const HOST_PASSWORD = "correct-host-password";
const WRONG_PASSWORD = "wrong-host-password";

const MCP_INIT_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test", version: "1.0.0" },
  },
});

const hosts = createAdmissionHosts();
const extraTempDirs: string[] = [];

afterEach(async () => {
  await hosts.stopAll();
  await Promise.all(extraTempDirs.splice(0).map((dir) => removeTempDir(dir)));
});

afterAll(() => hosts.dispose());

async function startPasswordHost(options: {
  password?: string;
  envPassword?: string;
  mcpEnabled?: boolean;
}): Promise<RunningHost> {
  if (options.envPassword !== undefined) {
    const dir = await createTempDir("paseo-env-config-", { cleanup: "manual" });
    extraTempDirs.push(dir);
    await writeFile(path.join(dir, "config.json"), JSON.stringify({ version: 1 }));
    const { auth } = loadConfig(dir, { env: { PASEO_PASSWORD: options.envPassword } });
    return hosts.startEmpty({
      auth,
      mcpEnabled: options.mcpEnabled,
      trustedProxies: ["loopback"],
    });
  }
  return hosts.startEmpty({
    auth:
      options.password !== undefined
        ? { password: hashDaemonPassword(options.password), managedByEnv: false }
        : undefined,
    mcpEnabled: options.mcpEnabled,
    trustedProxies: ["loopback"],
  });
}

function startWrongPasswordFlood(
  address: DaemonAddress,
  route: Exclude<Route, "socket">,
  concurrency: number,
  retryDelayMs: number,
) {
  const state = { stopped: false, attempts: 0, throttledCount: 0 };
  const outcomes: string[] = [];
  const errors: unknown[] = [];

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
      } catch (error) {
        if (!state.stopped) {
          errors.push(error);
        }
      }
      if (!state.stopped && retryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
    }
  });

  return {
    get outcomes() {
      return outcomes;
    },
    get hasThrottledOutcome() {
      return state.throttledCount > 0;
    },
    get errors() {
      return errors;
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
  const errors: unknown[] = [];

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
      } catch (error) {
        if (!controller.signal.aborted) {
          errors.push(error);
        }
      }
    }
  });

  return {
    get statuses() {
      return statuses;
    },
    get errors() {
      return errors;
    },
    async stop() {
      controller.abort();
      await Promise.allSettled(workers);
    },
  };
}

async function waitUntil(
  predicate: () => boolean,
  getErrors?: () => readonly unknown[],
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const errors = getErrors?.();
    if (errors && errors.length > 0) {
      throw new Error(`Flood worker failed unexpectedly: ${String(errors[0])}`);
    }
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("password limiter resilience under real host load", () => {
  test("warm valid logins bypass a completely saturated slow limiter across WS, relay, HTTP, MCP, and setPassword", async () => {
    const slotsHeld = gate(2);

    const { auth } = createCountingPassword(HOST_PASSWORD, {
      limiter: { maxConcurrent: 2, maxQueued: 0 },
      beforeCompare: async (candidate) => {
        if (candidate !== HOST_PASSWORD) {
          await slotsHeld.pass();
        }
      },
    });
    const host = await hosts.startEmpty({
      auth,
      mcpEnabled: true,
      trustedProxies: ["loopback"],
    });
    const wsUrl = `ws://127.0.0.1:${host.port}/ws`;
    const httpBase = `http://127.0.0.1:${host.port}`;

    // Warm the verified-password fast path and keep an authenticated remote Owner session.
    const owner = new DaemonClient({
      url: wsUrl,
      clientId: "owner-held-test",
      password: HOST_PASSWORD,
      reconnect: { enabled: false },
    });
    await owner.connect();

    // Deterministically occupy both bcrypt concurrency slots with wrong-password attempts.
    const holderA = connectClient(host, "direct", { password: "wrong-a" });
    const holderB = connectClient(host, "relay", { password: "wrong-b" });
    try {
      await slotsHeld.entered;

      // Another wrong password fails fast with 1013 because both slots are occupied and maxQueued=0.
      const throttledWrong = await connectClient(host, "direct", { password: "wrong-c" });
      expect(throttledWrong.outcome).toBe("closed 1013 Too many password attempts");
      throttledWrong.close();

      // While both slow slots remain blocked indefinitely, every warm valid surface still succeeds.
      const directCurrent = await connectClient(host, "direct", {
        password: HOST_PASSWORD,
        key: createDeviceKey(),
        keepsHostPassword: true,
      });
      expect(directCurrent.outcome).toBe("owner");
      directCurrent.close();

      const directKeyless = await connectClient(host, "direct", { password: HOST_PASSWORD });
      expect(directKeyless.outcome).toBe("owner");
      directKeyless.close();

      const relayValid = await connectClient(host, "relay", {
        password: HOST_PASSWORD,
        keepsHostPassword: true,
      });
      expect(relayValid.outcome).toBe("owner");
      relayValid.close();

      expect(await host.httpStatus("direct", HOST_PASSWORD)).toBe(200);
      expect(await host.httpStatus("direct", "wrong-http")).toBe(429);

      const mcpValid = await fetch(`${httpBase}/_internal/mcp/agents`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          Authorization: `Bearer ${HOST_PASSWORD}`,
        },
        body: MCP_INIT_BODY,
      });
      expect(mcpValid.status).toBe(200);

      const rotated = await owner.setDaemonPassword({
        password: "rotated-while-held",
        currentPassword: HOST_PASSWORD,
      });
      expect(rotated.passwordConfigured).toBe(true);
    } finally {
      slotsHeld.release();
      await Promise.allSettled([holderA, holderB, owner.close()]);
    }
  }, 30_000);

  test("direct WS wrong-password floods (3 every 1.5s and 24 non-stop) do not block legitimate current or keyless clients", async () => {
    const host = await startPasswordHost({ password: HOST_PASSWORD });
    const wsUrl = `ws://127.0.0.1:${host.port}/ws`;

    const warmup = await connectClient(host, "direct", {
      password: HOST_PASSWORD,
      keepsHostPassword: true,
    });
    expect(warmup.outcome).toBe("owner");
    warmup.close();

    // 1. 3 wrong-password clients retrying every 1.5s (previously caused 15s handshake timeout).
    const steadyFlood = startWrongPasswordFlood(host, "direct", 3, 1_500);
    try {
      await waitUntil(
        () => steadyFlood.outcomes.length >= 6,
        () => steadyFlood.errors,
        15_000,
      );

      const currentClient = new DaemonClient({
        url: wsUrl,
        clientId: "current-app-steady",
        password: HOST_PASSWORD,
        reconnect: { enabled: false },
      });
      await currentClient.connect();
      await currentClient.close();

      const keyless = await connectClient(host, "direct", { password: HOST_PASSWORD });
      keyless.close();
      expect(keyless.outcome).toBe("owner");
    } finally {
      await steadyFlood.stop();
    }
    expect(steadyFlood.errors).toEqual([]);

    // 2. 24 non-stop wrong-password clients (previously returned immediate 1013 to valid devices).
    const heavyFlood = startWrongPasswordFlood(host, "direct", 24, 0);
    try {
      await waitUntil(
        () => heavyFlood.hasThrottledOutcome,
        () => heavyFlood.errors,
        15_000,
      );

      const current = await connectClient(host, "direct", {
        password: HOST_PASSWORD,
        key: createDeviceKey(),
        keepsHostPassword: true,
      });
      current.close();
      expect(current.outcome).toBe("owner");

      const keyless = await connectClient(host, "direct", { password: HOST_PASSWORD });
      keyless.close();
      expect(keyless.outcome).toBe("owner");
    } finally {
      await heavyFlood.stop();
    }
    expect(heavyFlood.errors).toEqual([]);
  }, 45_000);

  test("relay WS wrong-password flood does not block legitimate current or keyless clients over relay", async () => {
    const host = await startPasswordHost({ password: HOST_PASSWORD });

    const warmup = await connectClient(host, "relay", {
      password: HOST_PASSWORD,
      keepsHostPassword: true,
    });
    expect(warmup.outcome).toBe("owner");
    warmup.close();

    const relayFlood = startWrongPasswordFlood(host, "relay", 12, 0);
    try {
      await waitUntil(
        () => relayFlood.hasThrottledOutcome,
        () => relayFlood.errors,
        15_000,
      );

      const current = await connectClient(host, "relay", {
        password: HOST_PASSWORD,
        key: createDeviceKey(),
        keepsHostPassword: true,
      });
      current.close();
      expect(current.outcome).toBe("owner");

      const keyless = await connectClient(host, "relay", { password: HOST_PASSWORD });
      keyless.close();
      expect(keyless.outcome).toBe("owner");
    } finally {
      await relayFlood.stop();
    }
    expect(relayFlood.errors).toEqual([]);
  }, 45_000);

  test("cross-surface HTTP flood does not block legitimate WS, relay, HTTP, MCP, or remote setPassword while rejecting wrong callers", async () => {
    const host = await startPasswordHost({ password: HOST_PASSWORD, mcpEnabled: true });
    const wsUrl = `ws://127.0.0.1:${host.port}/ws`;
    const httpBase = `http://127.0.0.1:${host.port}`;

    const owner = new DaemonClient({
      url: wsUrl,
      clientId: "remote-owner",
      password: HOST_PASSWORD,
      reconnect: { enabled: false },
    });
    await owner.connect();

    const httpFlood = startHttpWrongPasswordFlood(`${httpBase}/api/status`, 16);
    try {
      await waitUntil(
        () => httpFlood.statuses.includes(429),
        () => httpFlood.errors,
        15_000,
      );
      expect(httpFlood.statuses.includes(401)).toBe(true);

      const direct = await connectClient(host, "direct", {
        password: HOST_PASSWORD,
        keepsHostPassword: true,
      });
      expect(direct.outcome).toBe("owner");
      direct.close();

      const relayConn = await connectClient(host, "relay", {
        password: HOST_PASSWORD,
        keepsHostPassword: true,
      });
      expect(relayConn.outcome).toBe("owner");
      relayConn.close();

      expect(await host.httpStatus("direct", HOST_PASSWORD)).toBe(200);

      const mcpRes = await fetch(`${httpBase}/_internal/mcp/agents`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          Authorization: `Bearer ${HOST_PASSWORD}`,
        },
        body: MCP_INIT_BODY,
      });
      expect(mcpRes.status).toBe(200);

      const wrongMcpRes = await fetch(`${httpBase}/_internal/mcp/agents`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer still-wrong-mcp",
        },
        body: "{}",
      });
      expect([401, 429]).toContain(wrongMcpRes.status);

      const wrongWs = await connectClient(host, "direct", { password: "still-wrong-password" });
      expect(wrongWs.outcome).toMatch(/incorrect_password|1013/);
      wrongWs.close();

      const rotated = await owner.setDaemonPassword({
        password: "rotated-host-password",
        currentPassword: HOST_PASSWORD,
      });
      expect(rotated.passwordConfigured).toBe(true);
    } finally {
      await httpFlood.stop();
      await owner.close();
    }
    expect(httpFlood.errors).toEqual([]);
  }, 45_000);

  test("cold-start distinct-IP isolation and PASEO_PASSWORD boot-time immunity under flood", async () => {
    // 1. Cold host: hold IP A inside backoff sleep (fixed clock so runner pauses cannot expire the
    // 500 ms window) and prove IP B succeeds before IP A is released.
    const sleepGate = gate(1);
    const { auth } = createCountingPassword(HOST_PASSWORD, {
      limiter: {
        now: () => 10_000,
        sleep: () => sleepGate.pass(),
      },
    });
    const coldHost = await hosts.startEmpty({
      auth,
      trustedProxies: ["loopback"],
    });
    const coldHttpBase = `http://127.0.0.1:${coldHost.port}`;

    // 4 wrong attempts from IP A push attempt 5 into backoff sleep.
    for (let i = 0; i < 4; i++) {
      const res = await fetch(`${coldHttpBase}/api/status`, {
        headers: {
          Authorization: `Bearer ${WRONG_PASSWORD}-${i}`,
          "X-Forwarded-For": "198.51.100.10",
        },
      });
      expect(res.status).toBe(401);
    }

    const sleepingIpA = fetch(`${coldHttpBase}/api/status`, {
      headers: {
        Authorization: `Bearer ${WRONG_PASSWORD}-sleep`,
        "X-Forwarded-For": "198.51.100.10",
      },
    });
    try {
      await sleepGate.enteredDuring(sleepingIpA.then((res) => res.status));

      // Another request from IP A fails fast with 429 while attempt 5 stays held in sleep.
      const throttledIpA = await fetch(`${coldHttpBase}/api/status`, {
        headers: {
          Authorization: `Bearer ${WRONG_PASSWORD}-concurrent`,
          "X-Forwarded-For": "198.51.100.10",
        },
      });
      expect(throttledIpA.status).toBe(429);

      // Distinct IP B succeeds on cold start BEFORE IP A's sleep is released (proves distinct buckets).
      const resB = await fetch(`${coldHttpBase}/api/status`, {
        headers: {
          Authorization: `Bearer ${HOST_PASSWORD}`,
          "X-Forwarded-For": "198.51.100.20",
        },
      });
      expect(resB.status).toBe(200);
    } finally {
      sleepGate.release();
    }
    expect((await sleepingIpA).status).toBe(401);

    // 2. Host booted with PASEO_PASSWORD is already warm at boot (0 prior logins).
    const envHost = await startPasswordHost({ envPassword: HOST_PASSWORD });

    const bootFlood = startWrongPasswordFlood(envHost, "direct", 16, 0);
    try {
      await waitUntil(
        () => bootFlood.hasThrottledOutcome,
        () => bootFlood.errors,
        15_000,
      );

      const legit = await connectClient(envHost, "direct", {
        password: HOST_PASSWORD,
        keepsHostPassword: true,
      });
      legit.close();
      expect(legit.outcome).toBe("owner");
    } finally {
      await bootFlood.stop();
    }
    expect(bootFlood.errors).toEqual([]);
  }, 45_000);

  test("30 devices reconnecting simultaneously on a cold host all succeed on the first try", async () => {
    // Cold host (0 prior logins): all 30 devices coalesce onto one bcrypt check with 0 1013s.
    const host = await startPasswordHost({ password: HOST_PASSWORD });

    const connections = await Promise.all(
      Array.from({ length: 30 }, () =>
        connectClient(host, "direct", {
          password: HOST_PASSWORD,
          key: createDeviceKey(),
          keepsHostPassword: true,
        }),
      ),
    );

    try {
      const outcomes = connections.map((c) => c.outcome);
      expect(outcomes.filter((o) => o === "owner")).toHaveLength(30);
      expect(outcomes.filter((o) => o.includes("1013"))).toHaveLength(0);
    } finally {
      for (const conn of connections) {
        conn.close();
      }
    }
  }, 30_000);
});
