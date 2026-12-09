import { createServer, type IncomingMessage, type Server } from "node:http";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import path from "node:path";
import type { Logger } from "pino";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  EXTERNAL_MCP_DEFAULT_LISTEN_HOST,
  EXTERNAL_MCP_DEFAULT_PORT,
  type DaemonPermission,
  type ExternalMcpAccess,
  type ExternalMcpCredential,
  type ExternalMcpListenerStatus,
  type ExternalMcpStatus,
  type ExternalMcpTunnelStatus,
  type TunnelExposure,
} from "@getpaseo/protocol/messages";
import type { ExternalMcpConfig } from "../persisted-config.js";
import type { TunnelManager } from "../tunnels/manager.js";
import { Approvals, ApprovalLimitError } from "./internal/approvals.js";
import { CredentialLimitError, CredentialStore } from "./internal/credential-store.js";
import { createExternalMcpRequestListener } from "./internal/http-server.js";
import { OAuthServer } from "./internal/oauth.js";
import { isHttpsOrLoopback, knownOrigins, resolveRequestOrigin } from "./internal/origins.js";
import { loadSigningKey } from "./internal/signing-key.js";

const TUNNEL_EXPOSURE_ID = "external-mcp";
const TUNNEL_INGRESS_HOST = "127.0.0.1";
const WILDCARD_HOSTS = new Set(["0.0.0.0", "::", "[::]"]);

export type ExternalMcpErrorCode =
  | "invalid_config"
  | "permission_denied"
  | "limit_reached"
  | "approval_not_found"
  | "unavailable";

export class ExternalMcpError extends Error {
  constructor(
    readonly code: ExternalMcpErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ExternalMcpError";
  }
}

export interface ExternalMcpConfigPatch {
  enabled?: boolean;
  listenHost?: string;
  port?: number;
  tunnelProviderId?: string | null;
  publicUrl?: string | null;
}

export type ApprovalDecision =
  | { kind: "approve"; permissions: DaemonPermission[] }
  | { kind: "deny" };

export interface ExternalMcpOptions {
  paseoHome: string;
  config: {
    read(): ExternalMcpConfig;
    /** Reads, changes, and saves the settings as one step. */
    update(change: (current: ExternalMcpConfig) => ExternalMcpConfig): Promise<void>;
  };
  tunnels: Pick<TunnelManager, "expose" | "close" | "getExposure" | "subscribe">;
  /** The daemon's "Enable tools" switch. While it is off, External MCP lists no tools. */
  tools: {
    enabled(): boolean;
    subscribe(listener: () => void): () => void;
  };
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

/**
 * Whether the stored credentials and signing key loaded. Until they have, nothing serves sign-ins
 * and nothing writes the credentials file, so a file this daemon cannot read is never replaced.
 */
type Startup =
  | { kind: "pending" }
  | { kind: "ready"; oauth: OAuthServer }
  | { kind: "failed"; error: string };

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
    throw new ExternalMcpError("invalid_config", "The public URL is not a valid URL.");
  }
  if (!isHttpsOrLoopback(url)) {
    throw new ExternalMcpError(
      "invalid_config",
      "The public URL must start with https://, or http:// for localhost.",
    );
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new ExternalMcpError(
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
    throw new ExternalMcpError(
      "permission_denied",
      `You cannot grant permissions you do not hold: ${missing.join(", ")}.`,
    );
  }
}

/**
 * External MCP: Paseo's tools over HTTP for apps outside the daemon, each signed in with its own
 * revocable credential. It owns a dedicated listener, never the daemon's port. A tunnel or the
 * owner's own proxy adds public URLs; all of them work at the same time.
 */
export class ExternalMcp {
  private readonly now: () => Date;
  private readonly credentials: CredentialStore;
  private readonly approvals: Approvals;
  private startup: Startup = { kind: "pending" };
  private listener: ListenerState = { kind: "stopped" };
  /**
   * Where the tunnel delivers requests. Tunnels may rewrite Host to the address they forward to,
   * so a request that arrives here answers as the tunnel whatever its headers say.
   */
  private tunnelIngress: { server: Server; port: number } | null = null;
  private tunnel: ExternalMcpTunnelStatus | null = null;
  private readonly statusListeners = new Set<(status: ExternalMcpStatus) => void>();
  private readonly accessListeners = new Set<(access: ExternalMcpAccess) => void>();
  private readonly cleanups: Array<() => void> = [];
  private applying: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(private readonly options: ExternalMcpOptions) {
    this.now = options.now ?? (() => new Date());
    const directory = path.join(options.paseoHome, "external-mcp");
    this.credentials = new CredentialStore(path.join(directory, "credentials.json"), this.now);
    this.approvals = new Approvals(this.now);
  }

  async start(): Promise<void> {
    const directory = path.join(this.options.paseoHome, "external-mcp");
    try {
      await this.credentials.load();
      const signingKey = await loadSigningKey(path.join(directory, "oauth-signing-key"));
      this.startup = { kind: "ready", oauth: new OAuthServer(signingKey, this.now) };
    } catch (error) {
      this.options.logger.error({ err: error }, "External MCP could not load its credentials");
      this.startup = {
        kind: "failed",
        error: `Could not load External MCP credentials from ${directory}. See the daemon log.`,
      };
    }
    this.cleanups.push(
      this.credentials.subscribe(() => this.emitAccess()),
      this.approvals.subscribe(() => this.emitAccess()),
      this.options.tools.subscribe(() => this.emitStatus()),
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
    await this.closeTunnelIngress();
    await this.closeListener();
    this.approvals.dispose();
    await this.credentials.flush();
  }

  getStatus(): ExternalMcpStatus {
    const config = this.options.config.read();
    return {
      enabled: config.enabled === true,
      toolsEnabled: this.options.tools.enabled(),
      listener: this.listenerStatus(),
      tunnel: this.tunnel,
      publicUrl: this.publicUrl(),
      mcpUrls: this.mcpUrls(),
    };
  }

  subscribeStatus(listener: (status: ExternalMcpStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  async configure(patch: ExternalMcpConfigPatch): Promise<ExternalMcpStatus> {
    // Validate before queueing, so a bad URL fails without touching the settings.
    const publicUrl =
      typeof patch.publicUrl === "string" ? normalizePublicUrl(patch.publicUrl) : patch.publicUrl;
    await this.options.config.update((current) => {
      const next: ExternalMcpConfig = { ...current };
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
      return next;
    });
    await this.apply();
    return this.getStatus();
  }

  getAccess(): ExternalMcpAccess {
    return { credentials: this.credentials.list(), approvals: this.approvals.list() };
  }

  subscribeAccess(listener: (access: ExternalMcpAccess) => void): () => void {
    this.accessListeners.add(listener);
    return () => this.accessListeners.delete(listener);
  }

  /** A static bearer token. `grantor` holds the permissions of whoever asks for it. */
  async createToken(input: {
    label: string;
    permissions: DaemonPermission[];
    expiresAt: string | null;
    grantor: ReadonlySet<DaemonPermission>;
  }): Promise<{ credential: ExternalMcpCredential; token: string }> {
    this.ready();
    assertSubset(input.permissions, input.grantor);
    if (input.expiresAt !== null) {
      const expiresAtMs = Date.parse(input.expiresAt);
      if (Number.isNaN(expiresAtMs) || expiresAtMs <= this.now().getTime()) {
        throw new ExternalMcpError("invalid_config", "The expiry must be a future date.");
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
        throw new ExternalMcpError("limit_reached", error.message);
      }
      throw error;
    }
  }

  async revoke(credentialId: string): Promise<boolean> {
    this.ready();
    return this.credentials.revoke(credentialId);
  }

  decideApproval(
    approvalId: string,
    decision: ApprovalDecision,
    grantor: ReadonlySet<DaemonPermission>,
  ): void {
    if (decision.kind === "approve") assertSubset(decision.permissions, grantor);
    if (!this.approvals.decide(approvalId, decision)) {
      throw new ExternalMcpError(
        "approval_not_found",
        "This sign-in is no longer waiting. Ask the app to start again.",
      );
    }
  }

  createApprovalCode(
    permissions: DaemonPermission[],
    grantor: ReadonlySet<DaemonPermission>,
  ): { code: string; expiresAt: string } {
    this.ready();
    assertSubset(permissions, grantor);
    try {
      return this.approvals.createCode(permissions);
    } catch (error) {
      if (error instanceof ApprovalLimitError) {
        throw new ExternalMcpError("limit_reached", error.message);
      }
      throw error;
    }
  }

  /** The sign-in server, once the stored credentials loaded. */
  private ready(): OAuthServer {
    if (this.startup.kind === "ready") return this.startup.oauth;
    throw new ExternalMcpError(
      "unavailable",
      this.startup.kind === "failed" ? this.startup.error : "External MCP is still starting.",
    );
  }

  /** Brings the listener and tunnel in line with the config. Runs one at a time. */
  private apply(): Promise<void> {
    const run = this.applying.then(() => this.reconcile());
    this.applying = run.catch((error) => {
      this.options.logger.error({ err: error }, "External MCP reconcile failed");
    });
    return run;
  }

  private async reconcile(): Promise<void> {
    if (this.stopped) return;
    const config = this.options.config.read();
    const host = config.listenHost ?? EXTERNAL_MCP_DEFAULT_LISTEN_HOST;
    const port = config.port ?? this.options.defaultPort ?? EXTERNAL_MCP_DEFAULT_PORT;
    const listening = this.listener.kind === "listening" ? this.listener : null;
    const sameAddress =
      listening?.host === host && (config.port === undefined || listening.port === port);
    if (!config.enabled || (listening && !sameAddress)) {
      await this.closeListener();
    }
    if (config.enabled && this.listener.kind !== "listening") {
      await this.listen(host, port);
    }
    await this.reconcileTunnel(config);
    if (config.publicUrl && !this.publicUrl()) {
      this.options.logger.warn(
        { publicUrl: config.publicUrl },
        "External MCP ignores the saved public URL: it must use https, or http for localhost",
      );
    }
    this.emitStatus();
  }

  /** Starts an HTTP server for the External MCP routes that answers as `origin(req)`. */
  private async serve(
    host: string,
    port: number,
    origin: (req: IncomingMessage) => string | null,
  ): Promise<Server> {
    const oauth = this.ready();
    const server = createServer(
      createExternalMcpRequestListener({
        oauth,
        approvals: this.approvals,
        credentials: this.credentials,
        origin,
        createMcpServer: async (credential) => this.createMcpServer(credential),
        logger: this.options.logger,
      }),
    );
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host.replace(/^\[|\]$/gu, ""), () => {
        server.off("error", reject);
        resolve();
      });
    });
    return server;
  }

  private async listen(host: string, port: number): Promise<void> {
    let server: Server;
    try {
      server = await this.serve(host, port, (req) =>
        resolveRequestOrigin(this.origins(), {
          host: firstHeader(req, "host"),
          forwardedHost: firstHeader(req, "x-forwarded-host"),
        }),
      );
    } catch (error) {
      this.listener = { kind: "error", host, port, error: describe(error) };
      this.options.logger.warn({ err: error, host, port }, "External MCP could not listen");
      return;
    }
    const address = server.address();
    const boundPort = typeof address === "object" && address ? address.port : port;
    this.listener = { kind: "listening", server, host, port: boundPort };
    this.options.logger.info({ host, port: boundPort }, "External MCP listening");
  }

  private async openTunnelIngress(): Promise<{ server: Server; port: number }> {
    if (this.tunnelIngress) return this.tunnelIngress;
    const server = await this.serve(TUNNEL_INGRESS_HOST, 0, () => this.tunnelOrigin());
    const address = server.address();
    if (typeof address !== "object" || !address) {
      server.close();
      throw new Error("The tunnel ingress has no port.");
    }
    this.tunnelIngress = { server, port: address.port };
    return this.tunnelIngress;
  }

  private async closeTunnelIngress(): Promise<void> {
    const ingress = this.tunnelIngress;
    this.tunnelIngress = null;
    if (!ingress) return;
    ingress.server.closeAllConnections();
    await new Promise<void>((resolve) => ingress.server.close(() => resolve()));
  }

  private async closeListener(): Promise<void> {
    const listener = this.listener;
    this.listener = { kind: "stopped" };
    if (listener.kind !== "listening") return;
    listener.server.closeAllConnections();
    await new Promise<void>((resolve) => listener.server.close(() => resolve()));
  }

  private async reconcileTunnel(config: ExternalMcpConfig): Promise<void> {
    const providerId = this.listener.kind === "listening" ? config.tunnelProviderId : undefined;
    const current = this.options.tunnels.getExposure(TUNNEL_EXPOSURE_ID);
    if (!providerId) {
      if (current) await this.options.tunnels.close(TUNNEL_EXPOSURE_ID);
      await this.closeTunnelIngress();
      this.tunnel = null;
      return;
    }
    try {
      const ingress = await this.openTunnelIngress();
      if (
        current &&
        (current.providerId !== providerId ||
          current.target.host !== TUNNEL_INGRESS_HOST ||
          current.target.port !== ingress.port)
      ) {
        await this.options.tunnels.close(TUNNEL_EXPOSURE_ID);
      }
      if (this.options.tunnels.getExposure(TUNNEL_EXPOSURE_ID)) return;
      const exposure = await this.options.tunnels.expose({
        id: TUNNEL_EXPOSURE_ID,
        providerId,
        host: TUNNEL_INGRESS_HOST,
        port: ingress.port,
        label: "External MCP",
        slug: "paseo-mcp",
        waitForReady: false,
      });
      // The provider may already have reported ready, which makes the returned snapshot stale.
      this.trackExposure(this.options.tunnels.getExposure(TUNNEL_EXPOSURE_ID) ?? exposure);
    } catch (error) {
      // Provider plugins register late. A providers.changed event retries.
      this.tunnel = {
        providerId,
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

  private async createMcpServer(credential: ExternalMcpCredential): Promise<McpServer> {
    return this.options.createMcpServer(this.options.tools.enabled() ? credential.permissions : []);
  }

  private listenerStatus(): ExternalMcpListenerStatus {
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
      host: config.listenHost ?? EXTERNAL_MCP_DEFAULT_LISTEN_HOST,
      port: config.port ?? this.options.defaultPort ?? EXTERNAL_MCP_DEFAULT_PORT,
      state: listener.kind,
      url: null,
      error: listener.kind === "error" ? listener.error : null,
    };
  }

  private tunnelUrl(): string | null {
    return this.tunnel && this.tunnel.state !== "closed" ? this.tunnel.url : null;
  }

  private tunnelOrigin(): string | null {
    const url = this.tunnelUrl();
    return url ? new URL(url).origin : null;
  }

  private origins(): string[] {
    const listener = this.listener;
    if (listener.kind !== "listening") return [];
    return knownOrigins({
      listenHost: listener.host,
      port: listener.port,
      publicUrl: this.publicUrl(),
    });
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
