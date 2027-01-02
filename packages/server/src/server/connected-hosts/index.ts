export { DaemonLinkEndpoint, VirtualHostSocket } from "./link.js";
export { ConnectedHostSession } from "./session.js";
export { connectedHostsSchema } from "./saved-hosts.js";
import { randomUUID, createHash } from "node:crypto";
import type { Logger } from "pino";
import {
  createHostClient,
  createHostChannelTransport,
  createHostTransportFactory,
  parseHostTarget,
  HostTransportBudget,
} from "@getpaseo/client/node";
import type {
  ConnectionState,
  DaemonClient,
  DaemonHelloRejection,
} from "@getpaseo/client/internal/daemon-client";
import type { DaemonTransportFactory } from "@getpaseo/client/internal/daemon-client-transport-types";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { pinPairedHostLink } from "@getpaseo/protocol/host-target";
import {
  HostAddSchema,
  HostUpdateSchema,
  type HostDirectory,
  type HostSummary,
  type HostAdd,
  type HostUpdate,
} from "@getpaseo/protocol/hosts";
import {
  WSTunnelHelloMessageSchema,
  type DaemonPermission,
  type HelloClientPlatform,
  type WSHelloMessage,
} from "@getpaseo/protocol/messages";
import type { HostPairings } from "../access/index.js";
import type { DaemonDatabase } from "../database/index.js";
import { webSocketProxyAgent } from "../network/index.js";
import { SavedHosts, type SavedHost } from "./saved-hosts.js";

function resolveNodeHostOs(platform: NodeJS.Platform): {
  platform: HelloClientPlatform;
  osName?: string;
} {
  if (platform === "darwin") return { platform: "macos", osName: "macOS" };
  if (platform === "linux") return { platform: "linux", osName: "Linux" };
  if (platform === "win32") return { platform: "windows", osName: "Windows" };
  return { platform: "unknown" };
}

export class HostError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly serverId?: string,
  ) {
    super(message);
  }
}
type Saved = SavedHost & HostSummary;
export interface HostActor {
  sourceId: string;
  manageSources: boolean;
}
interface Live {
  client: DaemonClient;
  accepted: boolean;
  version: string | null;
  permissions?: DaemonPermission[];
  connectedAt: string | null;
  stop(): void;
}
interface Route {
  registrationId: string;
  close(code?: string, message?: string): void;
}

/** Daemon-owned configuration, identity pinning, retry and routed session lifetime. */
export interface ConnectedHostsOptions {
  home: string;
  database: DaemonDatabase;
  /** The hosts this daemon signs in to with its key instead of a password. */
  pairings: Pick<HostPairings, "signingKey" | "byServerId">;
  self: HostDirectory["self"] & { version?: string };
  logger?: Logger;
}

export class ConnectedHosts {
  private readonly budget = new HostTransportBudget();
  private rows: Saved[] = [];
  private readonly live = new Map<string, Live>();
  private readonly routes = new Set<Route>();
  private readonly listeners = new Set<() => void>();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly ready: Promise<void>;
  private closed = false;
  private readonly saved: SavedHosts;
  private readonly pairings: ConnectedHostsOptions["pairings"];
  private readonly self: HostDirectory["self"] & { version?: string };
  private readonly logger?: Logger;
  constructor(options: ConnectedHostsOptions) {
    this.saved = new SavedHosts({ database: options.database, home: options.home });
    this.pairings = options.pairings;
    this.self = options.self;
    this.logger = options.logger;
    this.ready = this.load();
    void this.ready.catch(() => {});
  }
  private async load(): Promise<void> {
    this.rows = (await this.saved.load()).map((host) =>
      Object.assign(host, {
        status: host.enabled ? ("connecting" as const) : ("disabled" as const),
        nextRetryAt: null,
        error: null,
      }),
    );
    if (this.closed) return;
    for (const row of this.rows) this.start(row);
  }
  async list(): Promise<HostDirectory> {
    await this.ready;
    return {
      self: { serverId: this.self.serverId, label: this.self.label },
      hosts: this.rows.map((row) => this.summary(row)),
    };
  }
  observe(changed: () => void): () => void {
    this.listeners.add(changed);
    return () => this.listeners.delete(changed);
  }
  private changed(): void {
    for (const listener of this.listeners) listener();
  }
  private mutate<T>(run: () => Promise<T>): Promise<T> {
    const result = this.queue.then(async () => {
      await this.ready;
      if (this.closed) throw new HostError("host_offline", "Daemon is stopping");
      return run();
    });
    this.queue = result.catch(() => {});
    return result;
  }
  private summary(row: Saved): HostSummary {
    const { connection: _secret, ...summary } = row;
    const live = this.live.get(row.registrationId);
    const enriched =
      live?.accepted && row.status === "online"
        ? {
            ...summary,
            ...(live.version !== null ? { version: live.version } : {}),
            ...(live.permissions ? { permissions: [...live.permissions] } : {}),
            ...(live.connectedAt ? { connectedAt: live.connectedAt } : {}),
          }
        : summary;
    return structuredClone(enriched);
  }
  add(input: HostAdd, actor: HostActor): Promise<HostSummary> {
    return this.mutate(async () => {
      input = HostAddSchema.parse(input);
      const target = parseHostTarget(input.connection);
      const source = { id: actor.sourceId, key: input.sourceKey ?? randomUUID() };
      const existing = this.rows.find(
        (row) => row.source.id === source.id && row.source.key === source.key,
      );
      if (existing) {
        if (
          existing.connection === input.connection &&
          existing.label === (input.label ?? null) &&
          JSON.stringify(Object.entries(existing.metadata).sort()) ===
            JSON.stringify(Object.entries(input.metadata ?? {}).sort())
        )
          return this.summary(existing);
        throw new HostError(
          "source_conflict",
          "This source key already exists. Update its registration explicitly.",
        );
      }
      if (this.rows.length >= 128)
        throw new HostError("resource_limit", "Remove a host before adding another (limit 128)");
      const row: Saved = {
        registrationId: `hst_${randomUUID()}`,
        serverId: null,
        connection: input.connection,
        label: input.label ?? null,
        metadata: input.metadata ?? {},
        source,
        enabled: true,
        status: "connecting",
        targetDescription: target.description,
        lastOnlineAt: null,
        nextRetryAt: null,
        error: null,
      };
      this.saved.save(row);
      this.rows.push(row);
      this.start(row);
      this.changed();
      return this.summary(row);
    });
  }
  update(id: string, patch: HostUpdate, actor: HostActor): Promise<HostSummary> {
    return this.mutate(async () => {
      patch = HostUpdateSchema.parse(patch);
      const previous = this.require(id);
      if (
        (patch.connection !== undefined || patch.metadata !== undefined || patch.replaceIdentity) &&
        actor.sourceId !== previous.source.id &&
        !actor.manageSources
      )
        throw new HostError(
          "permission_denied",
          "Only the source or access manager can replace its connection and metadata",
        );
      if (patch.replaceIdentity && patch.connection === undefined)
        throw new HostError(
          "invalid_connection",
          "Identity replacement requires a replacement connection",
        );
      const row: Saved = {
        ...previous,
        ...(patch.label !== undefined ? { label: patch.label } : {}),
        ...(patch.metadata !== undefined ? { metadata: patch.metadata } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      };
      if (patch.connection !== undefined) {
        row.connection = patch.connection;
        row.targetDescription = parseHostTarget(patch.connection).description;
      }
      if (patch.replaceIdentity) row.serverId = null;
      const restart =
        patch.connection !== undefined || patch.enabled !== undefined || patch.replaceIdentity;
      if (restart) {
        row.status = row.enabled ? "connecting" : "disabled";
        row.error = null;
        row.nextRetryAt = null;
      }
      this.saved.save(row);
      if (restart) this.stop(id, row.enabled ? "host_offline" : "host_disabled");
      Object.assign(previous, row);
      if (restart) this.start(previous);
      this.changed();
      return this.summary(previous);
    });
  }
  remove(id: string, actor: HostActor): Promise<void> {
    return this.mutate(async () => {
      const row = this.require(id);
      if (actor.sourceId !== row.source.id && !actor.manageSources)
        throw new HostError(
          "permission_denied",
          "Only the source or access manager can remove this host. Disable it to stop access.",
        );
      this.saved.remove(id);
      this.stop(id, "host_unknown");
      this.rows = this.rows.filter((entry) => entry !== row);
      this.changed();
    });
  }
  private require(id: string): Saved {
    const row = this.rows.find((entry) => entry.registrationId === id);
    if (!row) throw new HostError("host_unknown", "Unknown host registration");
    return row;
  }
  private stop(id: string, code = "host_offline"): void {
    this.live.get(id)?.stop();
    this.live.delete(id);
    for (const route of this.routes)
      if (route.registrationId === id)
        route.close(code, "Host access was disabled, replaced or removed");
  }
  private start(
    row: Saved,
    resume?: { failures: number; transports: DaemonTransportFactory },
  ): void {
    if (!row.enabled || this.closed) return;
    const transports =
      resume?.transports ??
      createHostTransportFactory(row.connection, this.budget, {
        webSocketAgent: webSocketProxyAgent,
      });
    let stopped = false;
    let attempts = resume?.failures ?? 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const { platform: hostPlatform, osName: hostOsName } = resolveNodeHostOs(process.platform);
    const pairing = row.serverId === null ? null : this.pairings.byServerId(row.serverId);
    const client = createHostClient(row.connection, {
      clientId: `host-link-${this.self.serverId}-${row.registrationId}`,
      connectTimeoutMs: 10000,
      transportFactory: transports,
      ...(this.self.version ? { appVersion: this.self.version } : {}),
      clientInfo: {
        name: this.self.label,
        appKind: "daemon",
        platform: hostPlatform,
        ...(hostOsName ? { osName: hostOsName } : {}),
      },
      hostLink: true,
      // A link that signs in with a password depends on that password and never saves a device key.
      capabilities: { [CLIENT_CAPS.keepsHostPassword]: true },
      serverId: row.serverId ?? undefined,
      dialingHost: {
        signingKey: this.pairings.signingKey,
        serverId: this.self.serverId,
        label: this.self.label,
        pairedSigningKeyB64: pairing?.signingKeyB64,
      },
      onHostPaired: ({ listenerSigningKeyB64 }) => {
        void retirePairingToken(listenerSigningKeyB64);
      },
    });
    const live: Live = {
      client,
      accepted: false,
      version: null,
      connectedAt: null,
      stop: () => {
        stopped = true;
        clearTimeout(retry);
        void client.close();
      },
    };
    this.live.set(row.registrationId, live);
    // Under the same writer as management, so a link replaced meanwhile keeps its own token.
    const retirePairingToken = (listenerSigningKeyB64: string) =>
      this.mutate(async () => {
        if (stopped) return;
        const connection = pinPairedHostLink(row.connection, listenerSigningKeyB64);
        this.saved.save({ ...row, connection });
        row.connection = connection;
      }).catch((error: unknown) => {
        this.logger?.warn(
          { err: error, registrationId: row.registrationId },
          "Failed to save a paired host without its pairing token",
        );
      });
    // Under the same writer as management, so a host edited meanwhile is not marked as failed.
    const markTerminalFailure = (failure: HostFailure) => {
      client.setReconnectEnabled(false);
      return this.mutate(async () => {
        if (stopped) return;
        row.status = "error";
        row.error = failure;
        row.nextRetryAt = null;
        this.changed();
        await client.close();
      }).catch((error: unknown) => {
        if (this.closed) return;
        this.logger?.warn(
          { err: error, registrationId: row.registrationId },
          "Failed to stop a connected host",
        );
      });
    };
    const accept = async () => {
      try {
        const info = client.getLastServerInfoMessage();
        if (!info) throw new HostError("host_offline", "No daemon identity received");
        if (row.serverId && info.serverId !== row.serverId)
          throw new HostError("server_id_mismatch", IDENTITY_CHANGED_MESSAGE);
        if (!row.serverId)
          await this.mutate(async () => {
            if (stopped) return;
            this.saved.save({ ...row, serverId: info.serverId });
            row.serverId = info.serverId;
          });
        if (info.serverId === this.self.serverId)
          throw new HostError(
            "self_host",
            "This connection reaches this daemon. Remove it or replace the connection.",
          );
        if (this.rows.find((entry) => entry.serverId === info.serverId) !== row)
          throw new HostError(
            "duplicate_host",
            "Another registration already owns this daemon. Remove the duplicate registration.",
          );
        if (info.features?.connectedHosts !== true || info.features?.hostMultiplexing !== true)
          throw new HostError(
            "unsupported_capability",
            "Update the destination daemon to use connected hosts; retrying automatically.",
          );
        // Pin and persist under the same writer as management to prevent discovery races.
        await this.mutate(async () => {
          if (stopped) return;
          if (this.rows.find((entry) => entry.serverId === info.serverId) !== row)
            throw new HostError("duplicate_host", "Another registration already owns this daemon");
          const next = {
            ...row,
            serverId: info.serverId,
            status: "online" as const,
            lastOnlineAt: new Date().toISOString(),
            error: null,
            nextRetryAt: null,
          };
          if (client.getLastServerInfoMessage() !== info || !client.isConnected) return;
          this.saved.save(next);
          Object.assign(row, next);
          live.accepted = true;
          live.version = info.version ?? null;
          live.permissions = info.permissions ? [...info.permissions] : undefined;
          live.connectedAt = next.lastOnlineAt;
          attempts = 0;
          this.logger?.info({ registrationId: row.registrationId }, "Connected host is online");
          this.changed();
        });
      } catch (error) {
        if (stopped) return;
        const failure = acceptanceFailure(error, client.helloRejection);
        if (terminalFailures.has(failure.code)) {
          await markTerminalFailure(failure);
          return;
        }
        row.error = failure;
        stopped = true;
        retry = this.scheduleAcceptanceRetry(row, attempts, transports);
        this.changed();
        await client.close();
      }
    };
    client.subscribeConnectionStatus((state) => {
      if (stopped || row.status === "error") return;
      live.accepted = false;
      live.version = null;
      live.permissions = undefined;
      live.connectedAt = null;
      if (state.status === "connected") {
        void accept();
        return;
      }
      for (const route of this.routes)
        if (route.registrationId === row.registrationId) route.close();
      row.status = state.status === "connecting" ? "connecting" : "offline";
      row.nextRetryAt = state.status === "disconnected" ? (state.nextRetryAt ?? null) : null;
      if (state.status === "disconnected") {
        row.error = disconnectFailure(state, client.helloRejection);
        if (terminalFailures.has(row.error.code)) {
          void markTerminalFailure(row.error);
          return;
        }
        if (row.error.code === "ssh_authentication_failed") {
          this.logger?.warn(
            {
              registrationId: row.registrationId,
              code: row.error.code,
              nextRetryAt: row.nextRetryAt,
            },
            "Connected host SSH authentication failed; retrying",
          );
        }
      } else if (row.error?.code !== "unsupported_capability") row.error = null;
      this.changed();
    });
    void client.connect().catch(() => {});
  }
  private scheduleAcceptanceRetry(
    row: Saved,
    failures: number,
    transports: DaemonTransportFactory,
  ): ReturnType<typeof setTimeout> {
    const delay = acceptanceRetryDelayMs(failures);
    row.status = "offline";
    row.nextRetryAt = new Date(Date.now() + delay).toISOString();
    const retry = setTimeout(() => this.start(row, { failures: failures + 1, transports }), delay);
    retry.unref();
    return retry;
  }
  async openRoute(input: {
    serverId: string;
    scopeId: string;
    sourceId: string;
    originSessionId: string;
    permissions: readonly DaemonPermission[];
    signal: AbortSignal;
    frame(data: string | Uint8Array): void | Promise<void>;
    ended(code: string, message: string): void;
  }): Promise<{ send(data: string | Uint8Array): void; close(): void }> {
    await this.ready;
    const row = this.rows.find((entry) => entry.serverId === input.serverId);
    if (!row) throw new HostError("host_unknown", `Unknown host ${input.serverId}`, input.serverId);
    if (!row.enabled)
      throw new HostError(
        "host_disabled",
        `Enable host ${input.serverId} before using it`,
        input.serverId,
      );
    if (row.status !== "online")
      throw new HostError(
        row.error?.code ?? "host_offline",
        row.error?.message ?? `Host ${input.serverId} is offline`,
        input.serverId,
      );
    if (this.routes.size >= 128) throw new HostError("resource_limit", "Too many routed sessions");
    const live = this.live.get(row.registrationId);
    const client = live?.client;
    if (!live?.accepted || !client?.isConnected)
      throw new HostError("host_offline", "Host is offline", input.serverId);
    const transport = createHostChannelTransport(
      client,
      input.serverId,
      randomUUID(),
      null,
      true,
    )({ url: "ws://host-link/ws" });
    let closed = false;
    let verified = false;
    let helloSent = false;
    const timer = setTimeout(() => route.close("host_offline", "Host handshake timed out"), 15000);
    timer.unref();
    const route: Route = {
      registrationId: row.registrationId,
      close: (code = "host_offline", message = `Host ${input.serverId} disconnected`) => {
        if (closed) return;
        closed = true;
        input.signal.removeEventListener("abort", abort);
        clearTimeout(timer);
        this.routes.delete(route);
        try {
          transport.close();
        } finally {
          failed(new HostError(code, message, input.serverId));
          input.ended(code, message);
        }
      },
    };
    this.routes.add(route);
    const abort = () =>
      route.close("host_offline", "Origin session closed or its authority changed");
    input.signal.addEventListener("abort", abort, { once: true });
    let opened!: () => void;
    let failed!: (error: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => {
      opened = resolve;
      failed = reject;
    });
    if (input.signal.aborted) {
      route.close();
    }
    transport.onOpen(opened);
    transport.onError((error) => {
      const authenticationFailed =
        error instanceof Error && "code" in error && error.code === "authentication_failed";
      const code = authenticationFailed ? "authentication_failed" : "host_offline";
      const message = authenticationFailed
        ? "Host authentication failed. Check the SSH configuration and daemon credentials."
        : "Host transport failed";
      failed(new HostError(code, message, input.serverId));
      route.close(code, message);
    });
    transport.onClose(() => {
      failed(new HostError("host_offline", "Host transport closed"));
      route.close();
    });
    transport.onMessage((data, binary) => {
      if (closed) return;
      if (!verified) {
        if (binary) {
          route.close();
          return;
        }
        try {
          const envelope = JSON.parse(String(data));
          if (envelope.type === "hello.rejected") {
            route.close("authentication_failed", "Replace the host credentials");
            return;
          }
          const info =
            envelope.type === "session" && envelope.message.type === "status"
              ? envelope.message.payload
              : null;
          if (info?.status !== "server_info") return;
          if (info.serverId !== row.serverId) {
            route.close(
              "server_id_mismatch",
              "Host identity changed; explicit replacement required",
            );
            return;
          }
          if (info.features?.connectedHosts !== true) {
            route.close("unsupported_capability", "Update the destination daemon");
            return;
          }
          verified = true;
          clearTimeout(timer);
        } catch {
          route.close();
          return;
        }
      }
      return input.frame(binary ? (data as Uint8Array) : String(data));
    });
    await ready;
    if (closed) throw new HostError("host_offline", "Host closed during connection");
    return {
      close: () => route.close(),
      send: (data) => {
        const binary = typeof data !== "string";
        if (closed) throw new HostError("host_offline", "Host is offline");
        if (
          !helloSent &&
          !binary &&
          WSTunnelHelloMessageSchema.safeParse(JSON.parse(data)).success
        ) {
          // B redeems the ticket under this link's ceiling. A pinned B's identity when it
          // accepted the link, so the tunnel's frames pass through without a server_info.
          helloSent = true;
          verified = true;
          clearTimeout(timer);
        }
        if (!helloSent) {
          if (binary) throw new HostError("invalid_message", "Expected hello");
          const hello = JSON.parse(data as string) as WSHelloMessage;
          if (hello.type !== "hello") throw new HostError("invalid_message", "Expected hello");
          const clientId = `route-${createHash("sha256")
            .update(
              JSON.stringify([
                this.self.serverId,
                input.sourceId,
                input.originSessionId,
                input.scopeId,
              ]),
            )
            .digest("hex")}`;
          transport.send(
            JSON.stringify({
              ...hello,
              clientId,
              routed: true,
              producer: { serverId: this.self.serverId, sourceId: input.sourceId },
              sessionPermissions: input.permissions,
              auth: undefined,
            }),
          );
          helloSent = true;
          return;
        }
        if (!verified) throw new HostError("host_offline", "Host identity has not been verified");
        const rejectWrite = () =>
          route.close("resource_limit", "Host buffer limit reached or transport unavailable");
        try {
          const write = transport.send(data);
          if (write) void write.catch(rejectWrite);
        } catch {
          rejectWrite();
        }
      },
    };
  }
  async close(): Promise<void> {
    this.closed = true;
    await this.ready;
    await this.queue;
    for (const id of this.live.keys()) this.stop(id);
    for (const route of this.routes) route.close();
    this.listeners.clear();
  }
}

const ACCEPTANCE_RETRY_BASE_MS = 1500;
const ACCEPTANCE_RETRY_MAX_MS = 30_000;

function acceptanceRetryDelayMs(failures: number): number {
  return Math.min(ACCEPTANCE_RETRY_BASE_MS * 2 ** failures, ACCEPTANCE_RETRY_MAX_MS);
}

const terminalFailures = new Set([
  "server_id_mismatch",
  "self_host",
  "duplicate_host",
  "authentication_failed",
  "host_key_changed",
  "removed_by_peer",
]);

const IDENTITY_CHANGED_MESSAGE =
  "Daemon identity changed. Verify the destination and explicitly replace its identity.";

type HostFailure = NonNullable<HostSummary["error"]>;

/** Why a connected daemon was not taken on as this host. */
function acceptanceFailure(error: unknown, rejection: DaemonHelloRejection | null): HostFailure {
  if (error instanceof HostError) return { code: error.code, message: error.message };
  if (rejection) return refusal(rejection);
  return { code: "host_offline", message: "Host connection failed" };
}

function disconnectFailure(
  state: Extract<ConnectionState, { status: "disconnected" }>,
  rejection: DaemonHelloRejection | null,
): HostFailure {
  if (rejection) return refusal(rejection);
  switch (state.failureCode) {
    case "DAEMON_IDENTITY_MISMATCH":
      return { code: "server_id_mismatch", message: IDENTITY_CHANGED_MESSAGE };
    case "host_key_changed":
      return {
        code: state.failureCode,
        message: "The host's key changed. Verify the destination and pair the hosts again.",
      };
    case "host_auth_unsupported":
      return {
        code: state.failureCode,
        message: `${state.reason ?? "The host did not prove its identity."} Retrying automatically.`,
      };
    case "ssh_authentication_failed":
      return {
        code: state.failureCode,
        message: `${state.reason ?? "SSH authentication failed."} Retrying automatically.`,
      };
    default:
      return {
        code: "host_offline",
        message: "Cannot reach host. Check the connection; retrying automatically.",
      };
  }
}

function refusal(rejection: DaemonHelloRejection): HostFailure {
  // Only a key can be revoked, and a host link sends one only to a host it is paired with.
  if (rejection.reason === "credential_revoked") {
    return {
      code: "removed_by_peer",
      message: "The host removed this one. Pair the hosts again to reconnect.",
    };
  }
  return {
    code: "authentication_failed",
    message: "Host rejected the credentials. Replace the connection credentials.",
  };
}
