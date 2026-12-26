import { compare, hash, hashSync } from "bcryptjs";
import type { RequestHandler } from "express";
import type { IncomingHttpHeaders } from "node:http";
import type { HelloRejectedAction, SessionScope } from "@getpaseo/protocol/access";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { DaemonPermission } from "@getpaseo/protocol/daemon-permissions";
import type { AccessService } from "./access/index.js";
import type {
  DaemonPasswordStore,
  EnvironmentPasswordSeed,
  VerifyDaemonPasswordOptions,
} from "./auth/daemon-password-store.js";
import { normalizeObservedRemoteIp } from "./connected-clients.js";
import { isLoopbackRemoteAddress } from "./loopback-agent-endpoint.js";
import { isOwnerSocket } from "./owner-ipc.js";

export function passwordSourceKeyForIp(
  rawIp: string | undefined,
  fallback: "direct" | "http",
): string {
  const normalized = normalizeObservedRemoteIp(rawIp);
  return normalized ? `ip:${normalized}` : fallback;
}

export function passwordSourceKeyForHttpRequest(req: {
  ip?: string;
  socket?: { remoteAddress?: string };
}): string {
  return passwordSourceKeyForIp(req.ip ?? req.socket?.remoteAddress, "http");
}

export const DAEMON_PASSWORD_BCRYPT_COST = 12;
export const DAEMON_PASSWORD_MAX_UTF8_BYTES = 72;

export interface DaemonPasswordVerification {
  ok: boolean;
  throttled: boolean;
}

export type HttpPluginAccessResult =
  | { kind: "abstain" }
  | {
      kind: "admitted";
      accountId: string;
      permissions?: readonly DaemonPermission[];
      permissionCeiling?: readonly DaemonPermission[];
      scope?: SessionScope;
      expiresAt?: number;
      sessionMetadata?: Readonly<Record<string, JsonValue>>;
    }
  | { kind: "rejected"; status: number; message: string; action?: HelloRejectedAction };

export interface DaemonAuthConfig {
  password?: string;
  managedByEnv?: boolean;
  envSeed?: EnvironmentPasswordSeed;
  passwordStore?: DaemonPasswordStore;
  accessService?: AccessService;
  getPasswordHash?: () => string | undefined;
  verifyPassword?: (
    token: string,
    options?: VerifyDaemonPasswordOptions,
  ) => Promise<DaemonPasswordVerification>;
  authorizeHttpWithPlugins?: (input: {
    headers: IncomingHttpHeaders;
    remoteAddress?: string;
    peer: "loopback" | "external";
  }) => Promise<HttpPluginAccessResult>;
  checkHttpAdmitWithPlugins?: (input: {
    accountId: string;
    authMethod: "unprotected" | "header_bearer" | "plugin";
    peer: "loopback" | "external";
    permissions?: readonly DaemonPermission[];
    permissionCeiling?: readonly DaemonPermission[];
    scope?: SessionScope;
    expiresAt?: number;
    sessionMetadata?: Readonly<Record<string, JsonValue>>;
  }) => Promise<
    | { allowed: true; scope?: SessionScope }
    | { allowed: false; message: string; action?: HelloRejectedAction }
  >;
}

export interface BearerAuthRejectContext {
  path: string;
  method: string;
  hasToken: boolean;
}

interface BearerValidationInput {
  password: string | undefined;
  token: string | null;
}

export async function isBearerTokenValidAsync(input: BearerValidationInput): Promise<boolean> {
  if (!input.password) {
    return true;
  }
  if (input.token === null) {
    return false;
  }

  return compare(input.token, input.password);
}

export function hashDaemonPassword(password: string): string {
  return hashSync(password, DAEMON_PASSWORD_BCRYPT_COST);
}

export function hashDaemonPasswordAsync(password: string): Promise<string> {
  return hash(password, DAEMON_PASSWORD_BCRYPT_COST);
}

export function resolveDaemonPasswordHash(auth: DaemonAuthConfig | undefined): string | undefined {
  return auth?.getPasswordHash ? auth.getPasswordHash() : auth?.password;
}

export async function verifyDaemonPasswordToken(
  auth: DaemonAuthConfig | undefined,
  token: string | null,
  options?: VerifyDaemonPasswordOptions,
): Promise<DaemonPasswordVerification> {
  const password = resolveDaemonPasswordHash(auth);
  if (!password) {
    return { ok: true, throttled: false };
  }
  if (token === null) {
    return { ok: false, throttled: false };
  }
  if (auth?.verifyPassword) {
    return auth.verifyPassword(token, options);
  }
  return { ok: await compare(token, password), throttled: false };
}

export function extractHttpBearerToken(value: string | undefined): string | null {
  if (!value) {
    return null;
  }
  const [scheme, ...tokenParts] = value.trim().split(/\s+/);
  if (scheme !== "Bearer" || tokenParts.length !== 1) {
    return null;
  }
  return tokenParts[0] ?? null;
}

export function extractWsBearerProtocol(value: string | undefined): string | null {
  if (!value) {
    return null;
  }

  for (const protocol of value.split(",")) {
    const trimmed = protocol.trim();
    const segments = trimmed.split(".");
    if (segments[0] === "paseo" && segments[1] === "bearer" && segments.length >= 3) {
      return trimmed;
    }
  }

  return null;
}

export function extractWsBearerToken(protocol: string | null): string | null {
  if (!protocol) {
    return null;
  }
  const segments = protocol.split(".");
  if (segments[0] !== "paseo" || segments[1] !== "bearer" || segments.length < 3) {
    return null;
  }
  return segments.slice(2).join(".");
}

/**
 * The host password a WebSocket upgrade carries, and a copy of its headers without it. This is the
 * one place that knows where an upgrade can carry a password.
 */
export function separateUpgradePassword<
  Headers extends { authorization?: string; "sec-websocket-protocol"?: string },
>(headers: Headers): { password: string | null; otherHeaders: Headers } {
  const otherHeaders = { ...headers };
  const inAuthorization = extractHttpBearerToken(headers.authorization);
  if (inAuthorization !== null) delete otherHeaders.authorization;
  const inProtocol = extractWsBearerToken(
    extractWsBearerProtocol(headers["sec-websocket-protocol"]),
  );
  if (inProtocol !== null) delete otherHeaders["sec-websocket-protocol"];
  return { password: inAuthorization ?? inProtocol, otherHeaders };
}

export function createRequireBearerMiddleware(
  auth: DaemonAuthConfig | undefined,
  onReject?: (context: BearerAuthRejectContext) => void,
): RequestHandler {
  return (req, res, next) => {
    const localIpc = isOwnerSocket(req.socket);
    if (localIpc || shouldBypassBearerAuth(req.method, req.path)) {
      next();
      return;
    }

    const accessService = auth?.accessService;
    if (accessService) {
      const peer: "loopback" | "external" = isLoopbackRemoteAddress(req.socket.remoteAddress)
        ? "loopback"
        : "external";
      void (async () => {
        try {
          const resolved = await resolveAccessHttpIdentity(
            req,
            res,
            auth,
            accessService,
            localIpc,
            peer,
            onReject,
          );
          if (!resolved) return;
          if (auth.checkHttpAdmitWithPlugins) {
            const admit = await auth.checkHttpAdmitWithPlugins({ ...resolved, peer });
            if (!admit.allowed) {
              res.status(403).json({
                error: admit.message,
                ...(admit.action ? { action: admit.action } : {}),
              });
              return;
            }
          }
          next();
        } catch (error) {
          next(error);
        }
      })();
      return;
    }

    const password = resolveDaemonPasswordHash(auth);
    if (!password) {
      next();
      return;
    }

    void (async () => {
      try {
        const token = extractHttpBearerToken(req.header("authorization"));
        const sourceKey = passwordSourceKeyForHttpRequest(req);
        const verification = await verifyDaemonPasswordToken(auth, token, { sourceKey });
        if (!verification.ok) {
          onReject?.({
            path: req.path,
            method: req.method,
            hasToken: token !== null,
          });
          if (verification.throttled) {
            res.status(429).json({ error: "Too many authentication attempts" });
          } else {
            res.status(401).json({ error: "Unauthorized" });
          }
          return;
        }

        next();
      } catch (error) {
        next(error);
      }
    })();
  };
}

async function resolveAccessHttpIdentity(
  req: Parameters<RequestHandler>[0],
  res: Parameters<RequestHandler>[1],
  auth: DaemonAuthConfig,
  accessService: AccessService,
  localIpc: boolean,
  peer: "loopback" | "external",
  onReject?: (context: BearerAuthRejectContext) => void,
): Promise<{
  accountId: string;
  authMethod: "unprotected" | "header_bearer" | "plugin";
  permissions?: readonly DaemonPermission[];
  permissionCeiling?: readonly DaemonPermission[];
  scope?: SessionScope;
  expiresAt?: number;
  sessionMetadata?: Readonly<Record<string, JsonValue>>;
} | null> {
  if (auth.authorizeHttpWithPlugins) {
    const pluginResult = await auth.authorizeHttpWithPlugins({
      headers: req.headers,
      ...(req.socket.remoteAddress ? { remoteAddress: req.socket.remoteAddress } : {}),
      peer,
    });
    if (pluginResult.kind === "rejected") {
      res.status(pluginResult.status).json({
        error: pluginResult.message,
        ...(pluginResult.action ? { action: pluginResult.action } : {}),
      });
      return null;
    }
    if (pluginResult.kind === "admitted") {
      return {
        accountId: pluginResult.accountId,
        authMethod: "plugin",
        ...(pluginResult.permissions !== undefined
          ? { permissions: pluginResult.permissions }
          : {}),
        ...(pluginResult.permissionCeiling !== undefined
          ? { permissionCeiling: pluginResult.permissionCeiling }
          : {}),
        ...(pluginResult.scope !== undefined ? { scope: pluginResult.scope } : {}),
        ...(pluginResult.expiresAt !== undefined ? { expiresAt: pluginResult.expiresAt } : {}),
        ...(pluginResult.sessionMetadata !== undefined
          ? { sessionMetadata: pluginResult.sessionMetadata }
          : {}),
      };
    }
  }
  const isProtected = accessService.isProtected() || Boolean(resolveDaemonPasswordHash(auth));
  if (!isProtected) {
    return { accountId: "owner", authMethod: "unprotected" };
  }
  const token = extractHttpBearerToken(req.header("authorization"));
  const sourceKey = passwordSourceKeyForHttpRequest(req);
  const admission = await accessService.admitHttpRequest({
    localIpc,
    bearerToken: token,
    sourceKey,
  });
  if (!admission.ok) {
    onReject?.({ path: req.path, method: req.method, hasToken: token !== null });
    res.status(admission.status).json({
      error: admission.status === 429 ? "Too many authentication attempts" : "Unauthorized",
    });
    return null;
  }
  return { accountId: admission.accountId, authMethod: "header_bearer" };
}

const SELF_AUTHENTICATING_ROUTES = new Set(["/api/files/download", "/_internal/mcp/agents"]);

function isBearerFreeRoute(path: string): boolean {
  return path === "/api/health" || SELF_AUTHENTICATING_ROUTES.has(path);
}

export function shouldBypassBearerAuth(method: string, path: string): boolean {
  if (method === "OPTIONS") {
    return true;
  }
  return isBearerFreeRoute(path);
}

export type AgentMcpCaller =
  | { kind: "agent"; agentId: string }
  | { kind: "owner"; callerAgentId: string | undefined }
  | { kind: "forbidden"; reason: string }
  | { kind: "throttled" }
  | { kind: "unauthorized" };

export interface ResolveAgentMcpCallerInput {
  authorizationHeader: string | undefined;
  queryCallerAgentId: string | undefined;
  resolveAgentToken: (token: string) => string | null;
  localIpc?: boolean;
  sourceKey?: string;
  passwordHash: string | undefined;
  verifyPassword?: (
    token: string,
    options?: VerifyDaemonPasswordOptions,
  ) => Promise<DaemonPasswordVerification>;
  accessService?: AccessService;
}

/**
 * Resolves the authenticated caller for `/_internal/mcp/agents`, which is exempt from the
 * global daemon-password middleware and enforces its own auth boundary. Fails
 * closed even when no daemon password is configured so callers cannot drop
 * credentials to become an unrestricted owner.
 *
 * Resolution order:
 * 1. Per-agent capability token -> agent caller strictly bound to its agentId
 *    (rejects mismatched `?callerAgentId=` with `forbidden`).
 * 2. Local IPC without an agent token -> owner caller.
 * 3. Configured daemon password -> owner caller (or `throttled` under rate limit).
 * 4. Anything else -> `unauthorized`.
 */
export async function resolveAgentMcpCaller(
  input: ResolveAgentMcpCallerInput,
): Promise<AgentMcpCaller> {
  const token = extractHttpBearerToken(input.authorizationHeader);
  if (token === null) {
    if (input.localIpc && !input.authorizationHeader)
      return { kind: "owner", callerAgentId: input.queryCallerAgentId || undefined };
    return { kind: "unauthorized" };
  }

  const boundAgentId = input.resolveAgentToken(token);
  if (boundAgentId !== null) {
    if (input.queryCallerAgentId !== undefined && input.queryCallerAgentId !== boundAgentId) {
      return {
        kind: "forbidden",
        reason: "callerAgentId does not match token",
      };
    }
    return { kind: "agent", agentId: boundAgentId };
  }

  if (input.accessService) {
    const admitted = await input.accessService.admitAgentMcpBearer({
      localIpc: input.localIpc === true,
      bearerToken: token,
      hasAuthorizationHeader: input.authorizationHeader !== undefined,
      sourceKey: input.sourceKey,
    });
    if (admitted.ok) {
      return { kind: "owner", callerAgentId: input.queryCallerAgentId || undefined };
    }
    return admitted.throttled ? { kind: "throttled" } : { kind: "unauthorized" };
  }

  if (input.passwordHash) {
    const verification = input.verifyPassword
      ? await input.verifyPassword(token, { sourceKey: input.sourceKey })
      : { ok: await compare(token, input.passwordHash), throttled: false };
    if (verification.ok) {
      return { kind: "owner", callerAgentId: input.queryCallerAgentId || undefined };
    }
    if (verification.throttled) {
      return { kind: "throttled" };
    }
  }

  return { kind: "unauthorized" };
}
