import { createServer, type Server } from "node:http";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import type express from "express";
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
import type { DaemonDatabase } from "../database/index.js";
import type { DaemonMcpServerAuthConfig, DaemonMcpServerConfig } from "../persisted-config.js";
import type { TunnelManager } from "../tunnels/manager.js";
import { CredentialLimitError, CredentialStore } from "./internal/credential-store.js";

export { mcpServerSchema } from "./internal/credential-store.js";
import { createMcpServerRequestListener } from "./internal/http-server.js";

const TUNNEL_EXPOSURE_ID = "mcp-server";
const WILDCARD_HOSTS = new Set(["0.0.0.0", "::", "[::]"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const LOOPBACK_URL_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

export type McpServerErrorCode = "invalid_config" | "permission_denied" | "limit_reached";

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

export interface McpServerOptions {
  /** The daemon database, opened with `mcpServerSchema`. Tokens are stored there. */
  database: DaemonDatabase;
  config: {
    read(): DaemonMcpServerConfig;
    /** Reads, changes, and saves the settings as one step. A `change` that throws saves nothing. */
    update(change: (current: DaemonMcpServerConfig) => DaemonMcpServerConfig): Promise<void>;
  };
  tunnels: Pick<TunnelManager, "expose" | "close" | "getExposure" | "subscribe">;
  /** Builds an MCP server with only the top-level tools these permissions allow. */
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

/** Tokens cross this URL, so it must be HTTPS unless it never leaves this computer. */
function normalizePublicUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new McpServerError("invalid_config", "The public URL is not a valid URL.");
  }
  const isLoopbackHttp = url.protocol === "http:" && LOOPBACK_URL_HOSTNAMES.has(url.hostname);
  if (url.protocol !== "https:" && !isLoopbackHttp) {
    throw new McpServerError(
      "invalid_config",
      "The public URL must start with https://, or http:// for localhost.",
    );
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
    bearerTokens: config.auth?.bearerTokens ?? true,
    defaultPermissions: [...(config.auth?.defaultPermissions ?? [])],
  };
}

/** Network settings need `tunnel.manage`. Who may connect needs `access.manage`. */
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

function widensListenHost(current: DaemonMcpServerConfig, next: DaemonMcpServerConfig): boolean {
  const prevHost = (current.listenHost ?? MCP_SERVER_DEFAULT_LISTEN_HOST).trim().toLowerCase();
  const nextHost = (next.listenHost ?? MCP_SERVER_DEFAULT_LISTEN_HOST).trim().toLowerCase();
  if (nextHost === prevHost) return false;
  return !(LOOPBACK_HOSTS.has(nextHost) && !LOOPBACK_HOSTS.has(prevHost));
}

/** Whether `next` serves at an address `current` did not. */
function widensExposure(
  current: DaemonMcpServerConfig,
  next: DaemonMcpServerConfig,
  defaultPort: number,
): boolean {
  if (current.enabled !== true) return true;
  if (widensListenHost(current, next)) return true;
  if ((next.port ?? defaultPort) !== (current.port ?? defaultPort)) return true;
  if (next.tunnelProviderId && next.tunnelProviderId !== current.tunnelProviderId) return true;
  return Boolean(next.publicUrl && next.publicUrl !== current.publicUrl);
}

/**
 * Whether `next` hands the default permissions to anyone new: either it turns tokens off, or it
 * opens another address while they are off. Whoever does that must hold those permissions.
 */
function exposesDefaultPermissions(
  current: DaemonMcpServerConfig,
  next: DaemonMcpServerConfig,
  defaultPort: number,
): boolean {
  if (next.enabled !== true || resolveAuth(next).bearerTokens) return false;
  if (resolveAuth(current).bearerTokens) return true;
  return widensExposure(current, next, defaultPort);
}

function mergeConfig(
  current: DaemonMcpServerConfig,
  patch: McpServerConfigPatch,
  publicUrl: string | null | undefined,
): DaemonMcpServerConfig {
  const next: DaemonMcpServerConfig = { ...current };
  if (patch.enabled !== undefined) next.enabled = patch.enabled;
  if (patch.listenHost !== undefined) next.listenHost = patch.listenHost.trim();
  if (patch.port !== undefined) next.port = patch.port;
  if (patch.tunnelProviderId !== undefined) {
    if (patch.tunnelProviderId === null) delete next.tunnelProviderId;
    else next.tunnelProviderId = patch.tunnelProviderId;
  }
  if (publicUrl !== undefined) {
    if (publicUrl === null) delete next.publicUrl;
    else next.publicUrl = publicUrl;
  }
  if (patch.auth !== undefined) {
    const nextAuth: DaemonMcpServerAuthConfig = { ...current.auth };
    if (patch.auth.bearerTokens !== undefined) nextAuth.bearerTokens = patch.auth.bearerTokens;
    if (patch.auth.defaultPermissions !== undefined) {
      nextAuth.defaultPermissions = [...new Set(patch.auth.defaultPermissions)];
    }
    next.auth = nextAuth;
  }
  return next;
}

/**
 * MCP Server: Paseo's top-level tools over HTTP for clients outside Paseo, on a dedicated listener
 * (default 127.0.0.1:6770), never the daemon's port. Each client uses a revocable Bearer token
 * with explicit permissions, or the owner turns tokens off and picks default permissions. A tunnel
 * or the owner's reverse proxy adds addresses; all of them work at the same time.
 */
export class PaseoMcpServer {
  private readonly now: () => Date;
  private readonly credentials: CredentialStore;
  /** The auth settings requests use. `reconcile` updates them once removed addresses are closed. */
  private auth: McpServerAuthSettings;
  private listener: ListenerState = { kind: "stopped" };
  private tunnel: McpServerTunnelStatus | null = null;
  private readonly statusListeners = new Set<(status: McpServerStatus) => void>();
  private readonly accessListeners = new Set<(access: McpServerAccess) => void>();
  private readonly cleanups: Array<() => void> = [];
  private applying: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(private readonly options: McpServerOptions) {
    this.now = options.now ?? (() => new Date());
    this.auth = resolveAuth(options.config.read());
    this.credentials = new CredentialStore({
      database: options.database,
      now: this.now,
      logger: options.logger,
    });
  }

  async start(): Promise<void> {
    this.cleanups.push(
      this.credentials.subscribe(() => this.emitAccess()),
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
  }

  getStatus(): McpServerStatus {
    const config = this.options.config.read();
    return {
      enabled: config.enabled === true,
      listener: this.listenerStatus(),
      tunnel: this.tunnel,
      publicUrl: this.publicUrl(),
      mcpUrls: this.mcpUrls(),
      auth: resolveAuth(config),
    };
  }

  subscribeStatus(listener: (status: McpServerStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  /** Changes only the fields in `patch`. `grantor` holds the permissions of whoever asks. */
  async configure(
    patch: McpServerConfigPatch,
    grantor: ReadonlySet<DaemonPermission>,
  ): Promise<McpServerStatus> {
    assertCanConfigure(patch, grantor);
    if (patch.listenHost !== undefined && !patch.listenHost.trim()) {
      throw new McpServerError("invalid_config", "Listen host cannot be empty.");
    }
    const publicUrl =
      typeof patch.publicUrl === "string" ? normalizePublicUrl(patch.publicUrl) : patch.publicUrl;
    const defaultPort = this.options.defaultPort ?? MCP_SERVER_DEFAULT_PORT;
    await this.options.config.update((current) => {
      const next = mergeConfig(current, patch, publicUrl);
      if (exposesDefaultPermissions(current, next, defaultPort)) {
        assertSubset(resolveAuth(next).defaultPermissions, grantor);
      }
      return next;
    });
    await this.apply();
    return this.getStatus();
  }

  getAccess(): McpServerAccess {
    return { credentials: this.credentials.list() };
  }

  subscribeAccess(listener: (access: McpServerAccess) => void): () => void {
    this.accessListeners.add(listener);
    return () => this.accessListeners.delete(listener);
  }

  /** A static Bearer token. `grantor` holds the permissions of whoever asks for it. */
  async createToken(input: {
    label: string;
    permissions: DaemonPermission[];
    expiresAt: string | null;
    grantor: ReadonlySet<DaemonPermission>;
  }): Promise<{ credential: McpServerCredential; token: string }> {
    assertSubset(input.permissions, input.grantor);
    // SQLite text ends at a NUL, so such a label would be saved cut short.
    if (input.label.includes("\u0000")) {
      throw new McpServerError("invalid_config", "The name cannot contain a NUL character.");
    }
    if (input.expiresAt !== null) {
      const expiresAtMs = Date.parse(input.expiresAt);
      if (Number.isNaN(expiresAtMs) || expiresAtMs <= this.now().getTime()) {
        throw new McpServerError("invalid_config", "The expiry must be a future date.");
      }
    }
    try {
      return this.credentials.issue({
        label: input.label,
        permissions: input.permissions,
        expiresAt: input.expiresAt === null ? null : new Date(input.expiresAt).toISOString(),
      });
    } catch (error) {
      if (error instanceof CredentialLimitError) {
        throw new McpServerError("limit_reached", error.message);
      }
      throw error;
    }
  }

  async revoke(credentialId: string): Promise<boolean> {
    return this.credentials.revoke(credentialId);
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
    const exposure = this.options.tunnels.getExposure(TUNNEL_EXPOSURE_ID);
    if (exposure && exposure.providerId !== config.tunnelProviderId) {
      await this.options.tunnels.close(TUNNEL_EXPOSURE_ID).catch(() => undefined);
    }
    // Addresses the new settings drop are closed by now, and new ones are not open yet, so no
    // address ever serves requests with auth settings meant for a different set of addresses.
    this.auth = resolveAuth(config);
    if (config.enabled && this.listener.kind !== "listening") {
      await this.listen(host, port);
    }
    await this.reconcileTunnel(config);
    if (config.publicUrl && !this.publicUrl()) {
      this.options.logger.warn(
        { publicUrl: config.publicUrl },
        "MCP Server ignores the saved public URL: it must use https, or http for localhost",
      );
    }
    this.emitStatus();
  }

  private async listen(host: string, port: number): Promise<void> {
    const server = createServer(
      createMcpServerRequestListener({
        credentials: this.credentials,
        auth: () => this.auth,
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
      // The saved tunnel stays visible while the listener is off, so the owner sees it will return.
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
      // The provider may already have reported ready, which makes the returned snapshot stale.
      this.trackExposure(this.options.tunnels.getExposure(TUNNEL_EXPOSURE_ID) ?? exposure);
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

  /**
   * The public URL as an origin. The config file skips the checks `configure()` runs, so a saved
   * URL that fails them, such as plain http to another host, counts as unset.
   */
  private publicUrl(): string | null {
    const saved = this.options.config.read().publicUrl;
    if (!saved) return null;
    try {
      return normalizePublicUrl(saved);
    } catch {
      return null;
    }
  }

  private tunnelOrigin(): string | null {
    const tunnel = this.tunnel;
    if (!tunnel || tunnel.state === "closed" || !tunnel.url) return null;
    return new URL(tunnel.url).origin;
  }

  private mcpUrls(): string[] {
    const listener = this.listener;
    if (listener.kind !== "listening") return [];
    const urls: string[] = [];
    const publicUrl = this.publicUrl();
    if (publicUrl) urls.push(`${publicUrl}/mcp`);
    const tunnelOrigin = this.tunnelOrigin();
    if (tunnelOrigin) urls.push(`${tunnelOrigin}/mcp`);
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

// COMPAT(retiredAgentMcpRoute): added in v0.21.4, remove after 2027-06-14.
const RETIRED_AGENT_MCP_ROUTE = "/mcp/agents";

/**
 * Outside MCP clients used to call the daemon's agent bridge at `/mcp/agents`. That route no
 * longer serves tools. A POST gets 410 Gone with directions, because MCP clients such as Claude
 * Code show the body of a 410 and replace the body of a 404 with their own message.
 */
export function mountRetiredAgentMcpRoute(app: express.Express): void {
  app.post(RETIRED_AGENT_MCP_ROUTE, (_req, res) => {
    res.status(410).set("Cache-Control", "no-store").json({
      error: "gone",
      error_description:
        "This endpoint moved. Open Settings → MCP Server in Paseo for the new URL and access settings.",
    });
  });
}
