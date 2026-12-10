import { describe, expect, test } from "vitest";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  classifyRequestPeer,
  createRequireBearerMiddleware,
  extractHttpBearerToken,
  extractWsBearerProtocol,
  extractWsBearerToken,
  hashDaemonPassword,
  isBearerTokenValidAsync,
  resolveAgentMcpCaller,
  shouldBypassBearerAuth,
} from "./auth.js";
import { resolveSessionAdmission } from "./session-admission-auth.js";
import {
  deleteLocalCredential,
  readLocalCredentialForTarget,
  writeLocalCredential,
} from "./local-credential.js";

const CORRECT_PASSWORD_HASH = "$2b$12$OLxyuuP9uLK30Uzc4wQX0O6liuU/Q1t5P2b0Ebf36mULvpVK3DRZW";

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

  test("bypasses bearer auth for preflight, liveness, and capability-token routes", () => {
    // Preflight is always bypassed regardless of path.
    expect(shouldBypassBearerAuth("OPTIONS", "/api/status")).toBe(true);
    // Unauthenticated liveness probe.
    expect(shouldBypassBearerAuth("GET", "/api/health")).toBe(true);
    // Guarded by its own single-use download token, not the daemon password.
    expect(shouldBypassBearerAuth("GET", "/api/files/download")).toBe(true);
    // Guarded by its own per-agent capability tokens and owner credentials
    // (see resolveAgentMcpCaller), not the global daemon password middleware.
    expect(shouldBypassBearerAuth("POST", "/mcp/agents")).toBe(true);
    // Everything else stays behind the daemon password.
    expect(shouldBypassBearerAuth("GET", "/api/status")).toBe(false);
    expect(shouldBypassBearerAuth("POST", "/api/files/upload")).toBe(false);
  });

  test("returns 429 from HTTP bearer middleware when password verification is throttled", async () => {
    const middleware = createRequireBearerMiddleware({
      getPasswordHash: () => CORRECT_PASSWORD_HASH,
      verifyPassword: async () => ({ ok: false, throttled: true }),
    });
    const req = {
      method: "GET",
      path: "/api/status",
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
  });

  test("accepts localCredential on /api/status only for loopback and local IPC requests", async () => {
    const LOCAL_CREDENTIAL = "local-cred-token-xyz789";
    const middleware = createRequireBearerMiddleware({
      getPasswordHash: () => CORRECT_PASSWORD_HASH,
      localCredential: () => LOCAL_CREDENTIAL,
      verifyPassword: async () => ({ ok: false, throttled: false }),
    });

    const invoke = async (reqOverrides: Record<string, unknown>) => {
      let statusCode = 200;
      let passed = false;
      const req = {
        method: "GET",
        path: "/api/status",
        header: (name: string) =>
          name.toLowerCase() === "authorization" ? `Bearer ${LOCAL_CREDENTIAL}` : undefined,
        ...reqOverrides,
      } as Parameters<typeof middleware>[0];
      await new Promise<void>((resolve) => {
        const res = {
          status(code: number) {
            statusCode = code;
            return this;
          },
          json() {
            resolve();
            return this;
          },
        } as unknown as Parameters<typeof middleware>[1];
        middleware(req, res, () => {
          passed = true;
          resolve();
        });
      });
      return { statusCode, passed };
    };

    expect(await invoke({ socket: { remoteAddress: "127.0.0.1" } })).toEqual({
      statusCode: 200,
      passed: true,
    });
    expect(await invoke({ socket: { remoteAddress: "::1" } })).toEqual({
      statusCode: 200,
      passed: true,
    });
    expect(await invoke({ socket: { remoteAddress: "::ffff:127.0.0.1" } })).toEqual({
      statusCode: 200,
      passed: true,
    });
    expect(await invoke({ socket: {} })).toEqual({
      statusCode: 200,
      passed: true,
    });

    expect(await invoke({ socket: { remoteAddress: "192.168.1.50" } })).toEqual({
      statusCode: 401,
      passed: false,
    });
    expect(await invoke({ socket: { remoteAddress: "100.64.0.2" } })).toEqual({
      statusCode: 401,
      passed: false,
    });
    expect(await invoke({ socket: { remoteAddress: "::ffff:192.168.1.50" } })).toEqual({
      statusCode: 401,
      passed: false,
    });
    expect(
      await invoke({
        ip: "203.0.113.9",
        socket: { remoteAddress: "127.0.0.1" },
      }),
    ).toEqual({
      statusCode: 401,
      passed: false,
    });
    expect(await invoke({ socket: { destroyed: true } })).toEqual({
      statusCode: 401,
      passed: false,
    });
    expect(await invoke({})).toEqual({
      statusCode: 401,
      passed: false,
    });
  });

  test("classifyRequestPeer handles loopback, local IPC, non-loopback, and forwarded headers uniformly", () => {
    expect(classifyRequestPeer({ request: { socket: { remoteAddress: "127.0.0.1" } } })).toBe(
      "loopback",
    );
    expect(classifyRequestPeer({ request: { socket: { remoteAddress: "::1" } } })).toBe("loopback");
    expect(classifyRequestPeer({ request: { socket: {} } })).toBe("local_ipc");

    // Loopback reverse proxy forwarding an external client is classified as external.
    expect(
      classifyRequestPeer({
        request: {
          headers: { "x-forwarded-for": "203.0.113.9, 127.0.0.1" },
          socket: { remoteAddress: "127.0.0.1" },
        },
      }),
    ).toBe("external");
    expect(
      classifyRequestPeer({
        request: {
          headers: { forwarded: 'for="[2001:db8::1]:4711";proto=https' },
          socket: { remoteAddress: "127.0.0.1" },
        },
      }),
    ).toBe("external");

    // A non-loopback TCP peer cannot spoof locality via forwarded headers.
    expect(
      classifyRequestPeer({
        request: {
          headers: { "x-forwarded-for": "127.0.0.1" },
          socket: { remoteAddress: "192.168.1.50" },
        },
      }),
    ).toBe("external");

    // Loopback-only forwarded hops preserve loopback classification.
    expect(
      classifyRequestPeer({
        request: {
          headers: { "x-forwarded-for": "127.0.0.1", forwarded: 'for="[::1]:8443"' },
          socket: { remoteAddress: "127.0.0.1" },
        },
      }),
    ).toBe("loopback");
  });
});

describe("agent MCP caller resolver", () => {
  const AGENT_TOKEN = "agent-cap-token-abc123";
  const LOCAL_CREDENTIAL = "local-cred-token-xyz789";
  const resolveAgentToken = (token: string) => (token === AGENT_TOKEN ? "agent-1" : null);

  test("fails closed when Authorization is missing or unknown even on passwordless daemons", async () => {
    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: undefined,
        queryCallerAgentId: undefined,
        resolveAgentToken,
        localCredential: LOCAL_CREDENTIAL,
        allowLocalCredential: true,
        passwordHash: undefined,
      }),
    ).toEqual({ kind: "unauthorized" });

    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: "Basic dXNlcjpwYXNz",
        queryCallerAgentId: undefined,
        resolveAgentToken,
        localCredential: LOCAL_CREDENTIAL,
        allowLocalCredential: true,
        passwordHash: undefined,
      }),
    ).toEqual({ kind: "unauthorized" });

    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: "Bearer unknown-token",
        queryCallerAgentId: "agent-1",
        resolveAgentToken,
        localCredential: LOCAL_CREDENTIAL,
        allowLocalCredential: true,
        passwordHash: undefined,
      }),
    ).toEqual({ kind: "unauthorized" });
  });

  test("resolves a valid per-agent capability token to its bound agentId", async () => {
    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: `Bearer ${AGENT_TOKEN}`,
        queryCallerAgentId: undefined,
        resolveAgentToken,
        localCredential: LOCAL_CREDENTIAL,
        allowLocalCredential: true,
        passwordHash: undefined,
      }),
    ).toEqual({ kind: "agent", agentId: "agent-1" });

    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: `Bearer ${AGENT_TOKEN}`,
        queryCallerAgentId: "agent-1",
        resolveAgentToken,
        localCredential: LOCAL_CREDENTIAL,
        allowLocalCredential: true,
        passwordHash: CORRECT_PASSWORD_HASH,
      }),
    ).toEqual({ kind: "agent", agentId: "agent-1" });
  });

  test("forbids a per-agent capability token when query callerAgentId does not match", async () => {
    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: `Bearer ${AGENT_TOKEN}`,
        queryCallerAgentId: "agent-2",
        resolveAgentToken,
        localCredential: LOCAL_CREDENTIAL,
        allowLocalCredential: true,
        passwordHash: undefined,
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
        localCredential: LOCAL_CREDENTIAL,
        allowLocalCredential: true,
        passwordHash: undefined,
      }),
    ).toEqual({
      kind: "forbidden",
      reason: "callerAgentId does not match token",
    });
  });

  test("authenticates localCredential as owner on local transports and refuses it on non-local transports", async () => {
    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: `Bearer ${LOCAL_CREDENTIAL}`,
        queryCallerAgentId: undefined,
        resolveAgentToken,
        localCredential: LOCAL_CREDENTIAL,
        allowLocalCredential: true,
        passwordHash: undefined,
      }),
    ).toEqual({ kind: "owner", callerAgentId: undefined });

    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: `Bearer ${LOCAL_CREDENTIAL}`,
        queryCallerAgentId: "agent-2",
        resolveAgentToken,
        localCredential: LOCAL_CREDENTIAL,
        allowLocalCredential: true,
        passwordHash: CORRECT_PASSWORD_HASH,
      }),
    ).toEqual({ kind: "owner", callerAgentId: "agent-2" });

    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: `Bearer ${LOCAL_CREDENTIAL}`,
        queryCallerAgentId: undefined,
        resolveAgentToken,
        localCredential: LOCAL_CREDENTIAL,
        allowLocalCredential: false,
        passwordHash: undefined,
      }),
    ).toEqual({ kind: "unauthorized" });

    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: `Bearer ${LOCAL_CREDENTIAL}`,
        queryCallerAgentId: "agent-2",
        resolveAgentToken,
        localCredential: LOCAL_CREDENTIAL,
        allowLocalCredential: false,
        passwordHash: CORRECT_PASSWORD_HASH,
      }),
    ).toEqual({ kind: "unauthorized" });
  });

  test("authenticates daemon password as owner and surfaces throttled verification", async () => {
    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: "Bearer correct-password",
        queryCallerAgentId: "agent-2",
        resolveAgentToken,
        localCredential: LOCAL_CREDENTIAL,
        allowLocalCredential: false,
        passwordHash: CORRECT_PASSWORD_HASH,
      }),
    ).toEqual({ kind: "owner", callerAgentId: "agent-2" });

    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: "Bearer wrong-password",
        queryCallerAgentId: undefined,
        resolveAgentToken,
        localCredential: LOCAL_CREDENTIAL,
        allowLocalCredential: true,
        passwordHash: CORRECT_PASSWORD_HASH,
      }),
    ).toEqual({ kind: "unauthorized" });

    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: "Bearer guess",
        queryCallerAgentId: undefined,
        resolveAgentToken,
        localCredential: LOCAL_CREDENTIAL,
        allowLocalCredential: true,
        passwordHash: CORRECT_PASSWORD_HASH,
        verifyPassword: async () => ({ ok: false, throttled: true }),
      }),
    ).toEqual({ kind: "throttled" });
  });
});

describe("hello admission", () => {
  test("admits a stale local credential as unprotected when no password is configured", async () => {
    expect(
      await resolveSessionAdmission({
        credential: { kind: "localCredential", token: "stale" },
        passwordHash: undefined,
        localCredential: "current",
        allowLocalCredential: true,
      }),
    ).toMatchObject({ admission: { principalId: "owner", authMethod: "unprotected" } });
  });

  test("marks matching localCredential as local_credential even before a password is configured", async () => {
    expect(
      await resolveSessionAdmission({
        credential: { kind: "localCredential", token: "current" },
        passwordHash: undefined,
        localCredential: "current",
        allowLocalCredential: true,
      }),
    ).toMatchObject({ admission: { principalId: "owner", authMethod: "local_credential" } });
  });

  test("rejects localCredential when allowLocalCredential is false on both passwordless and password-protected daemons", async () => {
    expect(
      await resolveSessionAdmission({
        credential: { kind: "localCredential", token: "current" },
        passwordHash: undefined,
        localCredential: "current",
        allowLocalCredential: false,
      }),
    ).toEqual({ rejection: "incorrect_password" });

    expect(
      await resolveSessionAdmission({
        credential: { kind: "localCredential", token: "current" },
        passwordHash: CORRECT_PASSWORD_HASH,
        localCredential: "current",
        allowLocalCredential: false,
      }),
    ).toEqual({ rejection: "incorrect_password" });
  });

  test("accepts a password and current local credential, but rejects old and wrong credentials", async () => {
    const home = await mkdtemp(join(tmpdir(), "paseo-local-auth-"));
    try {
      const first = await writeLocalCredential(home);
      const second = await writeLocalCredential(home);
      const input = {
        passwordHash: CORRECT_PASSWORD_HASH,
        localCredential: second,
        allowLocalCredential: true,
      };
      expect(
        await resolveSessionAdmission({
          ...input,
          credential: { kind: "password", password: "correct-password" },
        }),
      ).toMatchObject({ admission: { principalId: "owner" } });
      expect(
        await resolveSessionAdmission({
          ...input,
          credential: { kind: "localCredential", token: second },
        }),
      ).toMatchObject({ admission: { principalId: "owner" } });
      expect(
        await resolveSessionAdmission({
          ...input,
          credential: { kind: "localCredential", token: first },
        }),
      ).toEqual({ rejection: "incorrect_password" });
      expect(
        await resolveSessionAdmission({
          ...input,
          credential: { kind: "password", password: "wrong" },
        }),
      ).toEqual({ rejection: "incorrect_password" });
      expect(await resolveSessionAdmission({ ...input, credential: undefined })).toEqual({
        rejection: "password_required",
      });
    } finally {
      await deleteLocalCredential(home);
      await rm(home, { recursive: true, force: true });
    }
  });

  test("writes a private rotating credential and reads it only for the matching target", async () => {
    const home = await mkdtemp(join(tmpdir(), "paseo-local-file-"));
    try {
      await writeFile(join(home, "paseo.pid"), JSON.stringify({ listen: "127.0.0.1:6767" }));
      const first = await writeLocalCredential(home);
      if (process.platform !== "win32") {
        expect((await stat(join(home, "local-credential"))).mode & 0o777).toBe(0o600);
      }
      expect(readLocalCredentialForTarget(home, "tcp://localhost:6767")).toBe(first);
      expect(readLocalCredentialForTarget(home, "tcp://remote.example:6767")).toBeNull();
      const second = await writeLocalCredential(home);
      expect(second).not.toBe(first);
      expect((await readFile(join(home, "local-credential"), "utf8")).trim()).toBe(second);
      await deleteLocalCredential(home);
      expect(readLocalCredentialForTarget(home, "localhost:6767")).toBeNull();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
