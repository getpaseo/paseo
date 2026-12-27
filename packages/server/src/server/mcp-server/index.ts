import { createServer, type IncomingMessage, type Server } from "node:http";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import type express from "express";
import type { Logger } from "pino";
import type { McpServer } from "@modelcontextprotocol/server";
import type {
  DaemonPermission,
  McpServerAccess,
  McpServerConfigureAuthPatch,
  McpServerCredential,
  McpServerStatus,
  McpServerTunnelStatus,
  TunnelExposure,
} from "@getpaseo/protocol/messages";
import type { DaemonDatabase } from "../database/index.js";
import type { DaemonMcpServerAuthConfig, DaemonMcpServerConfig } from "../persisted-config.js";
import type { TunnelManager } from "../tunnels/manager.js";
import { ApprovalLimitError, Approvals } from "./internal/approvals.js";
import { CredentialLimitError, CredentialStore } from "./internal/credential-store.js";
import {
  createMcpServerRoutes,
  createMcpServerTunnelListener,
  type McpServerAuth,
  type McpServerHttpDependencies,
  type OAuthAvailability,
} from "./internal/http-server.js";
import { OAuthServer } from "./internal/oauth.js";
import { isHttpsOrLoopback, knownOrigins, resolveRequestOrigin } from "./internal/origins.js";
import { loadSigningKey, SigningKeyError } from "./internal/signing-key.js";

export { mcpServerSchema } from "./internal/schema.js";

const TUNNEL_EXPOSURE_ID = "mcp-server";
const WILDCARD_HOSTS = new Set(["0.0.0.0", "::", "[::]"]);
const TUNNEL_REQUIRES_AUTH_MESSAGE = "Keep Bearer tokens or OAuth on while a tunnel is set.";
/** Paths that serve MCP on the daemon port. */
// COMPAT(legacyExternalMcpPath): added in v0.21.4, remove `/mcp/agents` after 2027-06-14.
const DAEMON_MCP_PATHS = ["/mcp", "/mcp/agents"];

export type McpServerErrorCode =
  | "invalid_config"
  | "permission_denied"
  | "limit_reached"
  | "approval_not_found"
  | "unavailable";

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
  tunnelProviderId?: string | null;
  publicUrl?: string | null;
  auth?: McpServerConfigureAuthPatch;
}

export type ApprovalDecision =
  | { kind: "approve"; permissions: DaemonPermission[] }
  | { kind: "deny" };

export interface McpServerDaemonAddress {
  host: string;
  port: number;
}

export interface McpServerOptions {
  /** The daemon database, opened with `mcpServerSchema`. Tokens are stored there. */
  database: DaemonDatabase;
  config: {
    read(): DaemonMcpServerConfig;
    /** Reads, changes, and saves the settings as one step. A `change` that throws saves nothing. */
    update(change: (current: DaemonMcpServerConfig) => DaemonMcpServerConfig): Promise<void>;
  };
  /** The daemon's main TCP listen address, or null when the daemon listens on a Unix socket. */
  getDaemonAddress(): McpServerDaemonAddress | null;
  tunnels: Pick<TunnelManager, "expose" | "close" | "getExposure" | "subscribe">;
  /** Builds an MCP server with only the top-level tools these permissions allow. */
  createMcpServer(permissions: readonly DaemonPermission[]): Promise<McpServer> | McpServer;
  logger: Logger;
  now?: () => Date;
}

type TunnelListenerState =
  | { kind: "stopped" }
  | { kind: "listening"; server: Server; port: number };

function firstHeader(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function urlHost(host: string): string {
  return isIP(host) === 6 ? `[${host}]` : host;
}

/** The address a local process uses to reach a daemon bound to `host`. */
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
  if (!isHttpsOrLoopback(url)) {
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

function resolveAuth(config: DaemonMcpServerConfig): McpServerAuth {
  return {
    bearerTokens: config.auth?.bearerTokens ?? true,
    oauth: config.auth?.oauth ?? false,
    defaultPermissions: [...(config.auth?.defaultPermissions ?? [])],
  };
}

/** With every auth method off, each request gets the default permissions. */
function isOpen(auth: McpServerAuth): boolean {
  return !auth.bearerTokens && !auth.oauth;
}

/** Network settings need `tunnel.manage`. Who may connect needs `access.manage`. */
function assertCanConfigure(
  patch: McpServerConfigPatch,
  grantor: ReadonlySet<DaemonPermission>,
): void {
  const touchesNetwork =
    patch.enabled !== undefined ||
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

/** Whether `next` serves at an address `current` did not. */
function widensExposure(current: DaemonMcpServerConfig, next: DaemonMcpServerConfig): boolean {
  if (current.enabled !== true) return true;
  if (next.tunnelProviderId && next.tunnelProviderId !== current.tunnelProviderId) return true;
  return Boolean(next.publicUrl && next.publicUrl !== current.publicUrl);
}

/**
 * Whether `next` hands the default permissions to anyone new: either it turns the last auth method
 * off, or it opens another address while all are off. Whoever does that must hold those permissions.
 */
function exposesDefaultPermissions(
  current: DaemonMcpServerConfig,
  next: DaemonMcpServerConfig,
): boolean {
  if (next.enabled !== true || !isOpen(resolveAuth(next))) return false;
  if (!isOpen(resolveAuth(current))) return true;
  return widensExposure(current, next);
}

function mergeConfig(
  current: DaemonMcpServerConfig,
  patch: McpServerConfigPatch,
  publicUrl: string | null | undefined,
): DaemonMcpServerConfig {
  const next: DaemonMcpServerConfig = { ...current };
  if (patch.enabled !== undefined) next.enabled = patch.enabled;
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
    if (patch.auth.oauth !== undefined) nextAuth.oauth = patch.auth.oauth;
    if (patch.auth.defaultPermissions !== undefined) {
      nextAuth.defaultPermissions = [...new Set(patch.auth.defaultPermissions)];
    }
    next.auth = nextAuth;
  }
  return next;
}

/**
 * MCP Server: Paseo's top-level tools over HTTP at `/mcp` on the daemon's main server.
 * Each client uses a revocable Bearer token with explicit permissions: one the owner created, or
 * one issued over OAuth to an app the owner approved from a connected device. With both off, every
 * client gets the default permissions. When a tunnel is configured, an internal loopback-only
 * listener (`127.0.0.1:0`) mounts only these routes so the tunnel never exposes the rest of the
 * daemon.
 */
export class PaseoMcpServer {
  /** MCP and OAuth routes for the daemon port. Other paths fall through. */
  readonly routes: express.RequestHandler;

  private readonly now: () => Date;
  private readonly credentials: CredentialStore;
  private readonly approvals: Approvals;
  private readonly httpDependencies: McpServerHttpDependencies;
  /** Built on first use, so a daemon that never signs an app in stores no key. */
  private oauthServer: OAuthServer | null = null;
  /** Whether `/mcp` accepts requests. False until `start()` reconciles enabled config, and immediately false on `stop()`. */
  private active = false;
  /** The auth settings requests use. `reconcile` updates them once removed tunnels are closed. */
  private auth: McpServerAuth;
  private tunnelListener: TunnelListenerState = { kind: "stopped" };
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
    this.approvals = new Approvals(this.now);
    this.httpDependencies = {
      isEnabled: () => this.active,
      credentials: this.credentials,
      auth: () => this.auth,
      oauth: () => this.oauthAvailability(),
      approvals: this.approvals,
      createMcpServer: async (permissions) => this.options.createMcpServer(permissions),
      logger: this.options.logger,
    };
    this.routes = createMcpServerRoutes(this.httpDependencies, {
      mcpPaths: DAEMON_MCP_PATHS,
      origin: (req) => this.daemonOrigin(req),
    });
  }

  async start(): Promise<void> {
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
    this.active = false;
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    await this.applying;
    await this.options.tunnels.close(TUNNEL_EXPOSURE_ID).catch(() => undefined);
    await this.closeTunnelListener();
    this.approvals.clear();
  }

  getStatus(): McpServerStatus {
    const config = this.options.config.read();
    return {
      enabled: config.enabled === true,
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
    const publicUrl =
      typeof patch.publicUrl === "string" ? normalizePublicUrl(patch.publicUrl) : patch.publicUrl;
    await this.options.config.update((current) => {
      const next = mergeConfig(current, patch, publicUrl);
      if (next.tunnelProviderId && isOpen(resolveAuth(next))) {
        throw new McpServerError("invalid_config", TUNNEL_REQUIRES_AUTH_MESSAGE);
      }
      if (exposesDefaultPermissions(current, next)) {
        assertSubset(resolveAuth(next).defaultPermissions, grantor);
      }
      return next;
    });
    await this.apply();
    return this.getStatus();
  }

  getAccess(): McpServerAccess {
    return { credentials: this.credentials.list(), approvals: this.approvals.list() };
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

  async revoke(credentialId: string): Promise<boolean> {
    return this.credentials.revoke(credentialId);
  }

  /** Settles an app's waiting sign-in. `grantor` holds the permissions of whoever decides. */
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

  /** A one-time code that approves one sign-in. `grantor` holds the permissions of whoever asks. */
  createApprovalCode(
    permissions: DaemonPermission[],
    grantor: ReadonlySet<DaemonPermission>,
  ): { code: string; expiresAt: string } {
    assertSubset(permissions, grantor);
    if (!resolveAuth(this.options.config.read()).oauth) {
      throw new McpServerError("unavailable", "Turn on OAuth before creating an approval code.");
    }
    const oauth = this.oauthAvailability();
    if (oauth.kind === "unavailable") {
      throw new McpServerError("unavailable", oauth.reason);
    }
    try {
      return this.approvals.createCode(permissions);
    } catch (error) {
      if (error instanceof ApprovalLimitError) {
        throw new McpServerError("limit_reached", error.message);
      }
      throw error;
    }
  }

  /**
   * The sign-in server. Its signing key lives in the daemon database; a damaged key keeps sign-in
   * unavailable instead of being replaced, which would sign every registered app out.
   */
  private oauthAvailability(): OAuthAvailability {
    if (this.oauthServer) return { kind: "ready", server: this.oauthServer };
    try {
      const key = loadSigningKey(this.options.database, this.now);
      this.oauthServer = new OAuthServer(key, this.now);
      return { kind: "ready", server: this.oauthServer };
    } catch (error) {
      if (!(error instanceof SigningKeyError)) {
        this.options.logger.error(
          { err: error },
          "MCP Server could not load its OAuth signing key",
        );
        return { kind: "unavailable", reason: "Sign-in is unavailable. See the daemon log." };
      }
      this.options.logger.error({ err: error }, "MCP Server refuses a damaged OAuth signing key");
      return { kind: "unavailable", reason: error.message };
    }
  }

  /** The owner's address a request on the daemon port reached, for OAuth metadata. */
  private daemonOrigin(req: IncomingMessage): string | null {
    return resolveRequestOrigin(
      knownOrigins({ daemon: this.options.getDaemonAddress(), publicUrl: this.publicUrl() }),
      {
        host: firstHeader(req, "host"),
        forwardedHost: firstHeader(req, "x-forwarded-host"),
      },
    );
  }

  /** Brings runtime state and tunnel exposure in line with the config. Runs one at a time. */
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
    const enabled = config.enabled === true;
    const nextAuth = resolveAuth(config);
    const savedProviderId = config.tunnelProviderId ?? null;
    const canOpenTunnel = enabled && savedProviderId !== null && !isOpen(nextAuth);

    if (!enabled) {
      this.active = false;
    }
    if (!enabled || !nextAuth.oauth) {
      // Sign-ins in progress cannot finish once sign-in is off, so the owner is not asked about them.
      this.approvals.clear();
    }

    const currentExposure = this.options.tunnels.getExposure(TUNNEL_EXPOSURE_ID);
    // A tunnel that reports an error stays open but may not recover, so saving it again reopens it.
    const keepCurrentTunnel =
      canOpenTunnel &&
      currentExposure?.providerId === savedProviderId &&
      currentExposure.state !== "error" &&
      this.tunnelListener.kind === "listening" &&
      currentExposure.target.host === "127.0.0.1" &&
      currentExposure.target.port === this.tunnelListener.port;

    if (!keepCurrentTunnel) {
      if (currentExposure) {
        await this.options.tunnels.close(TUNNEL_EXPOSURE_ID).catch(() => undefined);
      }
      await this.closeTunnelListener();
    }

    // Any removed tunnel exposure and ephemeral listener are closed by now, and any new tunnel is
    // not open yet, so a tunnel never serves requests under looser auth settings meant for local use.
    this.auth = nextAuth;
    this.active = enabled && !this.stopped;

    await this.reconcileTunnel({
      enabled: this.active,
      savedProviderId,
      authenticated: !isOpen(nextAuth),
      keepCurrentTunnel,
    });

    if (config.publicUrl && !this.publicUrl()) {
      this.options.logger.warn(
        { publicUrl: config.publicUrl },
        "MCP Server ignores the saved public URL: it must use https, or http for localhost",
      );
    }
    this.emitStatus();
  }

  private async startTunnelListener(): Promise<number> {
    // A tunnel may rewrite Host to the address it forwards to, so a request arriving here answers
    // as the tunnel whatever its headers say.
    const routes = createMcpServerRoutes(this.httpDependencies, {
      mcpPaths: ["/mcp"],
      origin: () => this.tunnelOrigin(),
    });
    const server = createServer(createMcpServerTunnelListener(routes));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw new Error("MCP Server tunnel listener did not expose a TCP port");
    }
    this.tunnelListener = { kind: "listening", server, port: address.port };
    this.options.logger.info(
      { host: "127.0.0.1", port: address.port },
      "MCP Server internal tunnel listener started",
    );
    return address.port;
  }

  private async closeTunnelListener(): Promise<void> {
    const listener = this.tunnelListener;
    this.tunnelListener = { kind: "stopped" };
    if (listener.kind !== "listening") return;
    listener.server.closeAllConnections();
    await new Promise<void>((resolve) => listener.server.close(() => resolve()));
  }

  private async reconcileTunnel(input: {
    enabled: boolean;
    savedProviderId: string | null;
    authenticated: boolean;
    keepCurrentTunnel: boolean;
  }): Promise<void> {
    const { enabled, savedProviderId, authenticated, keepCurrentTunnel } = input;
    if (!savedProviderId) {
      this.tunnel = null;
      return;
    }
    if (!authenticated) {
      this.options.logger.warn(
        { providerId: savedProviderId },
        "MCP Server refuses to open a tunnel while Bearer tokens and OAuth are off",
      );
      this.tunnel = {
        providerId: savedProviderId,
        state: "error",
        url: null,
        stability: null,
        detail: null,
        error: TUNNEL_REQUIRES_AUTH_MESSAGE,
      };
      return;
    }
    if (!enabled) {
      // The saved tunnel stays visible while MCP Server is off, so the owner sees it will return.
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
    if (keepCurrentTunnel || this.stopped) return;
    try {
      const port = await this.startTunnelListener();
      if (this.stopped) {
        await this.closeTunnelListener();
        return;
      }
      const exposure = await this.options.tunnels.expose({
        id: TUNNEL_EXPOSURE_ID,
        providerId: savedProviderId,
        host: "127.0.0.1",
        port,
        label: "MCP Server",
        slug: "paseo-mcp",
        waitForReady: false,
      });
      // The provider may already have reported ready, which makes the returned snapshot stale.
      this.trackExposure(this.options.tunnels.getExposure(TUNNEL_EXPOSURE_ID) ?? exposure);
    } catch (error) {
      await this.closeTunnelListener();
      this.options.logger.warn(
        { err: error, providerId: savedProviderId },
        "MCP Server could not open its tunnel",
      );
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
    if (!this.active || isOpen(this.auth)) return;
    // TunnelManager drops an exposure once it ends, whether closed or failed.
    const ended = this.options.tunnels.getExposure(TUNNEL_EXPOSURE_ID) === null;
    this.tunnel = {
      providerId: exposure.providerId,
      state: exposure.state,
      url: ended ? null : exposure.url,
      stability: ended ? null : exposure.stability,
      detail: exposure.detail,
      error: exposure.error,
    };
    this.emitStatus();
    // An exposure that ends on its own is removed without calling reconcile(). Tear down the
    // internal listener for that port so no unused listener stays open.
    if (
      ended &&
      this.tunnelListener.kind === "listening" &&
      exposure.target.host === "127.0.0.1" &&
      exposure.target.port === this.tunnelListener.port
    ) {
      const portToClose = exposure.target.port;
      const run = this.applying.then(() => this.closeOrphanedTunnelListener(portToClose));
      this.applying = run.catch((error) => {
        this.options.logger.error({ err: error }, "MCP Server tunnel listener cleanup failed");
      });
    }
  }

  private async closeOrphanedTunnelListener(port: number): Promise<void> {
    if (
      this.tunnelListener.kind === "listening" &&
      this.tunnelListener.port === port &&
      !this.options.tunnels.getExposure(TUNNEL_EXPOSURE_ID)
    ) {
      await this.closeTunnelListener();
    }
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
    if (!tunnel?.url) return null;
    return new URL(tunnel.url).origin;
  }

  private mcpUrls(): string[] {
    if (this.options.config.read().enabled !== true) return [];
    const urls: string[] = [];
    const add = (url: string) => {
      if (!urls.includes(url)) urls.push(url);
    };
    const publicUrl = this.publicUrl();
    if (publicUrl) add(`${publicUrl}/mcp`);
    const tunnelOrigin = this.tunnelOrigin();
    if (tunnelOrigin) add(`${tunnelOrigin}/mcp`);
    const daemonAddress = this.options.getDaemonAddress();
    if (daemonAddress) {
      if (WILDCARD_HOSTS.has(daemonAddress.host)) {
        for (const address of lanAddresses()) {
          add(`http://${address}:${daemonAddress.port}/mcp`);
        }
      }
      add(`http://${urlHost(reachableHost(daemonAddress.host))}:${daemonAddress.port}/mcp`);
    }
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
