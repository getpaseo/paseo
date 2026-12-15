import { describe, expect, test } from "vitest";
import {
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
    expect(shouldBypassBearerAuth("POST", "/_internal/mcp/agents")).toBe(true);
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
});

describe("agent MCP caller resolver", () => {
  const AGENT_TOKEN = "agent-cap-token-abc123";
  const resolveAgentToken = (token: string) => (token === AGENT_TOKEN ? "agent-1" : null);

  test("fails closed when Authorization is missing or unknown even on passwordless daemons", async () => {
    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: undefined,
        queryCallerAgentId: undefined,
        resolveAgentToken,
        passwordHash: undefined,
      }),
    ).toEqual({ kind: "unauthorized" });

    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: "Basic dXNlcjpwYXNz",
        queryCallerAgentId: undefined,
        resolveAgentToken,
        passwordHash: undefined,
      }),
    ).toEqual({ kind: "unauthorized" });

    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: "Bearer unknown-token",
        queryCallerAgentId: "agent-1",
        resolveAgentToken,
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
        passwordHash: undefined,
      }),
    ).toEqual({ kind: "agent", agentId: "agent-1" });

    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: `Bearer ${AGENT_TOKEN}`,
        queryCallerAgentId: "agent-1",
        resolveAgentToken,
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
        passwordHash: undefined,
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
        passwordHash: undefined,
      }),
    ).toEqual({ kind: "owner", callerAgentId: undefined });

    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: undefined,
        localIpc: true,
        queryCallerAgentId: "agent-2",
        resolveAgentToken,
        passwordHash: CORRECT_PASSWORD_HASH,
      }),
    ).toEqual({ kind: "owner", callerAgentId: "agent-2" });
  });

  test("authenticates daemon password as owner and surfaces throttled verification", async () => {
    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: "Bearer correct-password",
        queryCallerAgentId: "agent-2",
        resolveAgentToken,
        passwordHash: CORRECT_PASSWORD_HASH,
      }),
    ).toEqual({ kind: "owner", callerAgentId: "agent-2" });

    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: "Bearer wrong-password",
        queryCallerAgentId: undefined,
        resolveAgentToken,
        passwordHash: CORRECT_PASSWORD_HASH,
      }),
    ).toEqual({ kind: "unauthorized" });

    expect(
      await resolveAgentMcpCaller({
        authorizationHeader: "Bearer guess",
        queryCallerAgentId: undefined,
        resolveAgentToken,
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
      }),
    ).toMatchObject({ admission: { principalId: "owner", authMethod: "unprotected" } });
  });

  test("rejects a replayed localCredential", async () => {
    expect(
      await resolveSessionAdmission({
        credential: { kind: "localCredential", token: "current" },
        passwordHash: CORRECT_PASSWORD_HASH,
      }),
    ).toMatchObject({ rejection: "incorrect_password" });
  });
});
