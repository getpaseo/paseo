import { createServer, type Server } from "node:http";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import path from "node:path";
import type { Logger } from "pino";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  MCP_SERVER_DEFAULT_LISTEN_HOST,
  MCP_SERVER_DEFAULT_PORT,
  type DaemonPermission,
  type McpServerAccess,
  type McpServerAuthSettings,
  type McpServerConfigureAuthPatch,
  type McpServerCredential,
  type McpServerListenerStatus,
  type McpServerStatus,
  type McpServerTunnelStatus,
  type TunnelExposure,
} from "@getpaseo/protocol/messages";
import type { DaemonMcpServerAuthConfig, DaemonMcpServerConfig } from "../persisted-config.js";
import type { TunnelManager } from "../tunnels/manager.js";
import { Approvals, ApprovalLimitError } from "./internal/approvals.js";
import { CredentialLimitError, CredentialStore } from "./internal/credential-store.js";
import { createMcpServerRequestListener } from "./internal/http-server.js";
import { OAuthServer } from "./internal/oauth.js";
import { knownOrigins, LOOPBACK_HOSTS, WILDCARD_HOSTS } from "./internal/origins.js";
import { loadSigningKey } from "./internal/signing-key.js";

const TUNNEL_EXPOSURE_ID = "mcp-server";

export type McpServerErrorCode =
  | "invalid_config"
  | "permission_denied"
  | "limit_reached"
  | "approval_not_found";

export class McpServerError extends Error {
  constructor(
    readonly code: McpServerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "McpServerError";
  }
}

export interface McpServerConfigPatch {
  enabled?: boolean;
  listenHost?: string;
  port?: number;
  tunnelProviderId?: string | null;
  publicUrl?: string | null;
  auth?: McpServerConfigureAuthPatch;
}

export type ApprovalDecision =
  | { kind: "approve"; permissions: DaemonPermission[] }
  | { kind: "deny" };

export interface McpServerOptions {
  paseoHome: string;
  config: {
    read(): DaemonMcpServerConfig;
    write(config: DaemonMcpServerConfig): Promise<void>;
  };
  tunnels: Pick<TunnelManager, "expose" | "close" | "getExposure" | "subscribe">;
  /** Builds an MCP server with only the tools these permissions allow. */
  createMcpServer(permissions: readonly DaemonPermission[]): Promise<McpServer> | McpServer;
  logger: Logger;
  now?: () => Date;
  /** Port used when the config sets none. Tests pass 0 for a free port. */
  defaultPort?: number;
}

type ListenerState =
  | { kind: "stopped" }
  | { kind: "listening"; server: Server; host: string; port: number }
  | { kind: "error"; host: string; port: number; error: string };

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function urlHost(host: string): string {
  return isIP(host) === 6 ? `[${host}]` : host;
}

/** The address a local process uses to reach a listener bound to `host`. */
function reachableHost(host: string): string {
  return WILDCARD_HOSTS.has(host) ? "127.0.0.1" : host.replace(/^\[|\]$/gu, "");
}

function lanAddresses(): string[] {
  return Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .filter((entry) => !entry.internal && entry.family === "IPv4")
    .map((entry) => entry.address);
}

function normalizePublicUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new McpServerError("invalid_config", "The public URL is not a valid URL.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new McpServerError("invalid_config", "The public URL must start with https://.");
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new McpServerError(
      "invalid_config",
      "The public URL must be an origin like https://mcp.example.com, without a path.",
    );
  }
  return url.origin;
}

function assertSubset(
  granted: readonly DaemonPermission[],
  holder: ReadonlySet<DaemonPermission>,
): void {
  const missing = granted.filter((permission) => !holder.has(permission));
  if (missing.length > 0) {
    throw new McpServerError(
      "permission_denied",
      `You cannot grant permissions you do not hold: ${missing.join(", ")}.`,
    );
  }
}

function resolveAuth(config: DaemonMcpServerConfig): McpServerAuthSettings {
  return {
    oauth: config.auth?.oauth ?? true,
    bearerTokens: config.auth?.bearerTokens ?? true,
    defaultPermissions: [...(config.auth?.defaultPermissions ?? [])],
  };
}

function assertCanConfigure(
  patch: McpServerConfigPatch,
  grantor: ReadonlySet<DaemonPermission>,
): void {
  const touchesNetwork =
    patch.enabled !== undefined ||
    patch.listenHost !== undefined ||
    patch.port !== undefined ||
    patch.tunnelProviderId !== undefined ||
    patch.publicUrl !== undefined;
  if (touchesNetwork && !grantor.has("tunnel.manage")) {
    throw new McpServerError(
      "permission_denied",
      "You do not have permission to change MCP Server network settings.",
    );
  }
  if (patch.auth === undefined) return;
  if (!grantor.has("access.manage")) {
    throw new McpServerError(
      "permission_denied",
      "You do not have permission to change MCP Server authentication settings.",
    );
  }
  if (patch.auth.defaultPermissions !== undefined) {
    assertSubset(patch.auth.defaultPermissions, grantor);
  }
}

function widensListenHost(
  current: DaemonMcpServerConfig,
  next: DaemonMcpServerConfig,
  patch: McpServerConfigPatch,
): boolean {
  if (patch.listenHost === undefined) return false;
  const prevHost = (current.listenHost ?? MCP_SERVER_DEFAULT_LISTEN_HOST).trim().toLowerCase();
  const nextHost = (next.listenHost ?? MCP_SERVER_DEFAULT_LISTEN_HOST).trim().toLowerCase();
  if (nextHost === prevHost) return false;
  return !(LOOPBACK_HOSTS.has(nextHost) && !LOOPBACK_HOSTS.has(prevHost));
}

function widensExposure(
  current: DaemonMcpServerConfig,
  next: DaemonMcpServerConfig,
  patch: McpServerConfigPatch,
  defaultPort: number,
): boolean {
  if (current.enabled !== true) return true;
  if (widensListenHost(current, next, patch)) return true;
  if (patch.port !== undefined && (next.port ?? defaultPort) !== (current.port ?? defaultPort)) {
    return true;
  }
  if (patch.tunnelProviderId && next.tunnelProviderId !== current.tunnelProviderId) return true;
  return Boolean(patch.publicUrl && next.publicUrl !== current.publicUrl);
}

function exposesUnauthenticatedDefaults(
  current: DaemonMcpServerConfig,
  next: DaemonMcpServerConfig,
  patch: McpServerConfigPatch,
  defaultPort: number,
): boolean {
  const prevAuth = resolveAuth(current);
  const nextAuth = resolveAuth(next);
  if (nextAuth.oauth || nextAuth.bearerTokens) return false;
  if (prevAuth.oauth || prevAuth.bearerTokens) return true;
  return next.enabled === true && widensExposure(current, next, patch, defaultPort);
}

function mergeMcpServerConfig(
  current: DaemonMcpServerConfig,
  patch: McpServerConfigPatch,
): DaemonMcpServerConfig {
  const next: DaemonMcpServerConfig = { ...current };
  if (patch.enabled !== undefined) next.enabled = patch.enabled;
  if (patch.listenHost !== undefined) {
    const trimmed = patch.listenHost.trim();
    if (!trimmed) {
      throw new McpServerError("invalid_config", "Listen host cannot be empty.");
    }
    next.listenHost = trimmed;
  }
  if (patch.port !== undefined) next.port = patch.port;
  if (patch.tunnelProviderId !== undefined) {
    if (patch.tunnelProviderId === null) delete next.tunnelProviderId;
    else next.tunnelProviderId = patch.tunnelProviderId;
  }
  if (patch.publicUrl !== undefined) {
    if (patch.publicUrl === null) delete next.publicUrl;
    else next.publicUrl = normalizePublicUrl(patch.publicUrl);
  }
  if (patch.auth !== undefined) {
    const nextAuth: DaemonMcpServerAuthConfig = { ...current.auth };
    if (patch.auth.oauth !== undefined) nextAuth.oauth = patch.auth.oauth;
    if (patch.auth.bearerTokens !== undefined) nextAuth.bearerTokens = patch.auth.bearerTokens;
    if (patch.auth.defaultPermissions !== undefined) {
      nextAuth.defaultPermissions = [...new Set(patch.auth.defaultPermissions)];
    }
    next.auth = nextAuth;
  }
  return next;
}

/**
 * MCP Server: Paseo's top-level tools over HTTP on a dedicated listener (default 127.0.0.1:6770),
 * never the daemon's port. Supports OAuth 2.1, static Bearer tokens, or unauthenticated access
 * with explicit default permissions, plus additive addresses via tunnels or a reverse proxy URL.
 */
export class PaseoMcpServer {
  private readonly now: () => Date;
  private readonly credentials: CredentialStore;
  private readonly approvals: Approvals;
  private oauth: OAuthServer | null = null;
  private listener: ListenerState = { kind: "stopped" };
  private tunnel: McpServerTunnelStatus | null = null;
  private readonly statusListeners = new Set<(status: McpServerStatus) => void>();
  private readonly accessListeners = new Set<(access: McpServerAccess) => void>();
  private readonly cleanups: Array<() => void> = [];
  private applying: Promise<void> = Promise.resolve();
  private configuring: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(private readonly options: McpServerOptions) {
    this.now = options.now ?? (() => new Date());
    const directory = path.join(options.paseoHome, "mcp-server");
    this.credentials = new CredentialStore(path.join(directory, "credentials.json"), this.now);
    this.approvals = new Approvals(this.now);
  }

  async start(): Promise<void> {
    const directory = path.join(this.options.paseoHome, "mcp-server");
    await this.credentials.load();
    this.oauth = new OAuthServer(
      await loadSigningKey(path.join(directory, "oauth-signing-key")),
      this.now,
    );
    this.cleanups.push(
      this.credentials.subscribe(() => this.emitAccess()),
      this.approvals.subscribe(() => this.emitAccess()),
      this.options.tunnels.subscribe((event) => {
        if (event.type === "providers.changed") {
          void this.apply();
          return;
        }
        if (event.exposure.id === TUNNEL_EXPOSURE_ID) this.trackExposure(event.exposure);
      }),
    );
    await this.apply();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    await this.applying;
    await this.options.tunnels.close(TUNNEL_EXPOSURE_ID).catch(() => undefined);
    await this.closeListener();
    this.approvals.dispose();
    await this.credentials.flush();
  }

  getStatus(): McpServerStatus {
    const config = this.options.config.read();
    return {
      enabled: config.enabled === true,
      listener: this.listenerStatus(),
      tunnel: this.tunnel,
      publicUrl: config.publicUrl ?? null,
      mcpUrls: this.mcpUrls(),
      auth: resolveAuth(config),
    };
  }

  subscribeStatus(listener: (status: McpServerStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  async configure(
    patch: McpServerConfigPatch,
    grantor?: ReadonlySet<DaemonPermission>,
  ): Promise<McpServerStatus> {
    const previous = this.configuring;
    let release!: () => void;
    this.configuring = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      const current = this.options.config.read();
      if (grantor) assertCanConfigure(patch, grantor);
      const next = mergeMcpServerConfig(current, patch);
      if (
        grantor &&
        exposesUnauthenticatedDefaults(
          current,
          next,
          patch,
          this.options.defaultPort ?? MCP_SERVER_DEFAULT_PORT,
        )
      ) {
        assertSubset(resolveAuth(next).defaultPermissions, grantor);
      }
      await this.options.config.write(next);
      await this.apply();
      return this.getStatus();
    } finally {
      release();
    }
  }

  getAccess(): McpServerAccess {
    return { credentials: this.credentials.list(), approvals: this.approvals.list() };
  }

  subscribeAccess(listener: (access: McpServerAccess) => void): () => void {
    this.accessListeners.add(listener);
    return () => this.accessListeners.delete(listener);
  }

  /** A static bearer token. `grantor` holds the permissions of whoever asks for it. */
  async createToken(input: {
    label: string;
    permissions: DaemonPermission[];
    expiresAt: string | null;
    grantor: ReadonlySet<DaemonPermission>;
  }): Promise<{ credential: McpServerCredential; token: string }> {
    assertSubset(input.permissions, input.grantor);
    if (input.expiresAt !== null) {
      const expiresAtMs = Date.parse(input.expiresAt);
      if (Number.isNaN(expiresAtMs) || expiresAtMs <= this.now().getTime()) {
        throw new McpServerError("invalid_config", "The expiry must be a future date.");
      }
    }
    try {
      return await this.credentials.issue({
        label: input.label,
        authKind: "token",
        permissions: input.permissions,
        expiresAt: input.expiresAt === null ? null : new Date(input.expiresAt).toISOString(),
        redirectHost: null,
      });
    } catch (error) {
      if (error instanceof CredentialLimitError) {
        throw new McpServerError("limit_reached", error.message);
      }
      throw error;
    }
  }

  revoke(credentialId: string): Promise<boolean> {
    return this.credentials.revoke(credentialId);
  }

  decideApproval(
    approvalId: string,
    decision: ApprovalDecision,
    grantor: ReadonlySet<DaemonPermission>,
  ): void {
    if (decision.kind === "approve") assertSubset(decision.permissions, grantor);
    if (!this.approvals.decide(approvalId, decision)) {
      throw new McpServerError(
        "approval_not_found",
        "This sign-in is no longer waiting. Ask the app to start again.",
      );
    }
  }

  createApprovalCode(
    permissions: DaemonPermission[],
    grantor: ReadonlySet<DaemonPermission>,
  ): { code: string; expiresAt: string } {
    assertSubset(permissions, grantor);
    try {
      return this.approvals.createCode(permissions);
    } catch (error) {
      if (error instanceof ApprovalLimitError) {
        throw new McpServerError("limit_reached", error.message);
      }
      throw error;
    }
  }

  /** Brings the listener and tunnel in line with the config. Runs one at a time. */
  private apply(): Promise<void> {
    const run = this.applying.then(() => this.reconcile());
    this.applying = run.catch((error) => {
      this.options.logger.error({ err: error }, "MCP Server reconcile failed");
    });
    return run;
  }

  private async reconcile(): Promise<void> {
    if (this.stopped) return;
    const config = this.options.config.read();
    const host = config.listenHost ?? MCP_SERVER_DEFAULT_LISTEN_HOST;
    const port = config.port ?? this.options.defaultPort ?? MCP_SERVER_DEFAULT_PORT;
    const listening = this.listener.kind === "listening" ? this.listener : null;
    const sameAddress =
      listening?.host === host && (config.port === undefined || listening.port === port);
    if (!config.enabled || (listening && !sameAddress)) {
      await this.options.tunnels.close(TUNNEL_EXPOSURE_ID).catch(() => undefined);
      await this.closeListener();
    }
    if (config.enabled && this.listener.kind !== "listening") {
      await this.listen(host, port);
    }
    await this.reconcileTunnel(config);
    this.emitStatus();
  }

  private async listen(host: string, port: number): Promise<void> {
    const server = createServer(
      createMcpServerRequestListener({
        oauth: this.oauth!,
        approvals: this.approvals,
        credentials: this.credentials,
        auth: () => resolveAuth(this.options.config.read()),
        origins: () => this.origins(),
        createMcpServer: async (permissions) => this.options.createMcpServer(permissions),
        logger: this.options.logger,
      }),
    );
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host.replace(/^\[|\]$/gu, ""), () => {
          server.off("error", reject);
          resolve();
        });
      });
    } catch (error) {
      this.listener = { kind: "error", host, port, error: describe(error) };
      this.options.logger.warn({ err: error, host, port }, "MCP Server could not listen");
      return;
    }
    const address = server.address();
    const boundPort = typeof address === "object" && address ? address.port : port;
    this.listener = { kind: "listening", server, host, port: boundPort };
    this.options.logger.info({ host, port: boundPort }, "MCP Server listening");
  }

  private async closeListener(): Promise<void> {
    const listener = this.listener;
    this.listener = { kind: "stopped" };
    if (listener.kind !== "listening") return;
    listener.server.closeAllConnections();
    await new Promise<void>((resolve) => listener.server.close(() => resolve()));
  }

  private async reconcileTunnel(config: DaemonMcpServerConfig): Promise<void> {
    const listening = this.listener.kind === "listening" ? this.listener : null;
    const savedProviderId = config.tunnelProviderId ?? null;
    const activeProviderId = listening && savedProviderId ? savedProviderId : undefined;
    const target = listening ? { host: reachableHost(listening.host), port: listening.port } : null;
    const current = this.options.tunnels.getExposure(TUNNEL_EXPOSURE_ID);
    if (
      current &&
      (current.providerId !== activeProviderId ||
        current.target.host !== target?.host ||
        current.target.port !== target?.port)
    ) {
      await this.options.tunnels.close(TUNNEL_EXPOSURE_ID);
    }
    if (!savedProviderId) {
      this.tunnel = null;
      return;
    }
    if (!target) {
      this.tunnel = {
        providerId: savedProviderId,
        state: "closed",
        url: null,
        stability: null,
        detail: null,
        error: null,
      };
      return;
    }
    if (this.options.tunnels.getExposure(TUNNEL_EXPOSURE_ID)) return;
    try {
      const exposure = await this.options.tunnels.expose({
        id: TUNNEL_EXPOSURE_ID,
        providerId: savedProviderId,
        host: target.host,
        port: target.port,
        label: "MCP Server",
        slug: "paseo-mcp",
        waitForReady: false,
      });
      this.trackExposure(exposure);
    } catch (error) {
      // Provider plugins register late. A providers.changed event retries.
      this.tunnel = {
        providerId: savedProviderId,
        state: "error",
        url: null,
        stability: null,
        detail: null,
        error: describe(error),
      };
    }
  }

  private trackExposure(exposure: TunnelExposure): void {
    if (exposure.providerId !== this.options.config.read().tunnelProviderId) return;
    this.tunnel = {
      providerId: exposure.providerId,
      state: exposure.state,
      url: exposure.url,
      stability: exposure.stability,
      detail: exposure.detail,
      error: exposure.error,
    };
    this.emitStatus();
  }

  private listenerStatus(): McpServerListenerStatus {
    const config = this.options.config.read();
    const listener = this.listener;
    if (listener.kind === "listening") {
      return {
        host: listener.host,
        port: listener.port,
        state: "listening",
        url: `http://${urlHost(reachableHost(listener.host))}:${listener.port}/mcp`,
        error: null,
      };
    }
    return {
      host: config.listenHost ?? MCP_SERVER_DEFAULT_LISTEN_HOST,
      port: config.port ?? this.options.defaultPort ?? MCP_SERVER_DEFAULT_PORT,
      state: listener.kind,
      url: null,
      error: listener.kind === "error" ? listener.error : null,
    };
  }

  private tunnelUrl(): string | null {
    return this.tunnel && this.tunnel.state !== "closed" ? this.tunnel.url : null;
  }

  private origins(): string[] {
    const listener = this.listener;
    if (listener.kind !== "listening") return [];
    return knownOrigins({
      listenHost: listener.host,
      port: listener.port,
      tunnelUrl: this.tunnelUrl(),
      publicUrl: this.options.config.read().publicUrl ?? null,
    });
  }

  private mcpUrls(): string[] {
    const listener = this.listener;
    if (listener.kind !== "listening") return [];
    const urls: string[] = [];
    const publicUrl = this.options.config.read().publicUrl;
    if (publicUrl) urls.push(`${publicUrl}/mcp`);
    const tunnelUrl = this.tunnelUrl();
    if (tunnelUrl) urls.push(`${new URL(tunnelUrl).origin}/mcp`);
    if (WILDCARD_HOSTS.has(listener.host)) {
      for (const address of lanAddresses()) urls.push(`http://${address}:${listener.port}/mcp`);
    }
    urls.push(`http://${urlHost(reachableHost(listener.host))}:${listener.port}/mcp`);
    return urls;
  }

  private emitStatus(): void {
    if (this.statusListeners.size === 0) return;
    const status = this.getStatus();
    for (const listener of this.statusListeners) listener(status);
  }

  private emitAccess(): void {
    if (this.accessListeners.size === 0) return;
    const access = this.getAccess();
    for (const listener of this.accessListeners) listener(access);
  }
}
