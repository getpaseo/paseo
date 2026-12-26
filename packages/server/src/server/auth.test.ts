import { createTempDir, removeTempDir } from "../test-utils/temp-dir.js";
import path from "node:path";
import pino from "pino";
import { describe, expect, test } from "vitest";
import { AccessService, accessSchema } from "./access/index.js";
import { DaemonPasswordStore } from "./auth/daemon-password-store.js";
import { PasswordAttemptLimiter } from "./auth/password-attempt-limiter.js";
import { OWNER_PERMISSIONS } from "./authorization/index.js";
import { openDaemonDatabase } from "./database/index.js";
import {
  createRequireBearerMiddleware,
  extractHttpBearerToken,
  extractWsBearerProtocol,
  extractWsBearerToken,
  hashDaemonPassword,
  isBearerTokenValidAsync,
  passwordSourceKeyForIp,
  resolveAgentMcpCaller,
  separateUpgradePassword,
  shouldBypassBearerAuth,
} from "./auth.js";
import { openTestReceiptDatabase } from "./test-utils/receipt-stores.js";

const CORRECT_PASSWORD_HASH = "$2b$12$OLxyuuP9uLK30Uzc4wQX0O6liuU/Q1t5P2b0Ebf36mULvpVK3DRZW";

function createTestAccessService(options?: { passwordHash?: string }): AccessService {
  const database = openTestReceiptDatabase();
  const passwordStore = new DaemonPasswordStore({
    initialHash: options?.passwordHash,
  });
  return new AccessService({
    database,
    paseoHome: "/tmp/paseo-auth-test",
    serverId: "srv-auth-test",
    daemonPublicKeyB64: Buffer.alloc(32, 1).toString("base64"),
    passwordStore,
  });
}

async function createSaturatedAccessService(passwordHash: string): Promise<{
  accessService: AccessService;
  release: () => Promise<void>;
}> {
  let enteredCompare!: () => void;
  const inCompare = new Promise<void>((resolve) => {
    enteredCompare = resolve;
  });
  let releaseCompare!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseCompare = resolve;
  });
  const passwordStore = new DaemonPasswordStore({
    initialHash: passwordHash,
    limiter: new PasswordAttemptLimiter({
      maxConcurrent: 1,
      maxQueued: 0,
      maxPendingPerSource: 1,
    }),
    comparePassword: async () => {
      enteredCompare();
      await gate;
      return false;
    },
  });
  const accessService = new AccessService({
    database: openTestReceiptDatabase(),
    paseoHome: "/tmp/paseo-auth-test",
    serverId: "srv-auth-test",
    daemonPublicKeyB64: Buffer.alloc(32, 1).toString("base64"),
    passwordStore,
  });
  const blocker = passwordStore.verify("blocker-guess", { sourceKey: "blocker" });
  await inCompare;
  return {
    accessService,
    release: async () => {
      releaseCompare();
      await blocker;
    },
  };
}

describe("daemon bearer validator", () => {
  test("allows any token when no password is configured", async () => {
    expect(await isBearerTokenValidAsync({ password: undefined, token: null })).toBe(true);
    expect(await isBearerTokenValidAsync({ password: undefined, token: "anything" })).toBe(true);
  });

  test("accepts the plaintext token against the bcrypt hash and rejects missing or wrong tokens", async () => {
    expect(
      await isBearerTokenValidAsync({ password: CORRECT_PASSWORD_HASH, token: "correct-password" }),
    ).toBe(true);
    expect(await isBearerTokenValidAsync({ password: CORRECT_PASSWORD_HASH, token: null })).toBe(
      false,
    );
    expect(await isBearerTokenValidAsync({ password: CORRECT_PASSWORD_HASH, token: "wrong" })).toBe(
      false,
    );
  });

  test("hashes a password into a bcrypt value", async () => {
    const hash = hashDaemonPassword("correct-password");

    expect(hash).toMatch(/^\$2[aby]\$12\$/);
    expect(await isBearerTokenValidAsync({ password: hash, token: "correct-password" })).toBe(true);
  });

  test("extracts HTTP bearer tokens", () => {
    expect(extractHttpBearerToken("Bearer secret")).toBe("secret");
    expect(extractHttpBearerToken("Basic secret")).toBeNull();
    expect(extractHttpBearerToken(undefined)).toBeNull();
  });

  test("extracts WebSocket paseo bearer subprotocol tokens", () => {
    const protocol = extractWsBearerProtocol("chat, paseo.bearer.secret.with.dots");

    expect(protocol).toBe("paseo.bearer.secret.with.dots");
    expect(extractWsBearerToken(protocol)).toBe("secret.with.dots");
    expect(extractWsBearerToken("paseo.other.secret")).toBeNull();
  });

  test("separates the password from the rest of an upgrade's headers, wherever it was sent", () => {
    const host = "daemon.local";
    const password = "secret";
    const authorization = "Bearer secret";
    const protocol = { "sec-websocket-protocol": "paseo.bearer.secret" };
    const separated = { password, otherHeaders: { host } };

    expect(separateUpgradePassword({ host, authorization })).toEqual(separated);
    expect(separateUpgradePassword({ host, ...protocol })).toEqual(separated);
    expect(separateUpgradePassword({ host, authorization, ...protocol })).toEqual(separated);

    const without = { host, authorization: "Basic abc", "sec-websocket-protocol": "chat" };
    expect(separateUpgradePassword(without)).toEqual({ password: null, otherHeaders: without });
  });

  test("bypasses bearer auth for preflight, liveness, and capability-token routes", () => {
    // Preflight is always bypassed regardless of path.
    expect(shouldBypassBearerAuth("OPTIONS", "/api/status")).toBe(true);
    // Unauthenticated liveness probe.
    expect(shouldBypassBearerAuth("GET", "/api/health")).toBe(true);
    // Guarded by its own single-use download token, not the daemon password.
    expect(shouldBypassBearerAuth("GET", "/api/files/download")).toBe(true);
    // Guarded by its own per-agent capability tokens and owner credentials
    // (see resolveAgentMcpCaller), not the global daemon password middleware.
    expect(shouldBypassBearerAuth("POST", "/_internal/mcp/agents")).toBe(true);
    // Everything else stays behind the daemon password.
    expect(shouldBypassBearerAuth("GET", "/api/status")).toBe(false);
    expect(shouldBypassBearerAuth("POST", "/api/files/upload")).toBe(false);
  });

  test("returns 429 from HTTP bearer middleware when password verification is throttled", async () => {
    const saturated = await createSaturatedAccessService(CORRECT_PASSWORD_HASH);
    try {
      const middleware = createRequireBearerMiddleware({ accessService: saturated.accessService });
      const req = {
        method: "GET",
        path: "/api/status",
        socket: {},
        header: (name: string) =>
          name.toLowerCase() === "authorization" ? "Bearer guess" : undefined,
      } as Parameters<typeof middleware>[0];
      let statusCode: number | undefined;
      let body: unknown;
      const settled = new Promise<void>((resolve) => {
        const res = {
          status(code: number) {
            statusCode = code;
            return this;
          },
          json(payload: unknown) {
            body = payload;
            resolve();
            return this;
          },
        } as unknown as Parameters<typeof middleware>[1];
        middleware(req, res, () => resolve());
      });
      await settled;
      expect(statusCode).toBe(429);
      expect(body).toEqual({ error: "Too many authentication attempts" });
    } finally {
      await saturated.release();
    }
  });

  test("normalizes IPv4, IPv4-mapped IPv6, and upper-case IPv6 into source keys", () => {
    expect(passwordSourceKeyForIp("::ffff:192.0.2.10", "http")).toBe("ip:192.0.2.10");
    expect(passwordSourceKeyForIp("[2001:DB8::1%eth0]", "direct")).toBe("ip:2001:db8::1");
    expect(passwordSourceKeyForIp(undefined, "direct")).toBe("direct");
    expect(passwordSourceKeyForIp("not-an-ip", "http")).toBe("http");
  });
});

describe("agent MCP caller resolver", () => {
  const AGENT_TOKEN = "agent-cap-token-abc123";
  const resolveAgentToken = (token: string) => (token === AGENT_TOKEN ? "agent-1" : null);

  test("fails closed when Authorization is missing or unknown even on passwordless daemons", async () => {
    const accessService = createTestAccessService();
    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: undefined,
        queryCallerAgentId: undefined,
        resolveAgentToken,
        accessService,
      }),
    ).toEqual({ kind: "unauthorized" });

    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: "Basic dXNlcjpwYXNz",
        queryCallerAgentId: undefined,
        resolveAgentToken,
        accessService,
      }),
    ).toEqual({ kind: "unauthorized" });

    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: "Bearer unknown-token",
        queryCallerAgentId: "agent-1",
        resolveAgentToken,
        accessService,
      }),
    ).toEqual({ kind: "unauthorized" });
  });

  test("resolves a valid per-agent capability token to its bound agentId", async () => {
    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: `Bearer ${AGENT_TOKEN}`,
        queryCallerAgentId: undefined,
        resolveAgentToken,
        accessService: createTestAccessService(),
      }),
    ).toEqual({ kind: "agent", agentId: "agent-1" });

    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: `Bearer ${AGENT_TOKEN}`,
        queryCallerAgentId: "agent-1",
        resolveAgentToken,
        accessService: createTestAccessService({ passwordHash: CORRECT_PASSWORD_HASH }),
      }),
    ).toEqual({ kind: "agent", agentId: "agent-1" });
  });

  test("forbids a per-agent capability token when query callerAgentId does not match", async () => {
    const accessService = createTestAccessService();
    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: `Bearer ${AGENT_TOKEN}`,
        queryCallerAgentId: "agent-2",
        resolveAgentToken,
        accessService,
      }),
    ).toEqual({
      kind: "forbidden",
      reason: "callerAgentId does not match token",
    });

    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: `Bearer ${AGENT_TOKEN}`,
        queryCallerAgentId: "",
        resolveAgentToken,
        accessService,
      }),
    ).toEqual({
      kind: "forbidden",
      reason: "callerAgentId does not match token",
    });
  });

  test("authenticates IPC as owner on both passwordless and password-protected daemons", async () => {
    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: undefined,
        localIpc: true,
        queryCallerAgentId: undefined,
        resolveAgentToken,
        accessService: createTestAccessService(),
      }),
    ).toEqual({ kind: "owner", callerAgentId: undefined });

    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: undefined,
        localIpc: true,
        queryCallerAgentId: "agent-2",
        resolveAgentToken,
        accessService: createTestAccessService({ passwordHash: CORRECT_PASSWORD_HASH }),
      }),
    ).toEqual({ kind: "owner", callerAgentId: "agent-2" });
  });

  test("authenticates daemon password as owner and surfaces throttled verification", async () => {
    const withPassword = createTestAccessService({ passwordHash: CORRECT_PASSWORD_HASH });
    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: "Bearer correct-password",
        queryCallerAgentId: "agent-2",
        resolveAgentToken,
        accessService: withPassword,
      }),
    ).toEqual({ kind: "owner", callerAgentId: "agent-2" });

    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: "Bearer wrong-password",
        queryCallerAgentId: undefined,
        resolveAgentToken,
        accessService: withPassword,
      }),
    ).toEqual({ kind: "unauthorized" });

    const saturated = await createSaturatedAccessService(CORRECT_PASSWORD_HASH);
    try {
      expect(
        await resolveAgentMcpCaller({
          authorizationHeader: "Bearer guess",
          queryCallerAgentId: undefined,
          resolveAgentToken,
          accessService: saturated.accessService,
        }),
      ).toEqual({ kind: "throttled" });
    } finally {
      await saturated.release();
    }
  });
});

describe("unified HTTP & MCP admission with AccessService", () => {
  test("fails closed on protected passwordless HTTP & MCP routes while permitting password or local IPC", async () => {
    const dir = await createTempDir("paseo-auth-access-", { cleanup: "manual" });
    const database = openDaemonDatabase({
      path: path.join(dir, "paseo.db"),
      modules: [accessSchema],
      logger: pino({ level: "silent" }),
    });
    const passwordStore = new DaemonPasswordStore();
    const accessService = new AccessService({
      database,
      paseoHome: dir,
      serverId: "srv-auth-test",
      daemonPublicKeyB64: Buffer.alloc(32, 1).toString("base64"),
      passwordStore,
    });
    try {
      accessService.setPolicy(
        { accountId: "owner", permissions: OWNER_PERMISSIONS, transport: "local_ipc" as const },
        { mode: "protected" },
      );

      const middleware = createRequireBearerMiddleware({ accessService });
      const callHttp = async (authorization?: string) => {
        let status = 200;
        let calledNext = false;
        await new Promise<void>((resolve) => {
          const req = {
            method: "GET",
            path: "/api/status",
            socket: {},
            header: (name: string) =>
              name.toLowerCase() === "authorization" ? authorization : undefined,
          } as Parameters<typeof middleware>[0];
          const res = {
            status(code: number) {
              status = code;
              return this;
            },
            json() {
              resolve();
              return this;
            },
          } as unknown as Parameters<typeof middleware>[1];
          middleware(req, res, () => {
            calledNext = true;
            resolve();
          });
        });
        return { status, calledNext };
      };

      expect(await callHttp()).toEqual({ status: 401, calledNext: false });
      expect(await callHttp("Bearer invalid")).toEqual({ status: 401, calledNext: false });

      expect(
        await resolveAgentMcpCaller({
          authorizationHeader: "Bearer invalid",
          queryCallerAgentId: undefined,
          resolveAgentToken: () => null,
          accessService,
        }),
      ).toEqual({ kind: "unauthorized" });

      expect(
        await resolveAgentMcpCaller({
          authorizationHeader: undefined,
          localIpc: true,
          queryCallerAgentId: undefined,
          resolveAgentToken: () => null,
          accessService,
        }),
      ).toEqual({ kind: "owner", callerAgentId: undefined });
    } finally {
      database.close();
      await removeTempDir(dir);
    }
  });
});
