import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { DaemonInstance } from "@getpaseo/server/daemon-control";
import { describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import {
  buildStatusRequestOptions,
  parseDaemonStatusPayload,
  parseHttpStatusResponse,
  parseLocalDaemonHttpTarget,
  parseWsHelloServerInfoMessage,
  probeLocalDaemonHttpStatus,
  probeLocalDaemonPasswordWsStatus,
  resolveLocalDaemonStatus,
  shouldRestartDaemonForVersion,
  type LocalDaemonHttpProbeInput,
  type LocalDaemonHttpProbeResult,
  type LocalDaemonPasswordProbeInput,
  type LocalDaemonStatusDeps,
} from "./daemon-status.js";

function createInstance(overrides: Partial<DaemonInstance> = {}): DaemonInstance {
  return {
    pid: 4242,
    startedAt: "2026-12-08T10:00:00.000Z",
    hostname: "dev-machine",
    uid: 1000,
    listen: "127.0.0.1:6799",
    serverId: "srv_live",
    desktopManaged: true,
    ...overrides,
  };
}

function createFakeDeps(overrides: Partial<LocalDaemonStatusDeps> = {}) {
  const probeCalls: LocalDaemonHttpProbeInput[] = [];
  const passwordProbeCalls: LocalDaemonPasswordProbeInput[] = [];
  const logs: Array<{ message: string; details?: Record<string, unknown> }> = [];
  const deps: LocalDaemonStatusDeps = {
    home: "/tmp/paseo-home",
    getOwnedInstance: () => null,
    readInstance: async () => null,
    readLocalCredential: () => null,
    readDaemonPassword: () => null,
    probeHttp: async (input) => {
      probeCalls.push(input);
      return {
        kind: "ok",
        info: { serverId: "srv_live", version: "0.20.2", hostname: "live-host" },
      };
    },
    probePassword: async (input) => {
      passwordProbeCalls.push(input);
      return {
        kind: "ok",
        info: { serverId: "srv_live", version: "0.20.2", hostname: "live-host" },
      };
    },
    log: (message, details) => logs.push({ message, details }),
    ...overrides,
  };
  return { deps, probeCalls, passwordProbeCalls, logs };
}

describe("parseLocalDaemonHttpTarget", () => {
  it("parses TCP IPv4, IPv6, numeric port, and wildcard bind addresses", () => {
    expect(parseLocalDaemonHttpTarget("127.0.0.1:6767")).toEqual({
      kind: "tcp",
      hostname: "127.0.0.1",
      port: 6767,
    });
    expect(parseLocalDaemonHttpTarget("0.0.0.0:6767")).toEqual({
      kind: "tcp",
      hostname: "127.0.0.1",
      port: 6767,
    });
    expect(parseLocalDaemonHttpTarget("[::1]:6767")).toEqual({
      kind: "tcp",
      hostname: "::1",
      port: 6767,
    });
    expect(parseLocalDaemonHttpTarget("[::]:6767")).toEqual({
      kind: "tcp",
      hostname: "::1",
      port: 6767,
    });
    expect(parseLocalDaemonHttpTarget("tcp://localhost:6791")).toEqual({
      kind: "tcp",
      hostname: "localhost",
      port: 6791,
    });
    expect(parseLocalDaemonHttpTarget("6791")).toEqual({
      kind: "tcp",
      hostname: "127.0.0.1",
      port: 6791,
    });
    expect(parseLocalDaemonHttpTarget("a:1")).toEqual({
      kind: "tcp",
      hostname: "a",
      port: 1,
    });
    expect(parseLocalDaemonHttpTarget("127.0.0.1:65535")).toEqual({
      kind: "tcp",
      hostname: "127.0.0.1",
      port: 65535,
    });
    expect(parseLocalDaemonHttpTarget("constructor:6767")).toEqual({
      kind: "tcp",
      hostname: "constructor",
      port: 6767,
    });
    expect(parseLocalDaemonHttpTarget("toString:6767")).toEqual({
      kind: "tcp",
      hostname: "tostring",
      port: 6767,
    });
  });

  it("parses Unix sockets, tilde socket paths, and Windows named pipes", () => {
    expect(parseLocalDaemonHttpTarget("/tmp/paseo.sock")).toEqual({
      kind: "socket",
      socketPath: "/tmp/paseo.sock",
    });
    expect(parseLocalDaemonHttpTarget("unix:///tmp/paseo.sock")).toEqual({
      kind: "socket",
      socketPath: "/tmp/paseo.sock",
    });
    const expectedHomeSock = path.join(homedir(), "paseo.sock");
    expect(parseLocalDaemonHttpTarget("~/paseo.sock")).toEqual({
      kind: "socket",
      socketPath: expectedHomeSock,
    });
    expect(parseLocalDaemonHttpTarget("unix://~/paseo.sock")).toEqual({
      kind: "socket",
      socketPath: expectedHomeSock,
    });
    expect(parseLocalDaemonHttpTarget("\\\\.\\pipe\\paseo")).toEqual({
      kind: "socket",
      socketPath: "\\\\.\\pipe\\paseo",
    });
    expect(parseLocalDaemonHttpTarget("pipe://\\\\.\\pipe\\paseo")).toEqual({
      kind: "socket",
      socketPath: "\\\\.\\pipe\\paseo",
    });
  });

  it("rejects malformed, out-of-range, or non-local listen strings", () => {
    expect(parseLocalDaemonHttpTarget("")).toBeNull();
    expect(parseLocalDaemonHttpTarget("127.0.0.1:0")).toBeNull();
    expect(parseLocalDaemonHttpTarget("127.0.0.1:70000")).toBeNull();
    expect(parseLocalDaemonHttpTarget("[::1:6767")).toBeNull();
    expect(parseLocalDaemonHttpTarget("unix://")).toBeNull();
    expect(parseLocalDaemonHttpTarget("pipe://")).toBeNull();
    expect(parseLocalDaemonHttpTarget("~")).toBeNull();
    expect(parseLocalDaemonHttpTarget("unix://~")).toBeNull();
    expect(parseLocalDaemonHttpTarget("not-a-listen")).toBeNull();
    expect(parseLocalDaemonHttpTarget(":6767")).toBeNull();
    expect(parseLocalDaemonHttpTarget("bad host:6767")).toBeNull();
    expect(parseLocalDaemonHttpTarget("ssh://example.com")).toBeNull();
    expect(parseLocalDaemonHttpTarget("ws://127.0.0.1:6767/ws")).toBeNull();
    expect(parseLocalDaemonHttpTarget("ws://constructor:6767")).toBeNull();
    expect(parseLocalDaemonHttpTarget("tcp://localhost:6767?ssl=true")).toBeNull();
  });
});

describe("parseDaemonStatusPayload and parseHttpStatusResponse", () => {
  it("parses a valid /api/status server_info response", () => {
    const body = JSON.stringify({
      status: "server_info",
      serverId: "srv_abc",
      hostname: "workstation",
      version: "0.20.2",
    });
    expect(parseHttpStatusResponse(200, body)).toEqual({
      kind: "ok",
      info: { serverId: "srv_abc", version: "0.20.2", hostname: "workstation" },
    });
  });

  it("treats missing or blank hostname as null while requiring serverId and version", () => {
    expect(
      parseDaemonStatusPayload({
        status: "server_info",
        serverId: "srv_abc",
        version: "0.20.2",
      }),
    ).toEqual({ serverId: "srv_abc", version: "0.20.2", hostname: null });
    expect(
      parseDaemonStatusPayload({
        status: "server_info",
        serverId: "srv_abc",
        version: "0.20.2",
        hostname: "   ",
      }),
    ).toEqual({ serverId: "srv_abc", version: "0.20.2", hostname: null });
    expect(
      parseDaemonStatusPayload({
        status: "server_info",
        serverId: "srv_abc",
        version: "0.20.2",
        hostname: "h",
      }),
    ).toEqual({ serverId: "srv_abc", version: "0.20.2", hostname: "h" });
    expect(
      parseDaemonStatusPayload({ status: "server_info", serverId: "srv_abc", version: "" }),
    ).toBeNull();
    expect(
      parseDaemonStatusPayload({ status: "ok", serverId: "srv_abc", version: "0.20.2" }),
    ).toBeNull();
  });

  it("rejects non-200 HTTP responses, invalid JSON, and non-Paseo payloads", () => {
    expect(parseHttpStatusResponse(401, '{"error":"Unauthorized"}')).toEqual({
      kind: "failed",
      reason: "HTTP 401 from /api/status",
      statusCode: 401,
    });
    expect(parseHttpStatusResponse(200, "not-json")).toEqual({
      kind: "failed",
      reason: "Invalid JSON from /api/status",
    });
    expect(parseHttpStatusResponse(200, '{"status":"ok"}')).toEqual({
      kind: "failed",
      reason: "Unexpected /api/status payload",
    });
  });

  it("parses WebSocket hello server_info status frames and errors", () => {
    expect(
      parseWsHelloServerInfoMessage(
        JSON.stringify({
          type: "session",
          message: {
            type: "status",
            payload: {
              status: "server_info",
              serverId: "srv_ws",
              hostname: "ws-box",
              version: "0.20.2",
            },
          },
        }),
      ),
    ).toEqual({
      kind: "ok",
      info: { serverId: "srv_ws", version: "0.20.2", hostname: "ws-box" },
    });
    expect(
      parseWsHelloServerInfoMessage(JSON.stringify({ type: "error", message: "Unauthorized" })),
    ).toEqual({ kind: "failed", reason: "Unauthorized" });
    expect(parseWsHelloServerInfoMessage("not-json")).toEqual({
      kind: "failed",
      reason: "Invalid JSON from WebSocket /ws",
    });
    expect(parseWsHelloServerInfoMessage(JSON.stringify({ type: "pong" }))).toBeNull();
  });

  it("builds HTTP request options with bearer auth only when a credential exists", () => {
    expect(
      buildStatusRequestOptions({ kind: "tcp", hostname: "127.0.0.1", port: 6791 }, "secret-token"),
    ).toEqual({
      method: "GET",
      path: "/api/status",
      hostname: "127.0.0.1",
      port: 6791,
      headers: {
        accept: "application/json",
        connection: "close",
        authorization: "Bearer secret-token",
      },
    });
    expect(buildStatusRequestOptions({ kind: "socket", socketPath: "/tmp/p.sock" }, null)).toEqual({
      method: "GET",
      path: "/api/status",
      socketPath: "/tmp/p.sock",
      headers: {
        accept: "application/json",
        connection: "close",
      },
    });
  });
});

describe("resolveLocalDaemonStatus", () => {
  it("reports stopped without probing HTTP when no live lock exists", async () => {
    const { deps, probeCalls } = createFakeDeps();

    const status = await resolveLocalDaemonStatus(deps);

    expect(status).toEqual({
      serverId: "",
      status: "stopped",
      listen: null,
      hostname: null,
      pid: null,
      home: "/tmp/paseo-home",
      version: null,
      desktopManaged: false,
      ownedByDesktop: false,
      startedAt: null,
      error: null,
    });
    expect(probeCalls).toEqual([]);
  });

  it("reports starting without probing HTTP while the daemon has not published a listen address", async () => {
    const instance = createInstance({ listen: null, serverId: null });
    const { deps, probeCalls } = createFakeDeps({
      getOwnedInstance: () => instance,
      readInstance: async () => instance,
    });

    const status = await resolveLocalDaemonStatus(deps);

    expect(status).toEqual({
      serverId: "",
      status: "starting",
      listen: null,
      hostname: null,
      pid: 4242,
      home: "/tmp/paseo-home",
      version: null,
      desktopManaged: true,
      ownedByDesktop: true,
      startedAt: instance.startedAt,
      error: null,
    });
    expect(probeCalls).toEqual([]);
  });

  it("returns verified identity and version from /api/status with local credential", async () => {
    const instance = createInstance({ serverId: "srv_live", hostname: "lock-host" });
    const { deps, probeCalls } = createFakeDeps({
      getOwnedInstance: () => instance,
      readInstance: async () => instance,
      readLocalCredential: (_home, listen) => (listen === "127.0.0.1:6799" ? "tok_local" : null),
      probeHttp: async (input) => {
        probeCalls.push(input);
        return {
          kind: "ok",
          info: { serverId: "srv_live", version: "0.19.1", hostname: "live-host" },
        };
      },
    });

    const status = await resolveLocalDaemonStatus(deps);

    expect(probeCalls).toEqual([
      { listen: "127.0.0.1:6799", bearerToken: "tok_local", timeoutMs: 5_000 },
    ]);
    expect(status).toEqual({
      serverId: "srv_live",
      status: "running",
      listen: "127.0.0.1:6799",
      hostname: "live-host",
      pid: 4242,
      home: "/tmp/paseo-home",
      version: "0.19.1",
      desktopManaged: true,
      ownedByDesktop: true,
      startedAt: instance.startedAt,
      error: null,
    });
    expect(shouldRestartDaemonForVersion(status, "0.20.2")).toBe(true);
    expect(shouldRestartDaemonForVersion(status, "v0.19.1")).toBe(false);
    expect(shouldRestartDaemonForVersion({ ...status, version: null }, "0.20.2")).toBe(false);
    expect(shouldRestartDaemonForVersion({ ...status, desktopManaged: false }, "0.20.2")).toBe(
      false,
    );
  });

  it("rejects a stale lock whose PID was reused when the HTTP probe cannot verify a Paseo daemon", async () => {
    const instance = createInstance();
    const failedProbe: LocalDaemonHttpProbeResult = {
      kind: "failed",
      reason: "connect ECONNREFUSED 127.0.0.1:6799",
    };
    const { deps } = createFakeDeps({
      readInstance: async () => instance,
      probeHttp: async () => failedProbe,
      log: undefined,
    });

    const status = await resolveLocalDaemonStatus(deps);

    expect(status).toEqual({
      serverId: "",
      status: "errored",
      listen: null,
      hostname: null,
      pid: null,
      home: "/tmp/paseo-home",
      version: null,
      desktopManaged: false,
      ownedByDesktop: false,
      startedAt: null,
      error:
        "Daemon at 127.0.0.1:6799 failed status verification: connect ECONNREFUSED 127.0.0.1:6799",
    });
  });

  it("rejects a daemon listening on the port whose serverId does not match the lock", async () => {
    const instance = createInstance({ serverId: "srv_expected" });
    const { deps } = createFakeDeps({
      readInstance: async () => instance,
      probeHttp: async () => ({
        kind: "ok",
        info: { serverId: "srv_different", version: "0.20.2", hostname: "other" },
      }),
    });

    const status = await resolveLocalDaemonStatus(deps);

    expect(status.status).toBe("errored");
    expect(status.error).toContain("srv_different");
    expect(status.error).toContain("srv_expected");
  });

  it("reports errored instead of running when the supervisor is replaced mid-probe", async () => {
    const original = createInstance({ pid: 4242, startedAt: "2026-12-08T10:00:00.000Z" });
    const replacement = createInstance({ pid: 5151, startedAt: "2026-12-08T10:01:00.000Z" });
    let reads = 0;
    const { deps } = createFakeDeps({
      readInstance: async () => {
        reads += 1;
        return reads === 1 ? original : replacement;
      },
    });

    const status = await resolveLocalDaemonStatus(deps);

    expect(status.status).toBe("errored");
    expect(status.error).toContain("replaced");
  });

  it("reports stopped when the daemon exits while the HTTP probe is in flight", async () => {
    const instance = createInstance();
    let reads = 0;
    const { deps } = createFakeDeps({
      readInstance: async () => {
        reads += 1;
        return reads === 1 ? instance : null;
      },
      probeHttp: async () => ({ kind: "failed", reason: "socket hang up" }),
    });

    const status = await resolveLocalDaemonStatus(deps);

    expect(status.status).toBe("stopped");
    expect(status.pid).toBeNull();
    expect(status.error).toBeNull();
  });

  it("reports starting when the supervisor clears listen to restart a worker mid-probe", async () => {
    const running = createInstance({ listen: "127.0.0.1:6799" });
    const restarting = createInstance({ listen: null, serverId: null });
    let reads = 0;
    const { deps } = createFakeDeps({
      getOwnedInstance: () => running,
      readInstance: async () => {
        reads += 1;
        return reads === 1 ? running : restarting;
      },
      probeHttp: async () => ({ kind: "failed", reason: "socket hang up" }),
    });

    const status = await resolveLocalDaemonStatus(deps);

    expect(status.status).toBe("starting");
    expect(status.pid).toBe(4242);
    expect(status.ownedByDesktop).toBe(true);
    expect(status.error).toBeNull();
  });

  it("accepts a verified /api/status serverId when an older lock omits serverId", async () => {
    const legacyLock = createInstance({ serverId: undefined });
    const { deps } = createFakeDeps({
      readInstance: async () => legacyLock,
      probeHttp: async () => ({
        kind: "ok",
        info: { serverId: "srv_from_http", version: "0.18.0", hostname: null },
      }),
    });

    const status = await resolveLocalDaemonStatus(deps);

    expect(status).toMatchObject({
      status: "running",
      serverId: "srv_from_http",
      version: "0.18.0",
      hostname: "dev-machine",
      error: null,
    });
  });

  it("re-probes the new port when a port-0 worker restarts on a new listen mid-probe", async () => {
    const oldPort = createInstance({ listen: "127.0.0.1:50001", serverId: "srv_live" });
    const newPort = createInstance({ listen: "127.0.0.1:50002", serverId: "srv_live" });
    const reads = [oldPort, newPort, newPort];
    let readIndex = 0;
    const { deps, probeCalls } = createFakeDeps({
      readInstance: async () => reads[readIndex++] ?? newPort,
      readLocalCredential: (_home, listen) => `tok_${listen}`,
      probeHttp: async (input) => {
        probeCalls.push(input);
        return {
          kind: "ok",
          info: {
            serverId: "srv_live",
            version: input.listen === "127.0.0.1:50002" ? "0.20.3" : "0.20.2",
            hostname: "live-host",
          },
        };
      },
    });

    const status = await resolveLocalDaemonStatus(deps);

    expect(probeCalls).toEqual([
      { listen: "127.0.0.1:50001", bearerToken: "tok_127.0.0.1:50001", timeoutMs: 5_000 },
      { listen: "127.0.0.1:50002", bearerToken: "tok_127.0.0.1:50002", timeoutMs: 5_000 },
    ]);
    expect(status).toMatchObject({
      status: "running",
      listen: "127.0.0.1:50002",
      version: "0.20.3",
      serverId: "srv_live",
      error: null,
    });
  });

  it("reports starting when the worker keeps changing listen across re-probes", async () => {
    const first = createInstance({ listen: "127.0.0.1:50001", serverId: "srv_live" });
    const second = createInstance({ listen: "127.0.0.1:50002", serverId: "srv_live" });
    const third = createInstance({ listen: "127.0.0.1:50003", serverId: "srv_live" });
    const reads = [first, second, third];
    let readIndex = 0;
    const { deps, probeCalls } = createFakeDeps({
      getOwnedInstance: () => first,
      readInstance: async () => reads[readIndex++] ?? third,
    });

    const status = await resolveLocalDaemonStatus(deps);

    expect(probeCalls).toHaveLength(2);
    expect(status).toMatchObject({
      status: "starting",
      listen: null,
      pid: 4242,
      ownedByDesktop: true,
      error: null,
    });
  });

  it("reflects ownership acquired while the status probe is in flight", async () => {
    const instance = createInstance({ serverId: "srv_live" });
    let owned: DaemonInstance | null = null;
    const { deps } = createFakeDeps({
      getOwnedInstance: () => owned,
      readInstance: async () => instance,
      probeHttp: async () => {
        // Desktop acquires ownership while this status poll is awaiting HTTP.
        owned = instance;
        return {
          kind: "ok",
          info: { serverId: "srv_live", version: "0.20.2", hostname: "live-host" },
        };
      },
    });

    const status = await resolveLocalDaemonStatus(deps);

    expect(status.status).toBe("running");
    expect(status.ownedByDesktop).toBe(true);
  });

  it("prefers local-credential over PASEO_PASSWORD, and retries via probePassword on 401", async () => {
    const instance = createInstance({ serverId: "srv_live" });
    const {
      deps: localFirstDeps,
      probeCalls: localFirstCalls,
      passwordProbeCalls: localFirstPasswordCalls,
    } = createFakeDeps({
      readInstance: async () => instance,
      readLocalCredential: () => "tok_local_good",
      readDaemonPassword: () => "stale env pass",
    });

    const localFirst = await resolveLocalDaemonStatus(localFirstDeps);
    expect(localFirst.status).toBe("running");
    expect(localFirstCalls).toEqual([
      { listen: "127.0.0.1:6799", bearerToken: "tok_local_good", timeoutMs: 5_000 },
    ]);
    expect(localFirstPasswordCalls).toEqual([]);

    const {
      deps: fallbackDeps,
      probeCalls: fallbackCalls,
      passwordProbeCalls: fallbackPasswordCalls,
    } = createFakeDeps({
      readInstance: async () => instance,
      readLocalCredential: () => "tok_local_stale",
      readDaemonPassword: () => "good env pass with spaces",
      probeHttp: async (input) => {
        fallbackCalls.push(input);
        return { kind: "failed", reason: "HTTP 401 from /api/status", statusCode: 401 };
      },
    });

    const retried = await resolveLocalDaemonStatus(fallbackDeps);
    expect(retried.status).toBe("running");
    expect(retried.version).toBe("0.20.2");
    expect(fallbackCalls).toEqual([
      { listen: "127.0.0.1:6799", bearerToken: "tok_local_stale", timeoutMs: 5_000 },
    ]);
    expect(fallbackPasswordCalls).toEqual([
      { listen: "127.0.0.1:6799", password: "good env pass with spaces", timeoutMs: 5_000 },
    ]);
  });

  it("does not send PASEO_PASSWORD on 401 retry when the lock changed during the first probe", async () => {
    const original = createInstance({ pid: 4242, startedAt: "2026-12-08T10:00:00.000Z" });
    const replacement = createInstance({ pid: 5151, startedAt: "2026-12-08T10:01:00.000Z" });
    let reads = 0;
    const { deps: replacedDeps, passwordProbeCalls: replacedPasswordCalls } = createFakeDeps({
      readInstance: async () => {
        reads += 1;
        return reads === 1 ? original : replacement;
      },
      readLocalCredential: () => "tok_local_stale",
      readDaemonPassword: () => "top secret password",
      probeHttp: async () => ({
        kind: "failed",
        reason: "HTTP 401 from /api/status",
        statusCode: 401,
      }),
    });

    const replacedStatus = await resolveLocalDaemonStatus(replacedDeps);
    expect(replacedStatus.status).toBe("errored");
    expect(replacedStatus.error).toContain("replaced");
    expect(replacedPasswordCalls).toEqual([]);

    const oldPort = createInstance({ listen: "127.0.0.1:50001", serverId: "srv_live" });
    const newPort = createInstance({ listen: "127.0.0.1:50002", serverId: "srv_live" });
    const portReads = [oldPort, newPort, newPort];
    let portReadIndex = 0;
    const {
      deps: reboundDeps,
      probeCalls: reboundHttpCalls,
      passwordProbeCalls: reboundPasswordCalls,
    } = createFakeDeps({
      readInstance: async () => portReads[portReadIndex++] ?? newPort,
      readLocalCredential: (_home, listen) => `tok_${listen}`,
      readDaemonPassword: () => "top secret password",
      probeHttp: async (input) => {
        reboundHttpCalls.push(input);
        if (input.listen === "127.0.0.1:50001") {
          return { kind: "failed", reason: "HTTP 401 from /api/status", statusCode: 401 };
        }
        return {
          kind: "ok",
          info: { serverId: "srv_live", version: "0.20.2", hostname: "live-host" },
        };
      },
    });

    const reboundStatus = await resolveLocalDaemonStatus(reboundDeps);
    expect(reboundStatus.status).toBe("running");
    expect(reboundStatus.listen).toBe("127.0.0.1:50002");
    expect(reboundPasswordCalls).toEqual([]);
  });

  it("reports errored when reading the lock fails", async () => {
    const { deps } = createFakeDeps({
      readInstance: async () => {
        throw new Error("Cannot read daemon state: invalid JSON");
      },
    });

    const status = await resolveLocalDaemonStatus(deps);

    expect(status.status).toBe("errored");
    expect(status.error).toBe("Cannot read daemon state: invalid JSON");
  });
});

function attachPasswordHelloHandler(wss: WebSocketServer, expectedPassword: string): void {
  wss.on("connection", (ws) => {
    ws.once("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as {
        type?: string;
        auth?: { kind?: string; password?: string };
      };
      if (
        msg.type === "hello" &&
        msg.auth?.kind === "password" &&
        msg.auth.password === expectedPassword
      ) {
        ws.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "status",
              payload: {
                status: "server_info",
                serverId: "srv_pw_auth",
                hostname: "protected-box",
                version: "0.20.2",
              },
            },
          }),
        );
        return;
      }
      ws.close(4001, "Unauthorized");
    });
  });
}

describe("probeLocalDaemonHttpStatus (loopback)", () => {
  it("sends the bearer token and reads /api/status over loopback HTTP on port 0", async () => {
    const received: Array<{ method?: string; url?: string; authorization?: string }> = [];
    const server = http.createServer((req, res) => {
      received.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          status: "server_info",
          serverId: "srv_loopback",
          hostname: "local-box",
          version: "0.20.2",
        }),
      );
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected TCP address");
      }

      const result = await probeLocalDaemonHttpStatus({
        listen: `127.0.0.1:${address.port}`,
        bearerToken: "tok_loopback_secret",
        timeoutMs: 2_000,
      });

      expect(received).toEqual([
        {
          method: "GET",
          url: "/api/status",
          authorization: "Bearer tok_loopback_secret",
        },
      ]);
      expect(result).toEqual({
        kind: "ok",
        info: {
          serverId: "srv_loopback",
          version: "0.20.2",
          hostname: "local-box",
        },
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("authenticates against a password-protected daemon using PASEO_PASSWORD with spaces over WebSocket hello", async () => {
    const expectedPassword = "my daemon password with spaces";
    const server = http.createServer((_req, res) => {
      // Mirrors extractHttpBearerToken rejecting whitespace tokens and missing creds with 401.
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
    });
    const wss = new WebSocketServer({ server, path: "/ws" });
    attachPasswordHelloHandler(wss, expectedPassword);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected TCP address");
      }
      const instance = createInstance({
        listen: `127.0.0.1:${address.port}`,
        serverId: "srv_pw_auth",
      });

      const unauthenticated = await resolveLocalDaemonStatus({
        home: "/tmp/paseo-home",
        getOwnedInstance: () => null,
        readInstance: async () => instance,
        readLocalCredential: () => null,
        readDaemonPassword: () => null,
        probeHttp: probeLocalDaemonHttpStatus,
        probePassword: probeLocalDaemonPasswordWsStatus,
        timeoutMs: 2_000,
      });
      expect(unauthenticated.status).toBe("errored");
      expect(unauthenticated.error).toContain("HTTP 401");

      const authenticatedMissingLocal = await resolveLocalDaemonStatus({
        home: "/tmp/paseo-home",
        getOwnedInstance: () => null,
        readInstance: async () => instance,
        readLocalCredential: () => null,
        readDaemonPassword: () => expectedPassword,
        probeHttp: probeLocalDaemonHttpStatus,
        probePassword: probeLocalDaemonPasswordWsStatus,
        timeoutMs: 2_000,
      });
      expect(authenticatedMissingLocal).toMatchObject({
        status: "running",
        serverId: "srv_pw_auth",
        hostname: "protected-box",
        version: "0.20.2",
        listen: `127.0.0.1:${address.port}`,
        error: null,
      });

      const authenticatedAfterLocal401 = await resolveLocalDaemonStatus({
        home: "/tmp/paseo-home",
        getOwnedInstance: () => null,
        readInstance: async () => instance,
        readLocalCredential: () => "stale_local_credential",
        readDaemonPassword: () => expectedPassword,
        probeHttp: probeLocalDaemonHttpStatus,
        probePassword: probeLocalDaemonPasswordWsStatus,
        timeoutMs: 2_000,
      });
      expect(authenticatedAfterLocal401).toMatchObject({
        status: "running",
        serverId: "srv_pw_auth",
        hostname: "protected-box",
        version: "0.20.2",
        error: null,
      });
    } finally {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("probes local-credential HTTP and whitespace PASEO_PASSWORD WebSocket over IPC (named pipe / Unix socket)", async () => {
    const expectedLocalToken = "tok_ipc_local_credential";
    const expectedPassword = "ipc daemon password with spaces";
    const tempDir =
      process.platform === "win32" ? null : mkdtempSync(path.join(tmpdir(), "paseo-ws-ipc-"));
    const ipcListen =
      process.platform === "win32"
        ? `\\\\.\\pipe\\paseo-status-probe-${process.pid}-${Date.now()}`
        : path.join(tempDir!, "paseo.sock");

    const server = http.createServer((req, res) => {
      if (
        req.url === "/api/status" &&
        req.headers.authorization === `Bearer ${expectedLocalToken}`
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            status: "server_info",
            serverId: "srv_pw_auth",
            hostname: "ipc-box",
            version: "0.20.2",
          }),
        );
        return;
      }
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
    });
    const wss = new WebSocketServer({ server, path: "/ws" });
    attachPasswordHelloHandler(wss, expectedPassword);

    await new Promise<void>((resolve) => server.listen(ipcListen, resolve));
    try {
      const instance = createInstance({
        listen: ipcListen,
        serverId: "srv_pw_auth",
      });

      const viaLocalCredential = await resolveLocalDaemonStatus({
        home: "/tmp/paseo-home",
        getOwnedInstance: () => null,
        readInstance: async () => instance,
        readLocalCredential: () => expectedLocalToken,
        readDaemonPassword: () => null,
        probeHttp: probeLocalDaemonHttpStatus,
        probePassword: probeLocalDaemonPasswordWsStatus,
        timeoutMs: 2_000,
      });
      expect(viaLocalCredential).toMatchObject({
        status: "running",
        serverId: "srv_pw_auth",
        hostname: "ipc-box",
        version: "0.20.2",
        listen: ipcListen,
        error: null,
      });

      const viaPasswordOnly = await resolveLocalDaemonStatus({
        home: "/tmp/paseo-home",
        getOwnedInstance: () => null,
        readInstance: async () => instance,
        readLocalCredential: () => null,
        readDaemonPassword: () => expectedPassword,
        probeHttp: probeLocalDaemonHttpStatus,
        probePassword: probeLocalDaemonPasswordWsStatus,
        timeoutMs: 2_000,
      });
      expect(viaPasswordOnly).toMatchObject({
        status: "running",
        serverId: "srv_pw_auth",
        hostname: "protected-box",
        version: "0.20.2",
        listen: ipcListen,
        error: null,
      });

      const via401Retry = await resolveLocalDaemonStatus({
        home: "/tmp/paseo-home",
        getOwnedInstance: () => null,
        readInstance: async () => instance,
        readLocalCredential: () => "stale_ipc_local_credential",
        readDaemonPassword: () => expectedPassword,
        probeHttp: probeLocalDaemonHttpStatus,
        probePassword: probeLocalDaemonPasswordWsStatus,
        timeoutMs: 2_000,
      });
      expect(via401Retry).toMatchObject({
        status: "running",
        serverId: "srv_pw_auth",
        hostname: "protected-box",
        version: "0.20.2",
        listen: ipcListen,
        error: null,
      });
    } finally {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
