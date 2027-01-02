import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AppStateStatus } from "react-native";
import {
  bindHostRuntimeAppState,
  bindHostRuntimeNetworkRecovery,
  startHostRuntimeBootstrap,
} from "@/navigation/host-runtime-bootstrap";
import type {
  ConnectionState,
  DaemonTransport,
  FetchAgentsEntry,
  FetchAgentsOptions,
} from "@getpaseo/client/internal/daemon-client";
import {
  DaemonAuthenticationError,
  DaemonClient,
  DaemonConnectionError,
  DaemonHelloRejectedError,
  type DaemonHelloRejection,
} from "@getpaseo/client/internal/daemon-client";
import type { HostDirectory } from "@getpaseo/protocol/hosts";
import { encodeConnectionOffer, type ConnectionOffer } from "@getpaseo/protocol/connection-offer";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";
import {
  relayConnectionFromOffer,
  type HostConnection,
  type HostProfile,
} from "@/types/host-connection";
import { defaultHostAppearance } from "@/hosts/appearance";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import { queryClient } from "@/data/query-client";
import { checkoutStatusQueryKey } from "@/git/query-keys";
import { DaemonStartService, upsertDesktopDaemonConnection } from "./daemon-start-service";
import {
  buildRoutedProbeClientConfig,
  buildRuntimeClientConfig,
  HostRuntimeController,
  HostRuntimeStore,
  readInitialDaemonConnectionHint,
  type HostRuntimeControllerDeps,
  type HostRuntimeStorage,
} from "./host-runtime";
import type { DaemonProbeResult } from "@/utils/test-daemon-connection";
import { createAppDeviceKeyStore } from "@/devices/device-key-store";
import { inMemoryDeviceKeyStorage } from "@/test-utils/device-key-storage";
import { createManualAfterPaintScheduler } from "@/test/after-paint";
import { answerTimelineRead, createTestTimelineProjection } from "@/test/timeline-page";
import { planTimelineTailFetch } from "@/timeline/timeline-sync-plan";
import type { TimelineResponsePayload } from "@/timeline/viewed-timeline-sync";
import { replicaPayloadBytes } from "./replica-cache/payload-bytes";
import type { ReplicaRow, ReplicaRowSize, ReplicaRowStore } from "./replica-cache/row-store";

import { subscriptionFixture } from "./subscription-fixture";
import type { HostConfirmationRequest } from "./host-confirmation";

class FakeDaemonClient {
  signedInAnew = false;
  supportsBackgroundWorkspaces(): boolean {
    return false;
  }
  relaySecurityFloor: "legacy" | "protected" | undefined = undefined;
  private state: ConnectionState = { status: "idle" };
  private listeners = new Set<(status: ConnectionState) => void>();
  private error: string | null = null;
  helloRejection: DaemonHelloRejection | null = null;
  authFailureReason: "password_required" | "incorrect_password" | null = null;
  private heartbeatRttMs: number | null = null;
  private latencyMeasurementFailure: Error | null = null;
  private latencyMeasurementsRequested: Array<{ timeoutMs?: number }> = [];
  public connectCalls = 0;
  public ensureConnectedCalls = 0;
  public connectionVerifications = 0;
  public reconnectEnabledChanges: boolean[] = [];
  public passwordChanges: (string | undefined)[] = [];
  public fetchAgentsCalls: FetchAgentsOptions[] = [];
  public fetchAgentsResponses: Array<
    Awaited<ReturnType<DaemonClient["fetchAgents"]>> | ReturnType<DaemonClient["fetchAgents"]>
  > = [];
  public sentAgentMessages: Array<Parameters<DaemonClient["sendAgentMessage"]>> = [];
  public sendAgentMessageFailures: Error[] = [];
  public fetchAgentTimeline: DaemonClient["fetchAgentTimeline"] = () =>
    Promise.reject(new Error("No timeline was expected to be read"));
  private agentUpdateListeners = new Set<
    (message: Extract<SessionOutboundMessage, { type: "agent_update" }>) => void
  >();
  private fetchWaiters = new Set<() => void>();
  private agentListenerWaiters = new Set<() => void>();

  on(
    type: "agent_update",
    listener: (message: Extract<SessionOutboundMessage, { type: "agent_update" }>) => void,
  ): () => void {
    if (type === "agent_update") this.agentUpdateListeners.add(listener);
    for (const waiter of this.agentListenerWaiters) waiter();
    return () => this.agentUpdateListeners.delete(listener);
  }

  observeAgents(options: Parameters<DaemonClient["observeAgents"]>[0]) {
    return subscriptionFixture(this.fetchAgents({ ...options, subscribe: {} }), (receive) =>
      this.on("agent_update", receive),
    );
  }

  observeEvents() {
    return subscriptionFixture(Promise.resolve({}), () => () => {});
  }

  async waitForAgentUpdates(): Promise<void> {
    if (this.agentUpdateListeners.size > 0) return;
    await new Promise<void>((resolve) => {
      const waiter = () => {
        if (this.agentUpdateListeners.size === 0) return;
        this.agentListenerWaiters.delete(waiter);
        resolve();
      };
      this.agentListenerWaiters.add(waiter);
    });
  }

  agentUpdate(payload: Extract<SessionOutboundMessage, { type: "agent_update" }>["payload"]): void {
    for (const listener of this.agentUpdateListeners) {
      listener({ type: "agent_update", payload });
    }
  }

  async connect(): Promise<void> {
    this.connectCalls += 1;
    this.setConnectionState({ status: "connected" });
  }

  async close(): Promise<void> {
    this.setConnectionState({ status: "disconnected", reason: "client_closed" });
  }

  async sendAgentMessage(
    ...args: Parameters<DaemonClient["sendAgentMessage"]>
  ): ReturnType<DaemonClient["sendAgentMessage"]> {
    this.sentAgentMessages.push(args);
    const failure = this.sendAgentMessageFailures.shift();
    if (failure) throw failure;
    return {};
  }

  ensureConnected(options?: { verify?: boolean }): void {
    this.ensureConnectedCalls += 1;
    if (options?.verify) this.connectionVerifications += 1;
    if (this.state.status !== "connected") {
      this.setConnectionState({ status: "connected" });
    }
  }

  get isConnected(): boolean {
    return this.state.status === "connected";
  }

  getConnectionState(): ConnectionState {
    return this.state;
  }

  public connectedHosts = false;
  public hostDirectory: Promise<HostDirectory> = Promise.resolve({
    self: { serverId: "srv_test", label: "test" },
    hosts: [],
  });

  observeHosts() {
    return subscriptionFixture(this.hostDirectory, () => () => {});
  }

  public ownedSubscriptions = true;
  public currentCredentialId: string | undefined;
  public revokedCredentials: string[] = [];
  async revokeAccessCredential(credentialId: string): Promise<void> {
    this.revokedCredentials.push(credentialId);
  }
  private daemonVersion: string | null = "0.8.0";

  getLastServerInfoMessage(): ReturnType<DaemonClient["getLastServerInfoMessage"]> {
    // As the real client: none until the host has admitted it.
    if (this.daemonVersion === null || !this.isConnected) return null;
    return {
      status: "server_info",
      serverId: "srv_test",
      hostname: "test",
      version: this.daemonVersion,
      ...(this.currentCredentialId ? { currentCredentialId: this.currentCredentialId } : {}),
      features: {
        ownedSubscriptions: this.ownedSubscriptions,
        connectedHosts: this.connectedHosts,
      },
    };
  }

  // Like the real client, the server info is cleared while disconnected and replaced by the
  // restarted daemon's handshake before the client reports connected again.
  daemonRestartsAs(version: string): void {
    this.daemonVersion = null;
    this.setConnectionState({ status: "disconnected", reason: "Connection lost" });
    this.daemonVersion = version;
    this.setConnectionState({ status: "connected" });
  }

  subscribeRawMessages(_handler: (message: SessionOutboundMessage) => void): () => void {
    return () => {};
  }

  subscribeConnectionStatus(listener: (status: ConnectionState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get lastError(): string | null {
    return this.error;
  }

  async fetchAgents(
    options?: FetchAgentsOptions,
  ): Promise<Awaited<ReturnType<DaemonClient["fetchAgents"]>>> {
    this.fetchAgentsCalls.push(options ?? {});
    for (const waiter of this.fetchWaiters) waiter();
    const queued = this.fetchAgentsResponses.shift();
    if (queued) {
      return await queued;
    }
    return makeFetchAgentsPayload({
      entries: [],
      subscriptionId: options?.subscribe?.subscriptionId ?? undefined,
    });
  }

  async waitForFetches(count: number): Promise<void> {
    if (this.fetchAgentsCalls.length >= count) return;
    await new Promise<void>((resolve) => {
      const waiter = () => {
        if (this.fetchAgentsCalls.length < count) return;
        this.fetchWaiters.delete(waiter);
        resolve();
      };
      this.fetchWaiters.add(waiter);
    });
  }

  async ping(): Promise<{ rttMs: number }> {
    return { rttMs: 0 };
  }

  async measureLatency(params?: { timeoutMs?: number }): Promise<number> {
    this.latencyMeasurementsRequested.push(params ?? {});
    if (this.latencyMeasurementFailure) {
      throw this.latencyMeasurementFailure;
    }
    const result = await this.ping();
    return result.rttMs;
  }

  setPassword(password: string | undefined): void {
    this.passwordChanges.push(password);
  }

  setReconnectEnabled(enabled: boolean): void {
    this.reconnectEnabledChanges.push(enabled);
  }

  getLastLivenessRttMs(): number | null {
    return this.heartbeatRttMs;
  }

  heartbeatReportsRtt(rttMs: number | null): void {
    this.heartbeatRttMs = rttMs;
  }

  latencyMeasurementsFailWith(message: string): void {
    this.latencyMeasurementFailure = new Error(message);
  }

  latencyMeasurements(): Array<{ timeoutMs?: number }> {
    return this.latencyMeasurementsRequested;
  }

  clearLatencyMeasurements(): void {
    this.latencyMeasurementsRequested = [];
  }

  isDisposed(): boolean {
    return this.state.status === "disconnected" && this.state.reason === "client_closed";
  }

  setConnectionState(next: ConnectionState): void {
    this.state = next;
    if (next.status === "disconnected") {
      this.error = next.reason ?? this.error;
    }
    for (const listener of this.listeners) {
      listener(next);
    }
  }
}

afterEach(() => {
  vi.useRealTimers();
  delete (globalThis as Record<string, unknown>).__PASEO_INITIAL_DAEMON_CONNECTION__;
  delete (globalThis as { window?: unknown }).window;
});

function useHostRuntimeClock(): void {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"],
  });
}

function makeFetchAgentsPayload(input: {
  entries: FetchAgentsEntry[];
  hasMore?: boolean;
  nextCursor?: string | null;
  subscriptionId?: string;
}): Awaited<ReturnType<DaemonClient["fetchAgents"]>> {
  return {
    entries: input.entries,
    pageInfo: {
      nextCursor: input.nextCursor ?? null,
      prevCursor: null,
      hasMore: input.hasMore ?? false,
    } as Awaited<ReturnType<DaemonClient["fetchAgents"]>>["pageInfo"],
    ...(input.subscriptionId ? { subscriptionId: input.subscriptionId } : {}),
    requestId: "req_test",
  };
}

class Deferred<T> {
  readonly promise: Promise<T>;
  private resolvePromise!: (value: T) => void;
  private rejectPromise!: (error: Error) => void;

  constructor() {
    this.promise = new Promise((resolve, reject) => {
      this.resolvePromise = resolve;
      this.rejectPromise = reject;
    });
  }

  resolve(value: T): void {
    this.resolvePromise(value);
  }

  reject(error: Error): void {
    this.rejectPromise(error);
  }
}

function relayPinOf(host: HostProfile | undefined): "protected" | undefined {
  const connection = host?.connections[0];
  return connection?.type === "relay" ? connection.minimumSecurityMode : undefined;
}

async function waitForHostOnline(store: HostRuntimeStore, serverId: string): Promise<void> {
  if (store.getSnapshot(serverId)?.connectionStatus === "online") return;
  await new Promise<void>((resolve) => {
    const unsubscribe = store.subscribe(serverId, () => {
      if (store.getSnapshot(serverId)?.connectionStatus !== "online") return;
      unsubscribe();
      resolve();
    });
  });
}

function makeFetchAgentsEntry(input: {
  id: string;
  cwd: string;
  updatedAt: string;
  title?: string | null;
  requiresAttention?: boolean;
  attentionReason?: "permission" | "error" | null;
  archivedAt?: string | null;
}): FetchAgentsEntry {
  return {
    agent: {
      id: input.id,
      provider: "codex",
      status: "idle",
      createdAt: input.updatedAt,
      updatedAt: input.updatedAt,
      lastUserMessageAt: null,
      lastError: undefined,
      runtimeInfo: {
        provider: "codex",
        sessionId: null,
      },
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: true,
        supportsMcpServers: true,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
      },
      currentModeId: null,
      availableModes: [],
      pendingPermissions: [],
      persistence: null,
      title: input.title ?? null,
      cwd: input.cwd,
      model: null,
      thinkingOptionId: null,
      requiresAttention: input.requiresAttention ?? false,
      attentionReason: input.attentionReason ?? null,
      attentionTimestamp: input.requiresAttention && input.attentionReason ? input.updatedAt : null,
      archivedAt: input.archivedAt ?? null,
      labels: {},
    },
    project: {
      projectKey: input.cwd,
      projectName: "workspace",
      checkout: {
        cwd: input.cwd,
        isGit: false,
        currentBranch: null,
        remoteUrl: null,
        worktreeRoot: null,
        isPaseoOwnedWorktree: false,
        mainRepoRoot: null,
      },
    },
  };
}

function replicaAgent(snapshot: FetchAgentsEntry["agent"], serverId: string): Agent {
  return { ...normalizeAgentSnapshot(snapshot, serverId), projectPlacement: null };
}

function agentPermission(id: string): AgentPermissionRequest {
  return { id, provider: "codex", name: id, kind: "tool", title: id };
}

const relayPrimary: HostConnection = {
  id: "relay:relay.paseo.sh:443",
  type: "relay",
  relayEndpoint: "relay.paseo.sh:443",
  daemonPublicKeyB64: "pk_test",
};

const relayAlternate: HostConnection = {
  id: "relay:relay-next.paseo.sh:443",
  type: "relay",
  relayEndpoint: "relay-next.paseo.sh:443",
  daemonPublicKeyB64: "pk_test",
};

function makeHost(input?: Partial<HostProfile>): HostProfile {
  const direct: HostConnection = {
    id: "direct:lan:6767",
    type: "directTcp",
    endpoint: "lan:6767",
  };
  const relay: HostConnection = {
    id: "relay:relay.paseo.sh:443",
    type: "relay",
    relayEndpoint: "relay.paseo.sh:443",
    daemonPublicKeyB64: "pk_test",
  };

  return {
    serverId: input?.serverId ?? "srv_test",
    ...(input?.password ? { password: input.password } : {}),
    label: input?.label ?? "test host",
    appearance: input?.appearance ?? defaultHostAppearance(),
    lifecycle: input?.lifecycle ?? {},
    connections: input?.connections ?? [direct, relay],
    preferredConnectionId: input?.preferredConnectionId ?? direct.id,
    createdAt: input?.createdAt ?? new Date(0).toISOString(),
    updatedAt: input?.updatedAt ?? new Date(0).toISOString(),
  };
}

function makeOffer(input?: Partial<ConnectionOffer>): ConnectionOffer {
  return {
    v: 2,
    serverId: input?.serverId ?? "srv_offer",
    daemonPublicKeyB64: input?.daemonPublicKeyB64 ?? "pk_test_offer",
    relay: {
      endpoint: input?.relay?.endpoint ?? "relay.paseo.sh:443",
      useTls: input?.relay?.useTls ?? false,
    },
  };
}

function encodeOfferUrl(payload: unknown): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
  return `https://app.paseo.sh/#offer=${encoded}`;
}

/**
 * A device key store of the test's own, and a daemon that redeems invitations into it, so no key a
 * test enrolls is seen by another test.
 */
function enrollmentFixture() {
  const deviceKeys = createAppDeviceKeyStore({ storage: inMemoryDeviceKeyStorage().storage });
  return {
    deviceKeys,
    /** How a current daemon answers a probe: one that carries an invitation redeems it. */
    async answerProbe(
      probe: Parameters<HostRuntimeControllerDeps["connectToDaemon"]>[0],
      found: { client: FakeDaemonClient; serverId: string; hostname: string | null },
    ): Promise<DaemonProbeResult<DaemonClient>> {
      if (probe.invite) {
        const keys = probe.deviceKeys?.perDaemon;
        if (!keys) throw new Error("The app keeps a key for each daemon");
        await keys.saveKeypair(found.serverId, keys.createKeypair());
        found.client.signedInAnew = true;
      }
      return { ...found, client: found.client as unknown as DaemonClient };
    },
  };
}

function makeDeps(
  latencyByConnectionId: Record<string, number | Error>,
  createdClients: FakeDaemonClient[],
): HostRuntimeControllerDeps {
  return {
    createClient: () => {
      const client = new FakeDaemonClient();
      createdClients.push(client);
      return client as unknown as DaemonClient;
    },
    connectToDaemon: async ({ host, connection }) => {
      const readLatency = (): number => {
        const value = latencyByConnectionId[connection.id];
        if (value instanceof Error) {
          throw value;
        }
        if (typeof value !== "number") {
          throw new Error(`missing latency for ${connection.id}`);
        }
        return value;
      };
      readLatency();
      const client = new FakeDaemonClient();
      client.connectCalls = 1;
      client.setConnectionState({ status: "connected" });
      client.ping = async () => ({ rttMs: readLatency() });
      createdClients.push(client);
      return {
        client: client as unknown as DaemonClient,
        serverId: host.serverId,
        hostname: host.label ?? null,
      };
    },
    getClientId: async () => "cid_test_runtime",
  };
}

function createDeferred<T>() {
  let resolve: ((value: T | PromiseLike<T>) => void) | null = null;
  let reject: ((reason?: unknown) => void) | null = null;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {
    promise,
    resolve: (value: T | PromiseLike<T>) => resolve?.(value),
    reject: (reason?: unknown) => reject?.(reason),
  };
}

function makeConnectedProbeClient(latencyMs: number): FakeDaemonClient {
  const client = new FakeDaemonClient();
  client.connectCalls = 1;
  client.setConnectionState({ status: "connected" });
  client.ping = async () => ({ rttMs: latencyMs });
  return client;
}

/**
 * Answers every host confirmation the store asks, the way the sheet does, and
 * records each request.
 */
function answerHostConfirmations(
  store: HostRuntimeStore,
  answer: boolean | ((request: HostConfirmationRequest, index: number) => boolean),
): HostConfirmationRequest[] {
  const requests: HostConfirmationRequest[] = [];
  store.subscribeHostConfirmation(() => {
    const pending = store.getPendingHostConfirmation();
    if (!pending) return;
    requests.push(pending);
    store.answerHostConfirmation(
      pending.id,
      typeof answer === "function" ? answer(pending, requests.length - 1) : answer,
    );
  });
  return requests;
}

/** Resolves when the store next asks, or withdraws, a host confirmation. */
function nextHostConfirmationChange(store: HostRuntimeStore): Promise<void> {
  return new Promise((resolve) => {
    const unsubscribe = store.subscribeHostConfirmation(() => {
      unsubscribe();
      resolve();
    });
  });
}

/** Relay dials that never settle, as while the daemon behind the relay is down. */
function withUnansweredRelay(onDial: () => void) {
  return (base: HostRuntimeControllerDeps): HostRuntimeControllerDeps => ({
    ...base,
    connectToDaemon: (input) => {
      if (input.connection.type !== "relay") return base.connectToDaemon(input);
      onDial();
      return new Promise(() => {});
    },
  });
}

/** What the desktop start command returns for a managed daemon that is up. */
function runningDaemonStatus(input: { serverId: string; ownerEndpoint: string }) {
  return {
    status: "running" as const,
    home: "/home",
    desktopManaged: true,
    ownedByDesktop: true,
    startedAt: "2026-01-01T00:00:00.000Z",
    pid: 1234,
    listen: "127.0.0.1:6767",
    ownerEndpoint: input.ownerEndpoint,
    serverId: input.serverId,
    hostname: "desktop",
    version: "1.0.0",
    error: null,
  };
}

/** A dial that hangs until its attempt aborts, as a host that never answers does. */
function dialUntilAborted(signal: AbortSignal | undefined, onDialing: () => void): Promise<void> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(new Error("Connection attempt ended")));
    onDialing();
  });
}

function requirePendingConfirmation(store: HostRuntimeStore): HostConfirmationRequest {
  const pending = store.getPendingHostConfirmation();
  if (!pending) throw new Error("Expected a pending host confirmation");
  return pending;
}

interface RelayDial {
  daemonPublicKeyB64: string;
  password: string | undefined;
  invite?: string;
}

/** A host saved with a password, reached through one relay route. */
function savedRelayHost(daemonPublicKeyB64: string) {
  const relay: HostConnection = {
    id: "relay:relay.paseo.sh:443",
    type: "relay",
    relayEndpoint: "relay.paseo.sh:443",
    useTls: false,
    daemonPublicKeyB64,
  };
  const storage = () =>
    createMemoryHostRuntimeStorage({
      "@paseo:daemon-registry": JSON.stringify([
        makeHost({
          serverId: "srv_offer",
          label: "MacBook Pro",
          password: "saved-secret",
          connections: [relay],
          preferredConnectionId: relay.id,
        }),
      ]),
      "@paseo:e2e": "1",
    });
  return { relay, storage };
}

function createPairingStore(
  input: {
    hostname?: string;
    password?: string;
    connectAttempts?: string[];
    /** Every relay key the store dialed, with the password and invite it sent. */
    relayDials?: RelayDial[];
    serverIdForHost?: (host: HostProfile) => string;
    storage?: HostRuntimeStorage;
    probeSecurityFloor?: "legacy" | "protected";
  } = {},
): HostRuntimeStore {
  const recordRelayDial = (host: HostProfile, connection: HostConnection, invite?: string) => {
    if (connection.type !== "relay") return;
    input.relayDials?.push({
      daemonPublicKeyB64: connection.daemonPublicKeyB64,
      password: host.password,
      invite,
    });
  };
  return new HostRuntimeStore({
    storage: input.storage ?? createMemoryHostRuntimeStorage(),
    deps: {
      createClient: ({ host, connection }) => {
        recordRelayDial(host, connection);
        return new FakeDaemonClient() as unknown as DaemonClient;
      },
      connectToDaemon: async ({ host, connection, invite }) => {
        input.connectAttempts?.push(connection.id);
        recordRelayDial(host, connection, invite);
        if (input.password && host.password !== input.password) {
          throw new DaemonAuthenticationError("password_required");
        }
        const client = makeConnectedProbeClient(5);
        client.relaySecurityFloor = input.probeSecurityFloor;
        return {
          client: client as unknown as DaemonClient,
          serverId: input.serverIdForHost?.(host) ?? host.serverId,
          hostname: input.hostname ?? "paired",
        };
      },
      getClientId: async () => "cid_pairing",
      readInitialConnectionHint: () => null,
    },
  });
}

function createMemoryHostRuntimeStorage(entries: Record<string, string> = {}): HostRuntimeStorage {
  const values = new Map(Object.entries(entries));
  return {
    getItem: async (key) => values.get(key) ?? null,
    setItem: async (key, value) => {
      values.set(key, value);
    },
    removeItem: async (key) => {
      values.delete(key);
    },
  };
}

function createMemoryReplicaRowStore(): ReplicaRowStore {
  const rows = new Map<string, ReplicaRow>();
  const keyOf = (row: Pick<ReplicaRow, "serverId" | "kind" | "id">) =>
    `${row.serverId}:${row.kind}:${row.id}`;
  return {
    open: async () => undefined,
    read: async (serverId, kinds, ids) => {
      const acceptedKinds = new Set(kinds);
      const acceptedIds = ids ? new Set(ids) : null;
      return [...rows.values()].filter(
        (row) =>
          row.serverId === serverId &&
          acceptedKinds.has(row.kind) &&
          (!acceptedIds || acceptedIds.has(row.id)),
      );
    },
    readIndex: async () => {
      const hosts = new Map<string, ReplicaRowSize[]>();
      for (const { serverId, kind, id, payload } of rows.values()) {
        const hostRows = hosts.get(serverId) ?? [];
        hostRows.push({ serverId, kind, id, bytes: replicaPayloadBytes(payload) });
        hosts.set(serverId, hostRows);
      }
      return [...hosts].map(([serverId, hostRows]) => ({ serverId, rows: hostRows }));
    },
    apply: async (changes) => {
      for (const key of changes.deletes) rows.delete(keyOf(key));
      for (const row of changes.upserts) rows.set(keyOf(row), row);
    },
    deleteHost: async (serverId) => {
      for (const [key, row] of rows) if (row.serverId === serverId) rows.delete(key);
    },
    renameHost: async (oldServerId, newServerId) => {
      for (const [key, row] of rows) {
        if (row.serverId !== oldServerId) continue;
        rows.delete(key);
        const renamed = { ...row, serverId: newServerId };
        rows.set(keyOf(renamed), renamed);
      }
    },
    clear: async () => rows.clear(),
  };
}

function createAppearanceStore(storage: HostRuntimeStorage): HostRuntimeStore {
  return new HostRuntimeStore({
    storage,
    deps: {
      createClient: () => {
        throw new Error("createClient should not be called");
      },
      connectToDaemon: async () => {
        throw new Error("connectToDaemon should not be called");
      },
      getClientId: async () => "cid_test_appearance",
    },
  });
}

function onceHostListMatches(store: HostRuntimeStore, predicate: () => boolean): Promise<void> {
  if (predicate()) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let unsubscribe = (): void => {};
    unsubscribe = store.subscribeHostList(() => {
      if (!predicate()) {
        return;
      }
      unsubscribe();
      resolve();
    });
  });
}

function onceHostSnapshotMatches(
  store: HostRuntimeStore,
  serverId: string,
  predicate: (snapshot: ReturnType<HostRuntimeStore["getSnapshot"]>) => boolean,
): Promise<void> {
  if (predicate(store.getSnapshot(serverId))) return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = store.subscribe(serverId, () => {
      if (!predicate(store.getSnapshot(serverId))) return;
      unsubscribe();
      resolve();
    });
  });
}

class BrowserClientLifecycle {
  public active: Array<{ serverId: string; connectionId: string }> = [];

  mount(input: { host: HostProfile; connection: HostConnection }): () => void {
    const entry = { serverId: input.host.serverId, connectionId: input.connection.id };
    this.active.push(entry);
    return () => {
      this.active = this.active.filter((current) => current !== entry);
    };
  }
}

describe("HostRuntimeController", () => {
  it("publishes an old host and mounts observations through the client interface", async () => {
    const host = makeHost();
    const client = new FakeDaemonClient();
    client.ownedSubscriptions = false;
    let mounts = 0;
    const controller = new HostRuntimeController({
      host,
      deps: {
        createClient: () => client as unknown as DaemonClient,
        connectToDaemon: async () => ({
          client: client as unknown as DaemonClient,
          serverId: host.serverId,
          hostname: null,
        }),
        getClientId: async () => "app-version-gate",
        mountClientHandlers: () => {
          mounts++;
          return () => {};
        },
      },
    });
    const publishedClients: Array<DaemonClient | null> = [];
    const stop = controller.subscribe(() => publishedClients.push(controller.getSnapshot().client));
    await controller.activateConnection({ connectionId: host.connections[0]!.id });
    expect(controller.getSnapshot()).toMatchObject({
      connectionStatus: "online",
      client,
      lastError: null,
    });
    expect(mounts).toBe(1);
    expect(publishedClients).toContain(client);
    expect(client.fetchAgentsCalls).toEqual([]);
    stop();
    await controller.stop();
  });

  it("replaces the active relay client when re-pairing changes the daemon public key", async () => {
    const oldRelay: HostConnection = {
      id: "relay:wss:relay.paseo.sh:443",
      type: "relay",
      relayEndpoint: "relay.paseo.sh:443",
      useTls: true,
      daemonPublicKeyB64: "pk_old",
    };
    const newRelay: HostConnection = {
      ...oldRelay,
      daemonPublicKeyB64: "pk_new",
    };
    const createdClients: Array<{ client: FakeDaemonClient; connection: HostConnection }> = [];
    const controller = new HostRuntimeController({
      host: makeHost({
        connections: [oldRelay],
        preferredConnectionId: oldRelay.id,
      }),
      deps: {
        createClient: ({ connection }) => {
          const client = new FakeDaemonClient();
          createdClients.push({ client, connection });
          return client as unknown as DaemonClient;
        },
        connectToDaemon: async ({ host, connection }) => ({
          client: makeConnectedProbeClient(5) as unknown as DaemonClient,
          serverId: host.serverId,
          hostname: connection.id,
        }),
        getClientId: async () => "cid_test_runtime",
      },
    });

    await controller.activateConnection({ connectionId: oldRelay.id });
    expect(controller.getSnapshot().client).toBe(createdClients[0]?.client);

    await controller.updateHost(
      makeHost({
        connections: [newRelay],
        preferredConnectionId: newRelay.id,
      }),
    );

    expect(createdClients.map((entry) => entry.connection)).toEqual([oldRelay, newRelay]);
    expect(createdClients[0]?.client.isDisposed()).toBe(true);
    expect(controller.getSnapshot().client).toBe(createdClients[1]?.client);
  });

  it("keeps the active relay client when its security pin is learned", async () => {
    const relay: HostConnection = {
      id: "relay:wss:relay.paseo.sh:443",
      type: "relay",
      relayEndpoint: "relay.paseo.sh:443",
      useTls: true,
      daemonPublicKeyB64: "pk_a",
    };
    const createdClients: FakeDaemonClient[] = [];
    const controller = new HostRuntimeController({
      host: makeHost({ connections: [relay], preferredConnectionId: relay.id }),
      deps: {
        createClient: () => {
          const client = new FakeDaemonClient();
          createdClients.push(client);
          return client as unknown as DaemonClient;
        },
        connectToDaemon: async ({ host, connection }) => ({
          client: makeConnectedProbeClient(5) as unknown as DaemonClient,
          serverId: host.serverId,
          hostname: connection.id,
        }),
        getClientId: async () => "cid_test_runtime",
      },
    });

    await controller.activateConnection({ connectionId: relay.id });
    // The client negotiated protected itself; the pin it reported is already enforced.
    createdClients[0]!.relaySecurityFloor = "protected";
    await controller.updateHost(
      makeHost({
        connections: [{ ...relay, minimumSecurityMode: "protected" }],
        preferredConnectionId: relay.id,
      }),
    );

    expect(createdClients).toHaveLength(1);
    expect(createdClients[0]?.isDisposed()).toBe(false);
    expect(controller.getSnapshot().client).toBe(createdClients[0]);
  });

  it("replaces the active legacy relay client when a strict offer pins its connection", async () => {
    const relay: HostConnection = {
      id: "relay:wss:relay.paseo.sh:443",
      type: "relay",
      relayEndpoint: "relay.paseo.sh:443",
      useTls: true,
      daemonPublicKeyB64: "pk_a",
    };
    const createdClients: Array<{ client: FakeDaemonClient; connection: HostConnection }> = [];
    const controller = new HostRuntimeController({
      host: makeHost({ connections: [relay], preferredConnectionId: relay.id }),
      deps: {
        createClient: ({ connection }) => {
          const client = new FakeDaemonClient();
          createdClients.push({ client, connection });
          return client as unknown as DaemonClient;
        },
        connectToDaemon: async ({ host, connection }) => ({
          client: makeConnectedProbeClient(5) as unknown as DaemonClient,
          serverId: host.serverId,
          hostname: connection.id,
        }),
        getClientId: async () => "cid_test_runtime",
      },
    });

    await controller.activateConnection({ connectionId: relay.id });
    expect(createdClients[0]?.client.relaySecurityFloor).toBeUndefined();
    const pinned: HostConnection = { ...relay, minimumSecurityMode: "protected" };
    await controller.updateHost(
      makeHost({ connections: [pinned], preferredConnectionId: relay.id }),
    );

    expect(createdClients.map((entry) => entry.connection)).toEqual([relay, pinned]);
    expect(createdClients[0]?.client.isDisposed()).toBe(true);
    expect(controller.getSnapshot().client).toBe(createdClients[1]?.client);
  });

  it("keeps known hosts in connecting when a created client reports idle during connect", async () => {
    const host = makeHost({
      connections: [
        {
          id: "direct:lan:6767",
          type: "directTcp",
          endpoint: "lan:6767",
        },
      ],
    });
    const idleClient = new FakeDaemonClient();
    const deps: HostRuntimeControllerDeps = {
      createClient: () => idleClient as unknown as DaemonClient,
      connectToDaemon: async () => {
        throw new Error("probe unavailable");
      },
      getClientId: async () => "cid_test_runtime",
    };
    const controller = new HostRuntimeController({
      host,
      deps,
    });

    idleClient.connect = async () => {
      idleClient.connectCalls += 1;
      // Intentionally do not emit a connected state; stay in idle.
    };

    await controller.activateConnection({ connectionId: "direct:lan:6767" });

    expect(controller.getSnapshot().activeConnectionId).toBe("direct:lan:6767");
    expect(controller.getSnapshot().connectionStatus).toBe("connecting");
    expect(controller.getSnapshot().agentDirectoryStatus).toBe("initial_loading");
  });

  it("passes resolved client id into created active clients", async () => {
    const host = makeHost({
      connections: [
        {
          id: "direct:lan:6767",
          type: "directTcp",
          endpoint: "lan:6767",
        },
      ],
    });
    const seenClientIds: string[] = [];
    const fakeClient = new FakeDaemonClient();
    const controller = new HostRuntimeController({
      host,
      deps: {
        createClient: ({ clientId }) => {
          seenClientIds.push(clientId);
          return fakeClient as unknown as DaemonClient;
        },
        connectToDaemon: async () => {
          throw new Error("probe unavailable");
        },
        getClientId: async () => "cid_runtime_stable",
      },
    });

    await controller.activateConnection({ connectionId: "direct:lan:6767" });

    expect(seenClientIds).toEqual(["cid_runtime_stable"]);
    expect(controller.getSnapshot().connectionStatus).toBe("online");
  });

  it("keeps browser client lifecycle tied to the active host runtime client", async () => {
    const host = makeHost({ preferredConnectionId: "direct:lan:6767" });
    const fakeClient = makeConnectedProbeClient(12);
    const lifecycle = new BrowserClientLifecycle();
    const controller = new HostRuntimeController({
      host,
      deps: {
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async ({ host: hostProfile, connection }) => ({
          client: makeConnectedProbeClient(10) as unknown as DaemonClient,
          serverId: hostProfile.serverId,
          hostname: connection.id,
        }),
        getClientId: async () => "cid_runtime_stable",
        mountClientHandlers: (input) => lifecycle.mount(input),
      },
    });

    await controller.start({
      autoProbe: false,
      initialConnection: {
        connectionId: "direct:lan:6767",
        existingClient: fakeClient as unknown as DaemonClient,
      },
    });

    expect(lifecycle.active).toEqual([{ serverId: "srv_test", connectionId: "direct:lan:6767" }]);

    await controller.stop();

    expect(lifecycle.active).toEqual([]);
  });

  it("adopts the first successful probe on startup", async () => {
    const host = makeHost({ preferredConnectionId: "direct:lan:6767" });
    const clients: FakeDaemonClient[] = [];
    const latencies: Record<string, number | Error> = {
      "direct:lan:6767": 82,
      "relay:relay.paseo.sh:443": 18,
    };
    const controller = new HostRuntimeController({
      host,
      deps: makeDeps(latencies, clients),
    });

    await controller.start({ autoProbe: false });
    const snapshot = controller.getSnapshot();
    expect(snapshot.activeConnectionId).toBe("direct:lan:6767");
    expect(snapshot.connectionStatus).toBe("online");
    expect(clients).toHaveLength(2);
    expect(snapshot.client).toBe(clients[0] as unknown as DaemonClient);
    expect(clients[0]?.connectCalls).toBe(1);
    expect(clients[1]?.isDisposed()).toBe(true);
  });

  it("activates the first successful probe without waiting for slower probes", async () => {
    const host = makeHost({ preferredConnectionId: "direct:lan:6767" });
    const slowPing = createDeferred<number>();
    const clients: FakeDaemonClient[] = [];

    const controller = new HostRuntimeController({
      host,
      deps: {
        createClient: () => {
          throw new Error("should adopt the probe client");
        },
        connectToDaemon: async ({ host: hostProfile, connection }) => {
          const client = makeConnectedProbeClient(connection.id === "direct:lan:6767" ? 12 : 30);
          if (connection.id === "relay:relay.paseo.sh:443") {
            client.ping = async () => ({ rttMs: await slowPing.promise });
          }
          clients.push(client);
          return {
            client: client as unknown as DaemonClient,
            serverId: hostProfile.serverId,
            hostname: hostProfile.label ?? null,
          };
        },
        getClientId: async () => "cid_test_runtime",
      },
    });

    const probeCycle = controller.runProbeCycleNow();

    const timeoutAt = Date.now() + 200;
    while (Date.now() < timeoutAt) {
      const snapshot = controller.getSnapshot();
      if (
        snapshot.activeConnectionId === "direct:lan:6767" &&
        snapshot.connectionStatus === "online"
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    expect(controller.getSnapshot().activeConnectionId).toBe("direct:lan:6767");
    expect(controller.getSnapshot().connectionStatus).toBe("online");

    slowPing.resolve(30);
    await probeCycle;
  });

  it("ranks the live connection by its heartbeat RTT without pinging it again", async () => {
    useHostRuntimeClock();
    const host = makeHost({ preferredConnectionId: "direct:lan:6767" });
    const probeAttempts: string[] = [];
    const latencies: Record<string, number | Error> = {
      "direct:lan:6767": 12,
      "relay:relay.paseo.sh:443": 65,
    };
    const controller = new HostRuntimeController({
      host,
      deps: {
        createClient: () => {
          throw new Error("should adopt probe clients");
        },
        connectToDaemon: async ({ host: hostProfile, connection }) => {
          probeAttempts.push(connection.id);
          const value = latencies[connection.id];
          if (value instanceof Error) {
            throw value;
          }
          if (typeof value !== "number") {
            throw new Error(`missing latency for ${connection.id}`);
          }
          return {
            client: makeConnectedProbeClient(value) as unknown as DaemonClient,
            serverId: hostProfile.serverId,
            hostname: hostProfile.label ?? null,
          };
        },
        getClientId: async () => "cid_test_runtime",
      },
    });

    await controller.start({ autoProbe: false });
    expect(controller.getSnapshot().activeConnectionId).toBe("direct:lan:6767");

    probeAttempts.length = 0;
    const activeClient = controller.getSnapshot().client as unknown as FakeDaemonClient;
    activeClient.heartbeatReportsRtt(42);
    activeClient.clearLatencyMeasurements();
    activeClient.ping = async () => ({ rttMs: 9 });
    await vi.advanceTimersByTimeAsync(10_000);
    await controller.runProbeCycleNow();

    expect(probeAttempts).toEqual([]);
    expect(controller.getSnapshot().activeConnectionId).toBe("direct:lan:6767");
    expect(controller.getSnapshot().connectionStatus).toBe("online");
    expect(controller.getSnapshot().probeByConnectionId.get("direct:lan:6767")).toEqual({
      status: "available",
      latencyMs: 42,
    });
    expect(activeClient.latencyMeasurements()).toEqual([]);
  });

  it("measures active latency on demand when an online host has no sample yet", async () => {
    useHostRuntimeClock();
    const initialClient = new FakeDaemonClient();
    initialClient.setConnectionState({ status: "connected" });
    initialClient.ping = async () => ({ rttMs: 14 });
    const controller = new HostRuntimeController({
      host: makeHost({
        connections: [{ id: "direct:lan:6767", type: "directTcp", endpoint: "lan:6767" }],
        preferredConnectionId: "direct:lan:6767",
      }),
      deps: makeDeps({ "direct:lan:6767": 14 }, []),
    });

    await controller.start({
      autoProbe: false,
      initialConnection: {
        connectionId: "direct:lan:6767",
        existingClient: initialClient as unknown as DaemonClient,
      },
    });
    expect(controller.getSnapshot().probeByConnectionId.get("direct:lan:6767")).toEqual({
      status: "pending",
      latencyMs: null,
    });

    await controller.refreshActiveLatency();

    expect(controller.getSnapshot().probeByConnectionId.get("direct:lan:6767")).toEqual({
      status: "available",
      latencyMs: 14,
    });
  });

  it("keeps an on-demand active latency sample when a slower probe on another connection finishes", async () => {
    useHostRuntimeClock();
    const initialClient = new FakeDaemonClient();
    initialClient.setConnectionState({ status: "connected" });
    initialClient.ping = async () => ({ rttMs: 14 });
    const relayProbeStarted = createDeferred<void>();
    const slowRelayProbe =
      createDeferred<Awaited<ReturnType<HostRuntimeControllerDeps["connectToDaemon"]>>>();
    const relayClient = new FakeDaemonClient();
    relayClient.setConnectionState({ status: "connected" });
    relayClient.ping = async () => ({ rttMs: 90 });

    const controller = new HostRuntimeController({
      host: makeHost(),
      deps: {
        ...makeDeps({}, []),
        connectToDaemon: async ({ host, connection }) => {
          if (connection.id === "relay:relay.paseo.sh:443") {
            relayProbeStarted.resolve();
            return slowRelayProbe.promise;
          }
          return {
            client: initialClient as unknown as DaemonClient,
            serverId: host.serverId,
            hostname: null,
          };
        },
      },
    });

    // Startup runs the first probe cycle immediately; wait until the slower relay probe is in
    // flight, then measure active latency on demand before the relay probe resolves.
    const startPromise = controller.start({
      autoProbe: false,
      initialConnection: {
        connectionId: "direct:lan:6767",
        existingClient: initialClient as unknown as DaemonClient,
      },
    });
    await relayProbeStarted.promise;

    await controller.refreshActiveLatency();
    expect(controller.getSnapshot().probeByConnectionId.get("direct:lan:6767")).toEqual({
      status: "available",
      latencyMs: 14,
    });

    slowRelayProbe.resolve({
      client: relayClient as unknown as DaemonClient,
      serverId: "srv_test",
      hostname: null,
    });
    await startPromise;

    expect(controller.getSnapshot().probeByConnectionId.get("direct:lan:6767")).toEqual({
      status: "available",
      latencyMs: 14,
    });
    expect(controller.getSnapshot().probeByConnectionId.get("relay:relay.paseo.sh:443")).toEqual({
      status: "available",
      latencyMs: 90,
    });
  });

  it.each([12, null])(
    "falls back to relay when the direct client disconnects with heartbeat RTT %s",
    async (heartbeatRtt) => {
      useHostRuntimeClock();
      const clients: FakeDaemonClient[] = [];
      const latencies: Record<string, number | Error> = {
        "direct:lan:6767": 12,
        "relay:relay.paseo.sh:443": 65,
      };
      const controller = new HostRuntimeController({
        host: makeHost(),
        deps: makeDeps(latencies, clients),
      });

      await controller.start({ autoProbe: false });
      expect(controller.getSnapshot().activeConnectionId).toBe("direct:lan:6767");
      expect(controller.getSnapshot().connectionStatus).toBe("online");

      const directClient = clients[0];
      directClient.heartbeatReportsRtt(heartbeatRtt);
      directClient.clearLatencyMeasurements();
      latencies["direct:lan:6767"] = new Error("LAN unreachable");
      directClient.setConnectionState({ status: "disconnected", reason: "network changed" });
      expect(controller.getSnapshot().connectionStatus).toBe("error");
      expect(directClient.getLastLivenessRttMs()).toBe(heartbeatRtt);

      await vi.advanceTimersByTimeAsync(2_000);
      await controller.runProbeCycleNow();

      const snapshot = controller.getSnapshot();
      expect(snapshot.activeConnectionId).toBe("relay:relay.paseo.sh:443");
      expect(snapshot.connectionStatus).toBe("online");
      expect(snapshot.probeByConnectionId).toEqual(
        new Map([
          ["direct:lan:6767", { status: "unavailable", latencyMs: null }],
          ["relay:relay.paseo.sh:443", { status: "available", latencyMs: 65 }],
        ]),
      );
      expect(directClient.isDisposed()).toBe(true);
      expect(directClient.latencyMeasurements()).toEqual([]);
      await controller.stop();
    },
  );

  it("does not create a probe client for the selected connection while it reconnects", async () => {
    useHostRuntimeClock();
    const relay: HostConnection = {
      id: "relay:relay.paseo.sh:443",
      type: "relay",
      relayEndpoint: "relay.paseo.sh:443",
      daemonPublicKeyB64: "pk_test",
    };
    const host = makeHost({ connections: [relay], preferredConnectionId: relay.id });
    const activeClient = new FakeDaemonClient();
    activeClient.setConnectionState({ status: "connected" });
    const probeAttempts: string[] = [];
    const controller = new HostRuntimeController({
      host,
      deps: {
        createClient: () => {
          throw new Error("the existing client owns the selected connection");
        },
        connectToDaemon: async ({ connection }) => {
          probeAttempts.push(connection.id);
          return {
            client: makeConnectedProbeClient(10) as unknown as DaemonClient,
            serverId: host.serverId,
            hostname: host.label ?? null,
          };
        },
        getClientId: async () => "cid_test_runtime",
      },
    });

    await controller.start({
      autoProbe: false,
      initialConnection: {
        connectionId: relay.id,
        existingClient: activeClient as unknown as DaemonClient,
      },
    });
    activeClient.setConnectionState({ status: "disconnected", reason: "network lost" });
    await vi.advanceTimersByTimeAsync(10_000);

    await controller.runProbeCycleNow();

    expect(probeAttempts).toEqual([]);
    expect(controller.getSnapshot().client).toBe(activeClient as unknown as DaemonClient);
  });

  it.each([40, null])(
    "keeps the selected connection when it reconnects before an alternative probe resolves with heartbeat RTT %s",
    async (reconnectedRtt) => {
      useHostRuntimeClock();
      const primary: HostConnection = {
        id: "relay:relay.paseo.sh:443",
        type: "relay",
        relayEndpoint: "relay.paseo.sh:443",
        daemonPublicKeyB64: "pk_test",
      };
      const alternative: HostConnection = {
        id: "relay:relay-next.paseo.sh:443",
        type: "relay",
        relayEndpoint: "relay-next.paseo.sh:443",
        daemonPublicKeyB64: "pk_test",
      };
      const host = makeHost({
        connections: [primary, alternative],
        preferredConnectionId: primary.id,
      });
      const activeClient = new FakeDaemonClient();
      activeClient.setConnectionState({ status: "connected" });
      activeClient.heartbeatReportsRtt(40);
      // The first alternative probe (startup) answers immediately; the one that
      // runs after the foreground is slow, like a relay handshake on mobile.
      const slowAlternativeProbe = createDeferred<void>();
      let alternativeProbes = 0;
      const createdClients: FakeDaemonClient[] = [];
      const controller = new HostRuntimeController({
        host,
        deps: {
          createClient: () => {
            const client = new FakeDaemonClient();
            createdClients.push(client);
            return client as unknown as DaemonClient;
          },
          connectToDaemon: async ({ connection }) => {
            if (connection.id !== alternative.id) {
              throw new Error(`unexpected probe for ${connection.id}`);
            }
            alternativeProbes += 1;
            if (alternativeProbes > 1) await slowAlternativeProbe.promise;
            return {
              client: makeConnectedProbeClient(60) as unknown as DaemonClient,
              serverId: host.serverId,
              hostname: host.label ?? null,
            };
          },
          getClientId: async () => "cid_test_runtime",
        },
      });
      await controller.start({
        autoProbe: false,
        initialConnection: {
          connectionId: primary.id,
          existingClient: activeClient as unknown as DaemonClient,
        },
      });
      expect(controller.getSnapshot().activeConnectionId).toBe(primary.id);

      // The relay closed the socket while the app was in the background.
      activeClient.setConnectionState({ status: "disconnected", reason: "1012" });
      await vi.advanceTimersByTimeAsync(130_000);

      // Foreground: the probe cycle starts while the selected client is still down ...
      const cycle = controller.runProbeCycleNow();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(alternativeProbes).toBe(2);
      // ... the selected client reconnects ...
      activeClient.heartbeatReportsRtt(reconnectedRtt);
      activeClient.setConnectionState({ status: "connected" });
      expect(controller.getSnapshot().connectionStatus).toBe("online");
      const statuses: string[] = [];
      controller.subscribe(() => statuses.push(controller.getSnapshot().connectionStatus));
      // ... and only then does the alternative probe come back.
      slowAlternativeProbe.resolve();
      await cycle;

      // Once the selected connection is back online, nothing should take it down again.
      expect(statuses.filter((status) => status !== "online")).toEqual([]);
      expect(controller.getSnapshot().activeConnectionId).toBe(primary.id);
      expect(controller.getSnapshot().client).toBe(activeClient as unknown as DaemonClient);
      expect(activeClient.isDisposed()).toBe(false);
      expect(createdClients).toEqual([]);
    },
  );

  it("fails over when the selected connection stays down until an alternative probe resolves", async () => {
    useHostRuntimeClock();
    const primary: HostConnection = {
      id: "relay:relay.paseo.sh:443",
      type: "relay",
      relayEndpoint: "relay.paseo.sh:443",
      daemonPublicKeyB64: "pk_test",
    };
    const alternative: HostConnection = {
      id: "relay:relay-next.paseo.sh:443",
      type: "relay",
      relayEndpoint: "relay-next.paseo.sh:443",
      daemonPublicKeyB64: "pk_test",
    };
    const host = makeHost({
      connections: [primary, alternative],
      preferredConnectionId: primary.id,
    });
    const activeClient = new FakeDaemonClient();
    activeClient.setConnectionState({ status: "connected" });
    const slowAlternativeProbe = createDeferred<void>();
    let alternativeProbes = 0;
    const controller = new HostRuntimeController({
      host,
      deps: {
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async () => {
          alternativeProbes += 1;
          if (alternativeProbes > 1) await slowAlternativeProbe.promise;
          return {
            client: makeConnectedProbeClient(60) as unknown as DaemonClient,
            serverId: host.serverId,
            hostname: host.label ?? null,
          };
        },
        getClientId: async () => "cid_test_runtime",
      },
    });
    await controller.start({
      autoProbe: false,
      initialConnection: {
        connectionId: primary.id,
        existingClient: activeClient as unknown as DaemonClient,
      },
    });

    activeClient.setConnectionState({ status: "disconnected", reason: "1012" });
    await vi.advanceTimersByTimeAsync(130_000);
    const cycle = controller.runProbeCycleNow();
    await vi.advanceTimersByTimeAsync(1_000);
    slowAlternativeProbe.resolve();
    await cycle;

    expect(controller.getSnapshot().activeConnectionId).toBe(alternative.id);
    expect(activeClient.isDisposed()).toBe(true);
    await controller.stop();
  });

  it("rejects probes that resolve to a different server id", async () => {
    const host = makeHost({
      serverId: "srv_old",
      connections: [
        {
          id: "direct:localhost:6767",
          type: "directTcp",
          endpoint: "localhost:6767",
        },
      ],
    });
    const mismatchedClient = makeConnectedProbeClient(8);
    const controller = new HostRuntimeController({
      host,
      deps: {
        createClient: () => {
          throw new Error("should not create active client");
        },
        connectToDaemon: async () => ({
          client: mismatchedClient as unknown as DaemonClient,
          serverId: "srv_current",
          hostname: "current host",
        }),
        getClientId: async () => "cid_test_runtime",
      },
    });

    await controller.start({ autoProbe: false });

    expect(controller.getSnapshot().connectionStatus).toBe("connecting");
    expect(controller.getSnapshot().activeConnectionId).toBeNull();
    expect(controller.getSnapshot().probeByConnectionId.get("direct:localhost:6767")).toEqual({
      status: "unavailable",
      latencyMs: null,
    });
    expect(mismatchedClient.isDisposed()).toBe(true);
  });

  it("keeps the live connection when one probe cycle looks slow", async () => {
    useHostRuntimeClock();
    const host = makeHost({ preferredConnectionId: "direct:lan:6767" });
    const clients: FakeDaemonClient[] = [];
    const latencies: Record<string, number | Error> = {
      "direct:lan:6767": 15,
      "relay:relay.paseo.sh:443": 55,
    };
    const controller = new HostRuntimeController({
      host,
      deps: makeDeps(latencies, clients),
    });

    await controller.start({ autoProbe: false });
    expect(controller.getSnapshot().activeConnectionId).toBe("direct:lan:6767");
    const initialClient = controller.getSnapshot().client;
    expect(initialClient).toBeTruthy();

    const activeClient = initialClient as unknown as FakeDaemonClient;
    activeClient.heartbeatReportsRtt(200);
    activeClient.latencyMeasurementsFailWith("active measurement failed");
    latencies["relay:relay.paseo.sh:443"] = 42;
    await vi.advanceTimersByTimeAsync(120_000);
    await controller.runProbeCycleNow();

    const snapshot = controller.getSnapshot();
    expect(snapshot.activeConnectionId).toBe("direct:lan:6767");
    expect(snapshot.connectionStatus).toBe("online");
    expect(snapshot.client).toBe(initialClient);
    expect(activeClient.isDisposed()).toBe(false);
  });

  it("does not mark the live connection unavailable before its first heartbeat resolves", async () => {
    useHostRuntimeClock();
    const direct: HostConnection = {
      id: "direct:lan:6767",
      type: "directTcp",
      endpoint: "lan:6767",
    };
    const host = makeHost({
      connections: [direct],
      preferredConnectionId: direct.id,
    });
    const activeClient = new FakeDaemonClient();
    activeClient.setConnectionState({ status: "connected" });
    activeClient.latencyMeasurementsFailWith("heartbeat has not resolved");
    const controller = new HostRuntimeController({
      host,
      deps: makeDeps({ [direct.id]: 12 }, []),
    });

    await controller.start({
      autoProbe: false,
      initialConnection: {
        connectionId: direct.id,
        existingClient: activeClient as unknown as DaemonClient,
      },
    });

    const snapshot = controller.getSnapshot();
    expect(snapshot.activeConnectionId).toBe(direct.id);
    expect(snapshot.connectionStatus).toBe("online");
    expect(snapshot.probeByConnectionId.get(direct.id)).toEqual({
      status: "pending",
      latencyMs: null,
    });
  });

  it("backs off inactive connection probes while a host is online", async () => {
    useHostRuntimeClock();
    const host = makeHost({ preferredConnectionId: "direct:lan:6767" });
    const clients: FakeDaemonClient[] = [];
    const latencies: Record<string, number | Error> = {
      "direct:lan:6767": 10,
      "relay:relay.paseo.sh:443": 50,
    };
    const controller = new HostRuntimeController({
      host,
      deps: makeDeps(latencies, clients),
    });

    await controller.start({ autoProbe: false });
    expect(controller.getSnapshot().activeConnectionId).toBe("direct:lan:6767");
    const activeClient = controller.getSnapshot().client as unknown as FakeDaemonClient;
    const initialClientCount = clients.length;
    const initialRelayProbe = controller
      .getSnapshot()
      .probeByConnectionId.get("relay:relay.paseo.sh:443");

    latencies["direct:lan:6767"] = 12;
    latencies["relay:relay.paseo.sh:443"] = 25;
    activeClient.heartbeatReportsRtt(12);
    await vi.advanceTimersByTimeAsync(60_000);

    await controller.runProbeCycleNow();

    const snapshot = controller.getSnapshot();
    expect(clients.length).toBe(initialClientCount);
    expect(snapshot.probeByConnectionId.get("direct:lan:6767")).toEqual({
      status: "available",
      latencyMs: 12,
    });
    expect(snapshot.probeByConnectionId.get("relay:relay.paseo.sh:443")).toEqual(initialRelayProbe);
  });

  it("switches only after the faster alternative wins consecutive probes", async () => {
    useHostRuntimeClock();
    const host = makeHost({ preferredConnectionId: "direct:lan:6767" });
    const clients: FakeDaemonClient[] = [];
    const latencies: Record<string, number | Error> = {
      "direct:lan:6767": 15,
      "relay:relay.paseo.sh:443": 60,
    };
    const controller = new HostRuntimeController({
      host,
      deps: makeDeps(latencies, clients),
    });

    await controller.start({ autoProbe: false });
    expect(controller.getSnapshot().activeConnectionId).toBe("direct:lan:6767");
    const activeClient = controller.getSnapshot().client as unknown as FakeDaemonClient;

    latencies["direct:lan:6767"] = 95;
    latencies["relay:relay.paseo.sh:443"] = 30;
    activeClient.heartbeatReportsRtt(95);
    await vi.advanceTimersByTimeAsync(120_000);
    await controller.runProbeCycleNow();
    expect(controller.getSnapshot().activeConnectionId).toBe("direct:lan:6767");

    await vi.advanceTimersByTimeAsync(120_000);
    await controller.runProbeCycleNow();
    expect(controller.getSnapshot().activeConnectionId).toBe("direct:lan:6767");

    let switched = controller.getSnapshot().activeConnectionId === "relay:relay.paseo.sh:443";
    for (let index = 0; index < 6 && !switched; index += 1) {
      await vi.advanceTimersByTimeAsync(120_000);
      await controller.runProbeCycleNow();
      switched = controller.getSnapshot().activeConnectionId === "relay:relay.paseo.sh:443";
    }
    expect(switched).toBe(true);
    expect(controller.getSnapshot().client).not.toBeNull();
  });

  it("does not switch on a transient latency spike", async () => {
    useHostRuntimeClock();
    const host = makeHost({ preferredConnectionId: "direct:lan:6767" });
    const clients: FakeDaemonClient[] = [];
    const latencies: Record<string, number | Error> = {
      "direct:lan:6767": 15,
      "relay:relay.paseo.sh:443": 80,
    };
    const controller = new HostRuntimeController({
      host,
      deps: makeDeps(latencies, clients),
    });

    await controller.start({ autoProbe: false });
    expect(controller.getSnapshot().activeConnectionId).toBe("direct:lan:6767");
    const activeClient = controller.getSnapshot().client as unknown as FakeDaemonClient;

    latencies["direct:lan:6767"] = 100;
    latencies["relay:relay.paseo.sh:443"] = 20;
    activeClient.heartbeatReportsRtt(100);
    await vi.advanceTimersByTimeAsync(120_000);
    await controller.runProbeCycleNow();
    expect(controller.getSnapshot().activeConnectionId).toBe("direct:lan:6767");

    latencies["direct:lan:6767"] = 20;
    latencies["relay:relay.paseo.sh:443"] = 90;
    activeClient.heartbeatReportsRtt(20);
    await vi.advanceTimersByTimeAsync(120_000);
    await controller.runProbeCycleNow();
    expect(controller.getSnapshot().activeConnectionId).toBe("direct:lan:6767");

    latencies["direct:lan:6767"] = 100;
    latencies["relay:relay.paseo.sh:443"] = 20;
    activeClient.heartbeatReportsRtt(100);
    await vi.advanceTimersByTimeAsync(120_000);
    await controller.runProbeCycleNow();
    expect(controller.getSnapshot().activeConnectionId).toBe("direct:lan:6767");

    await vi.advanceTimersByTimeAsync(120_000);
    await controller.runProbeCycleNow();
    expect(controller.getSnapshot().activeConnectionId).toBe("direct:lan:6767");

    let switched = controller.getSnapshot().activeConnectionId === "relay:relay.paseo.sh:443";
    for (let index = 0; index < 6 && !switched; index += 1) {
      await vi.advanceTimersByTimeAsync(120_000);
      await controller.runProbeCycleNow();
      switched = controller.getSnapshot().activeConnectionId === "relay:relay.paseo.sh:443";
    }
    expect(switched).toBe(true);
  });

  it("keeps the live connection while one alternate sample is re-read at active ticks", async () => {
    // Replays the recorded Android sequence: both relays probed at startup, the alternate
    // measured once, then only the active connection is re-read every ten seconds.
    useHostRuntimeClock();
    const host = makeHost({
      connections: [relayPrimary, relayAlternate],
      preferredConnectionId: relayPrimary.id,
    });
    const clients: FakeDaemonClient[] = [];
    const latencies: Record<string, number | Error> = {
      [relayPrimary.id]: 1053,
      [relayAlternate.id]: 251,
    };
    const controller = new HostRuntimeController({
      host,
      deps: makeDeps(latencies, clients),
    });

    await controller.start();
    expect(controller.getSnapshot().activeConnectionId).toBe(relayPrimary.id);
    const activeClient = controller.getSnapshot().client as unknown as FakeDaemonClient;
    const clientsAfterStart = clients.length;

    await vi.advanceTimersByTimeAsync(10_500);
    activeClient.heartbeatReportsRtt(376);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(clients.length).toBe(clientsAfterStart);
    expect(controller.getSnapshot().activeConnectionId).toBe(relayPrimary.id);
    expect(controller.getSnapshot().client).toBe(activeClient);
    expect(activeClient.isDisposed()).toBe(false);
    await controller.stop();
  });

  it("does not hold the previous socket's RTT against a reconnected active connection", async () => {
    // Replays the recorded foreground recovery: the active client reconnects on its own while an
    // alternate probe is in flight. The recovered socket has no heartbeat RTT yet.
    useHostRuntimeClock();
    const host = makeHost({
      connections: [relayPrimary, relayAlternate],
      preferredConnectionId: relayPrimary.id,
    });
    const clients: FakeDaemonClient[] = [];
    const latencies: Record<string, number | Error> = {
      [relayPrimary.id]: 300,
      [relayAlternate.id]: 392,
    };
    let connectGate: Promise<void> | null = null;
    const baseDeps = makeDeps(latencies, clients);
    const controller = new HostRuntimeController({
      host,
      deps: {
        ...baseDeps,
        connectToDaemon: async (input) => {
          if (connectGate) await connectGate;
          return baseDeps.connectToDaemon(input);
        },
      },
    });

    await controller.start();
    expect(controller.getSnapshot().activeConnectionId).toBe(relayPrimary.id);
    const activeClient = controller.getSnapshot().client as unknown as FakeDaemonClient;
    activeClient.heartbeatReportsRtt(403);
    await vi.advanceTimersByTimeAsync(150_500);
    expect(controller.getSnapshot().activeConnectionId).toBe(relayPrimary.id);

    activeClient.setConnectionState({ status: "disconnected", reason: "liveness_timeout" });
    activeClient.setConnectionState({ status: "connecting", attempt: 2 });
    activeClient.heartbeatReportsRtt(null);
    latencies[relayAlternate.id] = 280;
    const alternateConnect = createDeferred<void>();
    connectGate = alternateConnect.promise;
    await vi.advanceTimersByTimeAsync(2_800);
    activeClient.setConnectionState({ status: "connected" });
    await vi.advanceTimersByTimeAsync(500);
    alternateConnect.resolve();
    connectGate = null;
    await vi.advanceTimersByTimeAsync(100);
    expect(controller.getSnapshot().probeByConnectionId.get(relayAlternate.id)).toEqual({
      status: "available",
      latencyMs: 280,
    });
    const clientsAfterProbe = clients.length;

    await vi.advanceTimersByTimeAsync(30_000);

    expect(clients.length).toBe(clientsAfterProbe);
    expect(controller.getSnapshot().activeConnectionId).toBe(relayPrimary.id);
    expect(controller.getSnapshot().client).toBe(activeClient);
    expect(activeClient.isDisposed()).toBe(false);
    await controller.stop();
  });

  it("starts the switch streak over when the active socket reconnects", async () => {
    useHostRuntimeClock();
    const host = makeHost({ preferredConnectionId: "direct:lan:6767" });
    const clients: FakeDaemonClient[] = [];
    const latencies: Record<string, number | Error> = {
      "direct:lan:6767": 15,
      "relay:relay.paseo.sh:443": 60,
    };
    const controller = new HostRuntimeController({
      host,
      deps: makeDeps(latencies, clients),
    });

    await controller.start({ autoProbe: false });
    expect(controller.getSnapshot().activeConnectionId).toBe("direct:lan:6767");
    const activeClient = controller.getSnapshot().client as unknown as FakeDaemonClient;

    latencies["relay:relay.paseo.sh:443"] = 30;
    activeClient.heartbeatReportsRtt(95);
    for (let index = 0; index < 2; index += 1) {
      await vi.advanceTimersByTimeAsync(120_000);
      await controller.runProbeCycleNow();
      expect(controller.getSnapshot().activeConnectionId).toBe("direct:lan:6767");
    }

    activeClient.setConnectionState({ status: "disconnected", reason: "network changed" });
    activeClient.setConnectionState({ status: "connected" });
    activeClient.heartbeatReportsRtt(95);
    await vi.advanceTimersByTimeAsync(120_000);
    await controller.runProbeCycleNow();
    expect(controller.getSnapshot().activeConnectionId).toBe("direct:lan:6767");

    for (let index = 0; index < 2; index += 1) {
      await vi.advanceTimersByTimeAsync(120_000);
      await controller.runProbeCycleNow();
    }
    expect(controller.getSnapshot().activeConnectionId).toBe("relay:relay.paseo.sh:443");
    await controller.stop();
  });

  it("ends the switch streak when a fresh probe of the alternate fails", async () => {
    useHostRuntimeClock();
    const host = makeHost({ preferredConnectionId: "direct:lan:6767" });
    const clients: FakeDaemonClient[] = [];
    const latencies: Record<string, number | Error> = {
      "direct:lan:6767": 15,
      "relay:relay.paseo.sh:443": 60,
    };
    const controller = new HostRuntimeController({
      host,
      deps: makeDeps(latencies, clients),
    });

    await controller.start({ autoProbe: false });
    expect(controller.getSnapshot().activeConnectionId).toBe("direct:lan:6767");
    const activeClient = controller.getSnapshot().client as unknown as FakeDaemonClient;
    activeClient.heartbeatReportsRtt(95);

    latencies["relay:relay.paseo.sh:443"] = 30;
    for (let index = 0; index < 2; index += 1) {
      await vi.advanceTimersByTimeAsync(120_000);
      await controller.runProbeCycleNow();
      expect(controller.getSnapshot().activeConnectionId).toBe("direct:lan:6767");
    }

    latencies["relay:relay.paseo.sh:443"] = new Error("relay unreachable");
    await vi.advanceTimersByTimeAsync(120_000);
    await controller.runProbeCycleNow();
    expect(controller.getSnapshot().probeByConnectionId.get("relay:relay.paseo.sh:443")).toEqual({
      status: "unavailable",
      latencyMs: null,
    });

    latencies["relay:relay.paseo.sh:443"] = 30;
    await vi.advanceTimersByTimeAsync(240_000);
    await controller.runProbeCycleNow();
    expect(controller.getSnapshot().activeConnectionId).toBe("direct:lan:6767");

    for (let index = 0; index < 2; index += 1) {
      await vi.advanceTimersByTimeAsync(120_000);
      await controller.runProbeCycleNow();
    }
    expect(controller.getSnapshot().activeConnectionId).toBe("relay:relay.paseo.sh:443");
    await controller.stop();
  });

  it("restarts the streak when a different candidate becomes the fastest fresh sample", async () => {
    useHostRuntimeClock();
    const direct: HostConnection = {
      id: "direct:lan:6767",
      type: "directTcp",
      endpoint: "lan:6767",
    };
    const host = makeHost({
      connections: [direct, relayPrimary, relayAlternate],
      preferredConnectionId: direct.id,
    });
    const clients: FakeDaemonClient[] = [];
    const latencies: Record<string, number | Error> = {
      [direct.id]: 15,
      [relayPrimary.id]: 60,
      [relayAlternate.id]: 70,
    };
    const controller = new HostRuntimeController({
      host,
      deps: makeDeps(latencies, clients),
    });

    await controller.start({ autoProbe: false });
    expect(controller.getSnapshot().activeConnectionId).toBe(direct.id);
    const activeClient = controller.getSnapshot().client as unknown as FakeDaemonClient;
    activeClient.heartbeatReportsRtt(95);

    latencies[relayPrimary.id] = 30;
    for (let index = 0; index < 2; index += 1) {
      await vi.advanceTimersByTimeAsync(120_000);
      await controller.runProbeCycleNow();
      expect(controller.getSnapshot().activeConnectionId).toBe(direct.id);
    }

    latencies[relayAlternate.id] = 20;
    await vi.advanceTimersByTimeAsync(120_000);
    await controller.runProbeCycleNow();
    expect(controller.getSnapshot().activeConnectionId).toBe(direct.id);

    for (let index = 0; index < 2; index += 1) {
      await vi.advanceTimersByTimeAsync(120_000);
      await controller.runProbeCycleNow();
    }
    expect(controller.getSnapshot().activeConnectionId).toBe(relayAlternate.id);
    await controller.stop();
  });

  it("ignores busy active heartbeat spikes when comparing against an idle alternate probe", async () => {
    // Replays the recorded 10:04-10:08 relay sequence (#9149): the active relay has a ~250-300 ms
    // baseline over its recent heartbeats, spikes to 383/503/491 ms right before each alternate
    // probe, and the idle alternate measures 236/322/291 ms.
    useHostRuntimeClock();
    const host = makeHost({
      connections: [relayPrimary, relayAlternate],
      preferredConnectionId: relayPrimary.id,
    });
    const clients: FakeDaemonClient[] = [];
    let alternateProbes = 0;
    const latencies: Record<string, number | Error> = {
      [relayPrimary.id]: 260,
      [relayAlternate.id]: 280,
    };
    const baseDeps = makeDeps(latencies, clients);
    const controller = new HostRuntimeController({
      host,
      deps: {
        ...baseDeps,
        connectToDaemon: async (input) => {
          if (input.connection.id === relayAlternate.id) {
            alternateProbes += 1;
          }
          return baseDeps.connectToDaemon(input);
        },
      },
    });

    await controller.start({ autoProbe: false });
    expect(controller.getSnapshot().activeConnectionId).toBe(relayPrimary.id);
    const activeClient = controller.getSnapshot().client as unknown as FakeDaemonClient;

    const rounds = [
      { intervalMs: 120_000, baseline: 295, spike: 383, alternate: 236 },
      { intervalMs: 240_000, baseline: 251, spike: 503, alternate: 322 },
      { intervalMs: 480_000, baseline: 341, spike: 491, alternate: 291 },
    ];
    for (const round of rounds) {
      await vi.advanceTimersByTimeAsync(round.intervalMs - 10_000);
      activeClient.heartbeatReportsRtt(round.baseline);
      await controller.runProbeCycleNow();
      await vi.advanceTimersByTimeAsync(10_000);
      activeClient.heartbeatReportsRtt(round.spike);
      latencies[relayAlternate.id] = round.alternate;
      await controller.runProbeCycleNow();
    }

    expect(alternateProbes).toBe(4);
    expect(controller.getSnapshot().activeConnectionId).toBe(relayPrimary.id);
    expect(controller.getSnapshot().client).toBe(activeClient);
    expect(activeClient.isDisposed()).toBe(false);
    await controller.stop();
  });

  it("requires a proportional RTT improvement before switching away from a high-latency link", async () => {
    useHostRuntimeClock();
    const host = makeHost({
      connections: [relayPrimary, relayAlternate],
      preferredConnectionId: relayPrimary.id,
    });
    const clients: FakeDaemonClient[] = [];
    const latencies: Record<string, number | Error> = {
      [relayPrimary.id]: 300,
      [relayAlternate.id]: 320,
    };
    const controller = new HostRuntimeController({
      host,
      deps: makeDeps(latencies, clients),
    });

    await controller.start({ autoProbe: false });
    expect(controller.getSnapshot().activeConnectionId).toBe(relayPrimary.id);
    const activeClient = controller.getSnapshot().client as unknown as FakeDaemonClient;

    // 60 ms faster on a 300 ms link (20%) is noise, not enough to justify a switch.
    activeClient.heartbeatReportsRtt(300);
    latencies[relayAlternate.id] = 240;
    for (let index = 0; index < 3; index += 1) {
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      await controller.runProbeCycleNow();
    }
    expect(controller.getSnapshot().activeConnectionId).toBe(relayPrimary.id);

    // 150 ms faster on a 300 ms link (50%) is a real win and switches after 3 consecutive probes.
    latencies[relayAlternate.id] = 150;
    for (let index = 0; index < 3; index += 1) {
      await vi.advanceTimersByTimeAsync(index === 0 ? 30 * 60_000 : 120_000);
      await controller.runProbeCycleNow();
    }
    expect(controller.getSnapshot().activeConnectionId).toBe(relayAlternate.id);
    await controller.stop();
  });

  it("exponentially backs off inactive connection probes while the active connection keeps winning", async () => {
    useHostRuntimeClock();
    const host = makeHost({
      connections: [relayPrimary, relayAlternate],
      preferredConnectionId: relayPrimary.id,
    });
    const clients: FakeDaemonClient[] = [];
    let alternateProbes = 0;
    const baseDeps = makeDeps(
      {
        [relayPrimary.id]: 250,
        [relayAlternate.id]: 260,
      },
      clients,
    );
    const controller = new HostRuntimeController({
      host,
      deps: {
        ...baseDeps,
        connectToDaemon: async (input) => {
          if (input.connection.id === relayAlternate.id) {
            alternateProbes += 1;
          }
          return baseDeps.connectToDaemon(input);
        },
      },
    });

    await controller.start({ autoProbe: false });
    const activeClient = controller.getSnapshot().client as unknown as FakeDaemonClient;
    activeClient.heartbeatReportsRtt(250);
    expect(alternateProbes).toBe(1);

    // First inactive online probe runs at 2m -> active wins, next interval backs off to 4m.
    await vi.advanceTimersByTimeAsync(120_000);
    await controller.runProbeCycleNow();
    expect(alternateProbes).toBe(2);

    // At +2m (still < 4m), no inactive probe runs.
    await vi.advanceTimersByTimeAsync(120_000);
    await controller.runProbeCycleNow();
    expect(alternateProbes).toBe(2);

    // At +4m total, second inactive probe runs -> backs off to 8m.
    await vi.advanceTimersByTimeAsync(120_000);
    await controller.runProbeCycleNow();
    expect(alternateProbes).toBe(3);

    // At +6m (< 8m), still quiet; at +8m, third inactive probe runs -> backs off to 16m.
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    await controller.runProbeCycleNow();
    expect(alternateProbes).toBe(3);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    await controller.runProbeCycleNow();
    expect(alternateProbes).toBe(4);

    // Foreground verification resets backoff back to 2m without forcing an immediate probe.
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    controller.ensureConnected({ verify: true });
    await controller.runProbeCycleNow();
    expect(alternateProbes).toBe(5);
    await controller.stop();
  });

  it("keeps the active connection online while connecting the replacement during an adaptive switch", async () => {
    useHostRuntimeClock();
    const host = makeHost({
      connections: [relayPrimary, relayAlternate],
      preferredConnectionId: relayPrimary.id,
    });
    const clients: FakeDaemonClient[] = [];
    const latencies: Record<string, number | Error> = {
      [relayPrimary.id]: 300,
      [relayAlternate.id]: 320,
    };
    let replacementConnectGate: ReturnType<typeof createDeferred<void>> | null = null;
    let shouldFailReplacement = false;
    const baseDeps = makeDeps(latencies, clients);
    const controller = new HostRuntimeController({
      host,
      deps: {
        ...baseDeps,
        createClient: (input) => {
          const client = baseDeps.createClient(input) as unknown as FakeDaemonClient;
          if (input.connection.id === relayAlternate.id) {
            const origConnect = client.connect.bind(client);
            client.connect = async () => {
              if (replacementConnectGate) {
                await replacementConnectGate.promise;
              }
              if (shouldFailReplacement) {
                throw new Error("replacement handshake failed");
              }
              return origConnect();
            };
          }
          return client as unknown as DaemonClient;
        },
      },
    });

    await controller.start({ autoProbe: false });
    const initialClient = controller.getSnapshot().client as unknown as FakeDaemonClient;
    initialClient.heartbeatReportsRtt(300);
    latencies[relayAlternate.id] = 100;

    const observedSnapshots: Array<{
      status: string;
      connectionId: string | null;
      hasClient: boolean;
    }> = [];
    const unsubscribe = controller.subscribe(() => {
      const snap = controller.getSnapshot();
      observedSnapshots.push({
        status: snap.connectionStatus,
        connectionId: snap.activeConnectionId,
        hasClient: snap.client !== null,
      });
    });

    // Two wins first.
    await vi.advanceTimersByTimeAsync(120_000);
    await controller.runProbeCycleNow();
    await vi.advanceTimersByTimeAsync(120_000);
    await controller.runProbeCycleNow();

    // Third win triggers a switch, but replacement connect fails: active client must stay online.
    shouldFailReplacement = true;
    await vi.advanceTimersByTimeAsync(120_000);
    await controller.runProbeCycleNow();
    expect(controller.getSnapshot().activeConnectionId).toBe(relayPrimary.id);
    expect(controller.getSnapshot().connectionStatus).toBe("online");
    expect(controller.getSnapshot().client).toBe(initialClient);
    expect(initialClient.isDisposed()).toBe(false);

    // Now let replacement succeed after a delay: host must stay online on initialClient while
    // replacement connects, and never emit connecting or client=null.
    shouldFailReplacement = false;
    observedSnapshots.length = 0;
    for (let index = 0; index < 2; index += 1) {
      await vi.advanceTimersByTimeAsync(120_000);
      await controller.runProbeCycleNow();
    }
    replacementConnectGate = createDeferred<void>();
    await vi.advanceTimersByTimeAsync(120_000);
    const switchingCycle = controller.runProbeCycleNow();
    await vi.advanceTimersByTimeAsync(0);

    expect(controller.getSnapshot().activeConnectionId).toBe(relayPrimary.id);
    expect(controller.getSnapshot().connectionStatus).toBe("online");
    expect(controller.getSnapshot().client).toBe(initialClient);
    expect(initialClient.isDisposed()).toBe(false);

    replacementConnectGate.resolve();
    await switchingCycle;

    expect(controller.getSnapshot().activeConnectionId).toBe(relayAlternate.id);
    expect(controller.getSnapshot().connectionStatus).toBe("online");
    expect(controller.getSnapshot().client).not.toBeNull();
    expect(controller.getSnapshot().client).not.toBe(initialClient);
    expect(initialClient.isDisposed()).toBe(true);
    expect(observedSnapshots.some((snap) => snap.status !== "online" || !snap.hasClient)).toBe(
      false,
    );

    unsubscribe();
    await controller.stop();
  });

  it("keeps active client status updates working after a failed make-before-break upgrade", async () => {
    useHostRuntimeClock();
    const host = makeHost({
      connections: [relayPrimary, relayAlternate],
      preferredConnectionId: relayPrimary.id,
    });
    const clients: FakeDaemonClient[] = [];
    const latencies: Record<string, number | Error> = {
      [relayPrimary.id]: 300,
      [relayAlternate.id]: 320,
    };
    const baseDeps = makeDeps(latencies, clients);
    const controller = new HostRuntimeController({
      host,
      deps: {
        ...baseDeps,
        createClient: (input) => {
          const client = baseDeps.createClient(input) as unknown as FakeDaemonClient;
          if (input.connection.id === relayAlternate.id) {
            client.connect = async () => {
              throw new Error("replacement handshake failed");
            };
          }
          return client as unknown as DaemonClient;
        },
      },
    });

    await controller.start({ autoProbe: false });
    const initialClient = controller.getSnapshot().client as unknown as FakeDaemonClient;
    initialClient.heartbeatReportsRtt(300);
    latencies[relayAlternate.id] = 100;

    for (let index = 0; index < 3; index += 1) {
      await vi.advanceTimersByTimeAsync(120_000);
      await controller.runProbeCycleNow();
    }
    expect(controller.getSnapshot().activeConnectionId).toBe(relayPrimary.id);
    expect(controller.getSnapshot().connectionStatus).toBe("online");

    initialClient.setConnectionState({ status: "disconnected", reason: "transport closed" });
    expect(controller.getSnapshot().connectionStatus).toBe("error");
    expect(controller.getSnapshot().lastError).toBe("transport closed");
    await controller.stop();
  });

  it("aborts a pending make-before-break upgrade when the candidate connection is removed", async () => {
    useHostRuntimeClock();
    const host = makeHost({
      connections: [relayPrimary, relayAlternate],
      preferredConnectionId: relayPrimary.id,
    });
    const clients: FakeDaemonClient[] = [];
    const latencies: Record<string, number | Error> = {
      [relayPrimary.id]: 300,
      [relayAlternate.id]: 320,
    };
    const replacementGate = createDeferred<void>();
    const replacementClients: FakeDaemonClient[] = [];
    const baseDeps = makeDeps(latencies, clients);
    const controller = new HostRuntimeController({
      host,
      deps: {
        ...baseDeps,
        createClient: (input) => {
          const client = baseDeps.createClient(input) as unknown as FakeDaemonClient;
          if (input.connection.id === relayAlternate.id) {
            replacementClients.push(client);
            const origConnect = client.connect.bind(client);
            client.connect = async () => {
              await replacementGate.promise;
              return origConnect();
            };
          }
          return client as unknown as DaemonClient;
        },
      },
    });

    await controller.start({ autoProbe: false });
    const initialClient = controller.getSnapshot().client as unknown as FakeDaemonClient;
    initialClient.heartbeatReportsRtt(300);
    latencies[relayAlternate.id] = 100;

    for (let index = 0; index < 2; index += 1) {
      await vi.advanceTimersByTimeAsync(120_000);
      await controller.runProbeCycleNow();
    }

    await vi.advanceTimersByTimeAsync(120_000);
    const switchingCycle = controller.runProbeCycleNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(replacementClients).toHaveLength(1);

    const updatePromise = controller.updateHost({
      ...host,
      connections: [relayPrimary],
    });
    await vi.advanceTimersByTimeAsync(0);
    replacementGate.resolve();
    await Promise.all([switchingCycle, updatePromise]);

    expect(controller.getSnapshot().activeConnectionId).toBe(relayPrimary.id);
    expect(controller.getSnapshot().connectionStatus).toBe("online");
    expect(controller.getSnapshot().client).toBe(initialClient);
    expect(initialClient.isDisposed()).toBe(false);
    expect(replacementClients[0]?.isDisposed()).toBe(true);
    await controller.stop();
  });

  it("runs store cache recovery when a make-before-break adaptive switch advances the online epoch", async () => {
    useHostRuntimeClock();
    const host = makeHost({
      serverId: "srv_upgrade_cache_recovery",
      connections: [relayPrimary, relayAlternate],
      preferredConnectionId: relayPrimary.id,
    });
    const clients: FakeDaemonClient[] = [];
    const latencies: Record<string, number | Error> = {
      [relayPrimary.id]: 300,
      [relayAlternate.id]: 320,
    };
    const store = new HostRuntimeStore({
      storage: createMemoryHostRuntimeStorage(),
      deps: makeDeps(latencies, clients),
    });
    const queryKey = checkoutStatusQueryKey(host.serverId, "/repo");

    try {
      store.syncHosts([host]);
      await vi.advanceTimersByTimeAsync(0);
      expect(store.getSnapshot(host.serverId)?.connectionStatus).toBe("online");
      const initialEpoch = store.getSnapshot(host.serverId)?.connectionEpoch ?? 0;
      const activeClient = store.getSnapshot(host.serverId)?.client as unknown as FakeDaemonClient;
      const initialHistoryGen =
        useSessionStore.getState().sessions[host.serverId]?.historySyncGeneration ?? 0;

      queryClient.setQueryData(queryKey, { branch: "main" });
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(false);

      activeClient.heartbeatReportsRtt(300);
      latencies[relayAlternate.id] = 100;
      for (let index = 0; index < 3; index += 1) {
        await vi.advanceTimersByTimeAsync(120_000);
        await store.runProbeCycleNow(host.serverId);
      }

      expect(store.getSnapshot(host.serverId)?.activeConnectionId).toBe(relayAlternate.id);
      expect(store.getSnapshot(host.serverId)?.connectionStatus).toBe("online");
      expect(store.getSnapshot(host.serverId)?.connectionEpoch).toBeGreaterThan(initialEpoch);
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
      expect(
        useSessionStore.getState().sessions[host.serverId]?.historySyncGeneration ?? 0,
      ).toBeGreaterThan(initialHistoryGen);
    } finally {
      queryClient.removeQueries({ queryKey });
      store.syncHosts([]);
    }
  });

  it.each([
    {
      label: "Unix owner socket",
      ownerEndpoint: "/run/user/1000/paseo/owner-0123456789abcdef.sock",
      expectedId: "socket:/run/user/1000/paseo/owner-0123456789abcdef.sock",
    },
    {
      label: "Windows owner pipe",
      ownerEndpoint: "\\\\.\\pipe\\paseo-owner-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      expectedId: "pipe:\\\\.\\pipe\\paseo-owner-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    },
  ])(
    "switches an upgraded desktop session from loopback TCP to newly added $label without a 40ms RTT win",
    async ({ ownerEndpoint, expectedId }) => {
      useHostRuntimeClock();
      const loopbackTcp: HostConnection = {
        id: "direct:localhost:6767",
        type: "directTcp",
        endpoint: "localhost:6767",
      };
      const initialHost = makeHost({
        serverId: "srv_local_upgrade",
        connections: [loopbackTcp],
        preferredConnectionId: loopbackTcp.id,
      });
      const clients: FakeDaemonClient[] = [];
      const latencies: Record<string, number | Error> = {
        [loopbackTcp.id]: 3,
        [expectedId]: 0.5,
      };
      const storage = createMemoryHostRuntimeStorage({
        "@paseo:daemon-registry": JSON.stringify([initialHost]),
        "@paseo:e2e": "1",
      });
      const store = new HostRuntimeStore({
        storage,
        deps: makeDeps(latencies, clients),
      });

      try {
        await store.boot();
        await vi.advanceTimersByTimeAsync(0);
        expect(store.getSnapshot(initialHost.serverId)?.activeConnectionId).toBe(loopbackTcp.id);
        expect(store.getSnapshot(initialHost.serverId)?.connectionStatus).toBe("online");
        const initialClient = store.getSnapshot(initialHost.serverId)
          ?.client as unknown as FakeDaemonClient;
        initialClient.heartbeatReportsRtt(3);

        const observedStatuses: string[] = [];
        const unsubscribe = store.subscribe(initialHost.serverId, () => {
          const snap = store.getSnapshot(initialHost.serverId);
          if (snap) observedStatuses.push(snap.connectionStatus);
        });

        const result = await upsertDesktopDaemonConnection(
          store,
          runningDaemonStatus({ serverId: initialHost.serverId, ownerEndpoint }),
        );
        expect(result).toEqual({ ok: true });
        await vi.advanceTimersByTimeAsync(0);

        const updatedHost = store.getHosts().find((host) => host.serverId === initialHost.serverId);
        expect(updatedHost?.connections.map((connection) => connection.id)).toEqual([
          loopbackTcp.id,
          expectedId,
        ]);
        expect(updatedHost?.preferredConnectionId).toBe(expectedId);

        const snapshot = store.getSnapshot(initialHost.serverId);
        expect(snapshot?.activeConnectionId).toBe(expectedId);
        expect(snapshot?.connectionStatus).toBe("online");
        expect(initialClient.isDisposed()).toBe(true);
        expect(observedStatuses.some((status) => status !== "online")).toBe(false);
        unsubscribe();
      } finally {
        store.syncHosts([]);
      }
    },
  );

  describe("when the managed daemon reports ready for a saved host", () => {
    const ownerEndpoint = "/run/user/1000/paseo/owner-managed.sock";
    const ownerSocket: HostConnection = {
      id: `socket:${ownerEndpoint}`,
      type: "directSocket",
      path: ownerEndpoint,
    };
    const loopbackTcp: HostConnection = {
      id: "direct:localhost:6767",
      type: "directTcp",
      endpoint: "localhost:6767",
    };

    async function launchSavedHost(
      connections: HostConnection[],
      latencies: Record<string, number | Error>,
      deps: (base: HostRuntimeControllerDeps) => HostRuntimeControllerDeps = (base) => base,
    ) {
      const host = makeHost({
        serverId: "srv_managed",
        connections,
        preferredConnectionId: ownerSocket.id,
      });
      const clients: FakeDaemonClient[] = [];
      const base = makeDeps(latencies, clients);
      const store = new HostRuntimeStore({
        storage: createMemoryHostRuntimeStorage({
          "@paseo:daemon-registry": JSON.stringify([host]),
          "@paseo:e2e": "1",
        }),
        deps: deps(base),
      });
      onTestFinished(() => store.syncHosts([]));
      await store.boot();
      await vi.advanceTimersByTimeAsync(0);

      const daemonStart = new DaemonStartService({
        store,
        startDesktopDaemon: async () =>
          runningDaemonStatus({ serverId: host.serverId, ownerEndpoint }),
      });
      return {
        clients,
        snapshot: () => store.getSnapshot(host.serverId),
        async daemonReportsReady() {
          expect(await daemonStart.start()).toEqual({ ok: true });
          await vi.advanceTimersByTimeAsync(0);
        },
      };
    }

    beforeEach(useHostRuntimeClock);

    it("connects without waiting for the retry timer", async () => {
      const latencies: Record<string, number | Error> = { [ownerSocket.id]: new Error("ENOENT") };
      const app = await launchSavedHost([ownerSocket], latencies);
      expect(app.snapshot()?.connectionStatus).not.toBe("online");

      latencies[ownerSocket.id] = 1;
      await app.daemonReportsReady();

      expect(app.snapshot()?.activeConnectionId).toBe(ownerSocket.id);
      expect(app.snapshot()?.connectionStatus).toBe("online");
    });

    it("does not wait for another route that is still being probed from launch", async () => {
      const relay: HostConnection = {
        id: "relay:relay.paseo.sh:443",
        type: "relay",
        relayEndpoint: "relay.paseo.sh:443",
        daemonPublicKeyB64: "pk_test",
      };
      const latencies: Record<string, number | Error> = { [ownerSocket.id]: new Error("ENOENT") };
      let relayDials = 0;
      const countDial = () => {
        relayDials += 1;
      };
      const app = await launchSavedHost(
        [ownerSocket, relay],
        latencies,
        withUnansweredRelay(countDial),
      );
      expect(relayDials).toBe(1);

      latencies[ownerSocket.id] = 1;
      await app.daemonReportsReady();

      expect(app.snapshot()?.activeConnectionId).toBe(ownerSocket.id);
      expect(app.snapshot()?.connectionStatus).toBe("online");
    });

    it("probes nothing for a host that already connected to a running daemon", async () => {
      const app = await launchSavedHost([ownerSocket, loopbackTcp], {
        [ownerSocket.id]: 1,
        [loopbackTcp.id]: 3,
      });
      expect(app.snapshot()?.connectionStatus).toBe("online");
      const dialedAtLaunch = app.clients.length;

      await app.daemonReportsReady();

      expect(app.clients).toHaveLength(dialedAtLaunch);
      expect(app.snapshot()?.activeConnectionId).toBe(ownerSocket.id);
    });
  });

  it("switches to an already-saved local IPC route when preferredConnectionId updates to it", async () => {
    useHostRuntimeClock();
    const loopbackTcp: HostConnection = {
      id: "direct:localhost:6767",
      type: "directTcp",
      endpoint: "localhost:6767",
    };
    const ownerSocket: HostConnection = {
      id: "socket:/run/user/1000/paseo/owner-preexisting.sock",
      type: "directSocket",
      path: "/run/user/1000/paseo/owner-preexisting.sock",
    };
    const host = makeHost({
      connections: [loopbackTcp, ownerSocket],
      preferredConnectionId: loopbackTcp.id,
    });
    const clients: FakeDaemonClient[] = [];
    const latencies: Record<string, number | Error> = {
      [loopbackTcp.id]: 3,
      [ownerSocket.id]: new Error("ENOENT"),
    };
    const controller = new HostRuntimeController({
      host,
      deps: makeDeps(latencies, clients),
    });

    await controller.start({ autoProbe: false });
    expect(controller.getSnapshot().activeConnectionId).toBe(loopbackTcp.id);
    const tcpClient = controller.getSnapshot().client as unknown as FakeDaemonClient;
    tcpClient.heartbeatReportsRtt(3);

    // Owner socket is now up and preferredConnectionId flips without changing connections[].
    latencies[ownerSocket.id] = 0.5;
    await controller.updateHost({
      ...host,
      preferredConnectionId: ownerSocket.id,
    });

    expect(controller.getSnapshot().activeConnectionId).toBe(ownerSocket.id);
    expect(controller.getSnapshot().connectionStatus).toBe("online");
    expect(tcpClient.isDisposed()).toBe(true);
    await controller.stop();
  });

  it("prefers the local IPC route on cold startup even when loopback TCP finishes probing first", async () => {
    useHostRuntimeClock();
    const loopbackTcp: HostConnection = {
      id: "direct:localhost:6767",
      type: "directTcp",
      endpoint: "localhost:6767",
    };
    const ownerSocket: HostConnection = {
      id: "socket:/run/user/1000/paseo/owner-race.sock",
      type: "directSocket",
      path: "/run/user/1000/paseo/owner-race.sock",
    };
    const host = makeHost({
      connections: [loopbackTcp, ownerSocket],
      preferredConnectionId: ownerSocket.id,
    });
    const clients: FakeDaemonClient[] = [];
    const baseDeps = makeDeps({ [loopbackTcp.id]: 3, [ownerSocket.id]: 0.5 }, clients);
    const socketProbeGate = createDeferred<void>();
    const controller = new HostRuntimeController({
      host,
      deps: {
        ...baseDeps,
        connectToDaemon: async (input) => {
          if (input.connection.id === ownerSocket.id) {
            await socketProbeGate.promise;
          }
          return baseDeps.connectToDaemon(input);
        },
      },
    });

    const startPromise = controller.start({ autoProbe: false });
    await vi.advanceTimersByTimeAsync(0);
    // TCP activates immediately while the slower IPC probe is still in flight.
    expect(controller.getSnapshot().activeConnectionId).toBe(loopbackTcp.id);
    expect(controller.getSnapshot().connectionStatus).toBe("online");

    socketProbeGate.resolve();
    await startPromise;

    expect(controller.getSnapshot().activeConnectionId).toBe(ownerSocket.id);
    expect(controller.getSnapshot().connectionStatus).toBe("online");
    await controller.stop();
  });

  it("fails over from local IPC to loopback TCP without flapping and recovers when IPC is healthy again", async () => {
    useHostRuntimeClock();
    const loopbackTcp: HostConnection = {
      id: "direct:localhost:6767",
      type: "directTcp",
      endpoint: "localhost:6767",
    };
    const ownerSocket: HostConnection = {
      id: "socket:/run/user/1000/paseo/owner-failover.sock",
      type: "directSocket",
      path: "/run/user/1000/paseo/owner-failover.sock",
    };
    const host = makeHost({
      connections: [loopbackTcp, ownerSocket],
      preferredConnectionId: ownerSocket.id,
    });
    const clients: FakeDaemonClient[] = [];
    const latencies: Record<string, number | Error> = {
      [loopbackTcp.id]: 3,
      [ownerSocket.id]: 0.5,
    };
    let socketProbeCount = 0;
    const baseDeps = makeDeps(latencies, clients);
    const controller = new HostRuntimeController({
      host,
      deps: {
        ...baseDeps,
        connectToDaemon: async (input) => {
          if (input.connection.id === ownerSocket.id) {
            socketProbeCount += 1;
          }
          return baseDeps.connectToDaemon(input);
        },
      },
    });

    await controller.start({ autoProbe: false });
    expect(controller.getSnapshot().activeConnectionId).toBe(ownerSocket.id);
    expect(controller.getSnapshot().connectionStatus).toBe("online");

    // Socket dies: fall back cleanly to loopback TCP.
    const socketClient = controller.getSnapshot().client as unknown as FakeDaemonClient;
    latencies[ownerSocket.id] = new Error("ENOENT");
    socketClient.setConnectionState({ status: "disconnected", reason: "transport closed" });
    await vi.advanceTimersByTimeAsync(2_000);
    await controller.runProbeCycleNow();

    expect(controller.getSnapshot().activeConnectionId).toBe(loopbackTcp.id);
    expect(controller.getSnapshot().connectionStatus).toBe("online");
    const tcpClient = controller.getSnapshot().client as unknown as FakeDaemonClient;
    tcpClient.heartbeatReportsRtt(3);

    // While socket stays unavailable, stay stably on TCP and back off probes without flapping.
    const probesAfterFailover = socketProbeCount;
    await vi.advanceTimersByTimeAsync(120_000);
    await controller.runProbeCycleNow();
    expect(socketProbeCount).toBe(probesAfterFailover + 1);
    expect(controller.getSnapshot().activeConnectionId).toBe(loopbackTcp.id);
    expect(controller.getSnapshot().client).toBe(tcpClient);

    // Next 120s tick is skipped because inactive backoff doubled to 240s.
    await vi.advanceTimersByTimeAsync(120_000);
    await controller.runProbeCycleNow();
    expect(socketProbeCount).toBe(probesAfterFailover + 1);
    expect(controller.getSnapshot().activeConnectionId).toBe(loopbackTcp.id);

    // Socket becomes healthy again: next scheduled inactive probe switches back cleanly.
    latencies[ownerSocket.id] = 0.5;
    await vi.advanceTimersByTimeAsync(120_000);
    await controller.runProbeCycleNow();
    expect(controller.getSnapshot().activeConnectionId).toBe(ownerSocket.id);
    expect(controller.getSnapshot().connectionStatus).toBe("online");
    expect(tcpClient.isDisposed()).toBe(true);

    // Once back on local IPC, never ping-pong back to TCP even if IPC sees a transient busy spike.
    const recoveredSocketClient = controller.getSnapshot().client as unknown as FakeDaemonClient;
    recoveredSocketClient.heartbeatReportsRtt(150);
    latencies[loopbackTcp.id] = 1;
    for (let index = 0; index < 4; index += 1) {
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      await controller.runProbeCycleNow();
    }
    expect(controller.getSnapshot().activeConnectionId).toBe(ownerSocket.id);
    expect(controller.getSnapshot().client).toBe(recoveredSocketClient);
    await controller.stop();
  });

  it("keeps loopback TCP active without flapping when an upgraded daemon does not expose local IPC yet", async () => {
    useHostRuntimeClock();
    const loopbackTcp: HostConnection = {
      id: "direct:localhost:6767",
      type: "directTcp",
      endpoint: "localhost:6767",
    };
    const ownerSocket: HostConnection = {
      id: "socket:/run/user/1000/paseo/owner-missing.sock",
      type: "directSocket",
      path: "/run/user/1000/paseo/owner-missing.sock",
    };
    const host = makeHost({
      connections: [loopbackTcp],
      preferredConnectionId: loopbackTcp.id,
    });
    const clients: FakeDaemonClient[] = [];
    const controller = new HostRuntimeController({
      host,
      deps: makeDeps(
        {
          [loopbackTcp.id]: 3,
          [ownerSocket.id]: new Error("ENOENT"),
        },
        clients,
      ),
    });

    await controller.start({ autoProbe: false });
    const tcpClient = controller.getSnapshot().client as unknown as FakeDaemonClient;
    expect(controller.getSnapshot().activeConnectionId).toBe(loopbackTcp.id);

    await controller.updateHost({
      ...host,
      connections: [loopbackTcp, ownerSocket],
      preferredConnectionId: ownerSocket.id,
    });

    expect(controller.getSnapshot().activeConnectionId).toBe(loopbackTcp.id);
    expect(controller.getSnapshot().connectionStatus).toBe("online");
    expect(controller.getSnapshot().client).toBe(tcpClient);
    expect(tcpClient.isDisposed()).toBe(false);
    await controller.stop();
  });

  it("keeps loopback TCP online and backs off if a local IPC priority upgrade fails during connect", async () => {
    useHostRuntimeClock();
    const loopbackTcp: HostConnection = {
      id: "direct:localhost:6767",
      type: "directTcp",
      endpoint: "localhost:6767",
    };
    const ownerSocket: HostConnection = {
      id: "socket:/run/user/1000/paseo/owner-flaky-connect.sock",
      type: "directSocket",
      path: "/run/user/1000/paseo/owner-flaky-connect.sock",
    };
    const host = makeHost({
      connections: [loopbackTcp],
      preferredConnectionId: loopbackTcp.id,
    });
    const clients: FakeDaemonClient[] = [];
    let socketProbeCount = 0;
    const baseDeps = makeDeps({ [loopbackTcp.id]: 3, [ownerSocket.id]: 0.5 }, clients);
    const controller = new HostRuntimeController({
      host,
      deps: {
        ...baseDeps,
        createClient: (input) => {
          const client = baseDeps.createClient(input) as unknown as FakeDaemonClient;
          if (input.connection.id === ownerSocket.id) {
            client.connect = async () => {
              throw new Error("socket closed during upgrade");
            };
          }
          return client as unknown as DaemonClient;
        },
        connectToDaemon: async (input) => {
          if (input.connection.id === ownerSocket.id) {
            socketProbeCount += 1;
          }
          return baseDeps.connectToDaemon(input);
        },
      },
    });

    await controller.start({ autoProbe: false });
    const tcpClient = controller.getSnapshot().client as unknown as FakeDaemonClient;
    expect(controller.getSnapshot().activeConnectionId).toBe(loopbackTcp.id);

    await controller.updateHost({
      ...host,
      connections: [loopbackTcp, ownerSocket],
      preferredConnectionId: ownerSocket.id,
    });

    expect(controller.getSnapshot().activeConnectionId).toBe(loopbackTcp.id);
    expect(controller.getSnapshot().connectionStatus).toBe("online");
    expect(controller.getSnapshot().client).toBe(tcpClient);
    expect(tcpClient.isDisposed()).toBe(false);
    expect(socketProbeCount).toBe(1);

    // Backoff stepped from 120s to 240s, so a 120s tick does not hammer the flaky socket.
    await vi.advanceTimersByTimeAsync(120_000);
    await controller.runProbeCycleNow();
    expect(socketProbeCount).toBe(1);

    await vi.advanceTimersByTimeAsync(120_000);
    await controller.runProbeCycleNow();
    expect(socketProbeCount).toBe(2);
    expect(controller.getSnapshot().activeConnectionId).toBe(loopbackTcp.id);
    expect(controller.getSnapshot().client).toBe(tcpClient);
    await controller.stop();
  });

  it("connects via local IPC when loopback TCP rejects a password-protected daemon", async () => {
    useHostRuntimeClock();
    const loopbackTcp: HostConnection = {
      id: "direct:localhost:6767",
      type: "directTcp",
      endpoint: "localhost:6767",
    };
    const ownerSocket: HostConnection = {
      id: "socket:/run/user/1000/paseo/owner-password.sock",
      type: "directSocket",
      path: "/run/user/1000/paseo/owner-password.sock",
    };
    const host = makeHost({
      connections: [loopbackTcp],
      preferredConnectionId: loopbackTcp.id,
    });
    const clients: FakeDaemonClient[] = [];
    const controller = new HostRuntimeController({
      host,
      deps: {
        createClient: () => {
          const client = new FakeDaemonClient();
          clients.push(client);
          return client as unknown as DaemonClient;
        },
        connectToDaemon: async ({ host: probeHost, connection }) => {
          if (connection.id === loopbackTcp.id) {
            throw new DaemonAuthenticationError("password_required");
          }
          const client = makeConnectedProbeClient(0.5);
          clients.push(client);
          return {
            client: client as unknown as DaemonClient,
            serverId: probeHost.serverId,
            hostname: probeHost.label ?? null,
          };
        },
        getClientId: async () => "cid_password_ipc",
      },
    });

    await controller.start({ autoProbe: false });
    expect(controller.getSnapshot().helloRejection?.reason).toBe("password_required");
    expect(controller.getSnapshot().activeConnectionId).toBeNull();

    await controller.updateHost({
      ...host,
      connections: [loopbackTcp, ownerSocket],
      preferredConnectionId: ownerSocket.id,
    });

    expect(controller.getSnapshot().activeConnectionId).toBe(ownerSocket.id);
    expect(controller.getSnapshot().connectionStatus).toBe("online");
    expect(controller.getSnapshot().helloRejection).toBeNull();
    await controller.stop();
  });

  it("still applies RTT hysteresis to non-IPC network routes even when the other route is preferred", async () => {
    useHostRuntimeClock();
    const lan: HostConnection = {
      id: "direct:192.168.1.10:6767",
      type: "directTcp",
      endpoint: "192.168.1.10:6767",
    };
    const tailscale: HostConnection = {
      id: "direct:100.64.0.1:6767",
      type: "directTcp",
      endpoint: "100.64.0.1:6767",
    };
    const host = makeHost({
      connections: [lan, tailscale],
      preferredConnectionId: lan.id,
    });
    const clients: FakeDaemonClient[] = [];
    const latencies: Record<string, number | Error> = {
      [lan.id]: 10,
      [tailscale.id]: 15,
    };
    const controller = new HostRuntimeController({
      host,
      deps: makeDeps(latencies, clients),
    });

    const tailscaleInitial = makeConnectedProbeClient(15);
    tailscaleInitial.heartbeatReportsRtt(15);
    await controller.start({
      autoProbe: false,
      initialConnection: {
        connectionId: tailscale.id,
        existingClient: tailscaleInitial as unknown as DaemonClient,
      },
    });
    expect(controller.getSnapshot().activeConnectionId).toBe(tailscale.id);

    // A 5ms RTT win for LAN (even though LAN is preferredConnectionId) must NOT bypass hysteresis.
    for (let index = 0; index < 4; index += 1) {
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      await controller.runProbeCycleNow();
    }
    expect(controller.getSnapshot().activeConnectionId).toBe(tailscale.id);
    expect(controller.getSnapshot().client).toBe(tailscaleInitial);
    await controller.stop();
  });

  it("exposes one snapshot with active connection and status from same source", async () => {
    const host = makeHost();
    const clients: FakeDaemonClient[] = [];
    const latencies: Record<string, number | Error> = {
      "direct:lan:6767": 12,
      "relay:relay.paseo.sh:443": 65,
    };
    const controller = new HostRuntimeController({
      host,
      deps: makeDeps(latencies, clients),
    });

    const observed = new Array<ReturnType<typeof controller.getSnapshot>>();
    const unsubscribe = controller.subscribe(() => {
      observed.push(controller.getSnapshot());
    });

    await controller.start({ autoProbe: false });

    clients[0]?.setConnectionState({
      status: "disconnected",
      reason: "transport closed",
    });

    const latest = observed[observed.length - 1];
    expect(latest?.activeConnectionId).toBe("direct:lan:6767");
    expect(latest?.connectionStatus).toBe("error");
    expect(latest?.lastError).toBe("transport closed");
    unsubscribe();
  });

  it("keeps a host's first connection apart from its later reconnect attempts", async () => {
    const host = makeHost();
    const clients: FakeDaemonClient[] = [];
    const controller = new HostRuntimeController({
      host,
      deps: makeDeps({ "direct:lan:6767": 12, "relay:relay.paseo.sh:443": 65 }, clients),
    });
    expect(controller.getSnapshot().hasEverSettledConnection).toBe(false);

    await controller.start({ autoProbe: false });
    clients[0]?.setConnectionState({ status: "disconnected", reason: "transport closed" });
    clients[0]?.setConnectionState({ status: "connecting", attempt: 1 });

    expect(controller.getSnapshot()).toMatchObject({
      connectionStatus: "connecting",
      hasEverSettledConnection: true,
    });
  });

  it("ends a host's first connection when none of its connections answer", async () => {
    const deps = makeDeps({}, []);
    const controller = new HostRuntimeController({
      host: makeHost(),
      deps: {
        ...deps,
        connectToDaemon: async () => {
          throw new Error("connection refused");
        },
      },
    });

    await controller.start({ autoProbe: false });

    expect(controller.getSnapshot()).toMatchObject({
      activeConnectionId: null,
      hasEverSettledConnection: true,
    });
  });

  it("preserves transport disconnect reasons on the runtime snapshot", async () => {
    const host = makeHost({
      connections: [
        {
          id: "direct:lan:6767",
          type: "directTcp",
          endpoint: "lan:6767",
        },
      ],
    });
    const clients: FakeDaemonClient[] = [];
    const controller = new HostRuntimeController({
      host,
      deps: makeDeps(
        {
          "direct:lan:6767": 12,
        },
        clients,
      ),
    });

    await controller.start({ autoProbe: false });
    clients[0]?.setConnectionState({
      status: "disconnected",
      reason: "transport closed",
    });

    expect(controller.getSnapshot()).toMatchObject({
      connectionStatus: "error",
      lastError: "transport closed",
    });
  });

  it("does not emit legacy typed reason-code transition logs", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const host = makeHost({
        connections: [
          {
            id: "direct:lan:6767",
            type: "directTcp",
            endpoint: "lan:6767",
          },
        ],
      });
      const clients: FakeDaemonClient[] = [];
      const controller = new HostRuntimeController({
        host,
        deps: makeDeps(
          {
            "direct:lan:6767": 12,
          },
          clients,
        ),
      });

      await controller.start({ autoProbe: false });
      clients[0]?.setConnectionState({
        status: "disconnected",
        reason: "transport closed",
      });

      const transitionPayloads = infoSpy.mock.calls
        .filter((call) => call[0] === "[HostRuntimeTransition]")
        .map((call) => call[1] as { reasonCode?: string | null });
      const lastTransition = transitionPayloads[transitionPayloads.length - 1] ?? null;

      expect(lastTransition?.reasonCode).toBeUndefined();
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("marks directory loading on first connection before any directory sync succeeds", async () => {
    const host = makeHost();
    const clients: FakeDaemonClient[] = [];
    const latencies: Record<string, number | Error> = {
      "direct:lan:6767": 12,
      "relay:relay.paseo.sh:443": 65,
    };
    const controller = new HostRuntimeController({
      host,
      deps: makeDeps(latencies, clients),
    });

    await controller.start({ autoProbe: false });

    const snapshot = controller.getSnapshot();
    expect(snapshot.connectionStatus).toBe("online");
    expect(snapshot.hasEverLoadedAgentDirectory).toBe(false);
    expect(snapshot.agentDirectoryStatus).toBe("initial_loading");
  });

  it("keeps directory ready through reconnects after the first successful directory load", async () => {
    const host = makeHost();
    const clients: FakeDaemonClient[] = [];
    const latencies: Record<string, number | Error> = {
      "direct:lan:6767": 12,
      "relay:relay.paseo.sh:443": 65,
    };
    const controller = new HostRuntimeController({
      host,
      deps: makeDeps(latencies, clients),
    });

    await controller.start({ autoProbe: false });
    const firstEpoch = controller.getSnapshot().connectionEpoch;
    controller.markAgentDirectorySyncReady();
    expect(controller.getSnapshot().agentDirectoryStatus).toBe("ready");
    expect(controller.getSnapshot().hasEverLoadedAgentDirectory).toBe(true);

    clients[0]?.setConnectionState({
      status: "disconnected",
      reason: "client_closed",
    });
    expect(controller.getSnapshot().connectionStatus).toBe("offline");
    expect(controller.getSnapshot().agentDirectoryStatus).toBe("ready");

    clients[0]?.setConnectionState({ status: "connected" });
    expect(controller.getSnapshot().connectionStatus).toBe("online");
    expect(controller.getSnapshot().agentDirectoryStatus).toBe("ready");
    expect(controller.getSnapshot().connectionEpoch).toBe(firstEpoch + 1);
  });

  it("stores directory sync errors as non-blocking after a successful directory load", async () => {
    const host = makeHost();
    const clients: FakeDaemonClient[] = [];
    const latencies: Record<string, number | Error> = {
      "direct:lan:6767": 12,
      "relay:relay.paseo.sh:443": 65,
    };
    const controller = new HostRuntimeController({
      host,
      deps: makeDeps(latencies, clients),
    });

    await controller.start({ autoProbe: false });
    controller.markAgentDirectorySyncReady();
    controller.markAgentDirectorySyncError("bootstrap failed");

    const snapshot = controller.getSnapshot();
    expect(snapshot.agentDirectoryStatus).toBe("error_after_ready");
    expect(snapshot.agentDirectoryError).toBe("bootstrap failed");
    expect(snapshot.hasEverLoadedAgentDirectory).toBe(true);
  });

  it("keeps online snapshots coupled to a live client reference", async () => {
    const host = makeHost();
    const clients: FakeDaemonClient[] = [];
    const latencies: Record<string, number | Error> = {
      "direct:lan:6767": 12,
      "relay:relay.paseo.sh:443": 65,
    };
    const controller = new HostRuntimeController({
      host,
      deps: makeDeps(latencies, clients),
    });

    const observed = new Array<ReturnType<typeof controller.getSnapshot>>();
    const unsubscribe = controller.subscribe(() => {
      observed.push(controller.getSnapshot());
    });

    await controller.start({ autoProbe: false });

    for (const snapshot of observed) {
      if (snapshot.connectionStatus === "online") {
        expect(snapshot.client).toBeTruthy();
      }
    }
    expect(controller.getSnapshot().connectionStatus).toBe("online");
    expect(controller.getSnapshot().client).toBeTruthy();
    unsubscribe();
  });

  it("ignores stale switch failures after a newer connection is already online", async () => {
    const host = makeHost({
      connections: [
        {
          id: "direct:lan:6767",
          type: "directTcp",
          endpoint: "lan:6767",
        },
        {
          id: "relay:relay.paseo.sh:443",
          type: "relay",
          relayEndpoint: "relay.paseo.sh:443",
          daemonPublicKeyB64: "pk_test",
        },
      ],
    });
    const firstConnectGate = createDeferred<void>();
    const createdClients: FakeDaemonClient[] = [];
    const deps: HostRuntimeControllerDeps = {
      createClient: ({ connection }) => {
        const client = new FakeDaemonClient();
        if (connection.id === "direct:lan:6767") {
          client.connect = async () => {
            client.connectCalls += 1;
            await firstConnectGate.promise;
            throw new Error("stale direct connect failed");
          };
        }
        createdClients.push(client);
        return client as unknown as DaemonClient;
      },
      connectToDaemon: async ({ host: hostProfile }) => ({
        client: makeConnectedProbeClient(10) as unknown as DaemonClient,
        serverId: hostProfile.serverId,
        hostname: hostProfile.label ?? null,
      }),
      getClientId: async () => "cid_test_runtime",
    };
    const controller = new HostRuntimeController({
      host,
      deps,
    });

    const waitUntil = async (predicate: () => boolean, timeoutMs = 200): Promise<void> => {
      const timeoutAt = Date.now() + timeoutMs;
      while (!predicate()) {
        if (Date.now() >= timeoutAt) {
          throw new Error("timed out waiting for predicate");
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    };

    const switchDirect = controller.activateConnection({ connectionId: "direct:lan:6767" });
    await waitUntil(() => {
      const snapshot = controller.getSnapshot();
      return (
        createdClients.length === 1 &&
        snapshot.activeConnectionId === "direct:lan:6767" &&
        snapshot.connectionStatus === "connecting"
      );
    });

    const switchRelay = controller.activateConnection({
      connectionId: "relay:relay.paseo.sh:443",
    });
    await waitUntil(() => {
      const snapshot = controller.getSnapshot();
      return (
        snapshot.activeConnectionId === "relay:relay.paseo.sh:443" &&
        snapshot.connectionStatus === "online"
      );
    });

    firstConnectGate.resolve();
    await Promise.allSettled([switchDirect, switchRelay]);

    const snapshot = controller.getSnapshot();
    expect(snapshot.activeConnectionId).toBe("relay:relay.paseo.sh:443");
    expect(snapshot.connectionStatus).toBe("online");
    expect(snapshot.lastError).toBeNull();
    expect(createdClients).toHaveLength(2);
    expect(createdClients[0]?.isDisposed()).toBe(true);
  });

  it("coalesces overlapping probe cycles instead of invalidating the in-flight result", async () => {
    const host = makeHost({
      connections: [
        {
          id: "direct:lan:6767",
          type: "directTcp",
          endpoint: "lan:6767",
        },
      ],
    });
    const slowProbe = createDeferred<number>();
    let probeCalls = 0;

    const controller = new HostRuntimeController({
      host,
      deps: {
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async ({ host: hostProfile }) => {
          probeCalls += 1;
          const client = new FakeDaemonClient();
          client.connectCalls = 1;
          client.setConnectionState({ status: "connected" });
          client.ping = async () => {
            if (probeCalls === 1) {
              return { rttMs: await slowProbe.promise };
            }
            throw new Error("unexpected probe call");
          };
          return {
            client: client as unknown as DaemonClient,
            serverId: hostProfile.serverId,
            hostname: hostProfile.label ?? null,
          };
        },
        getClientId: async () => "cid_test_runtime",
      },
    });

    const first = controller.runProbeCycleNow();
    const second = controller.runProbeCycleNow();
    expect(probeCalls).toBe(1);

    slowProbe.resolve(900);
    await Promise.all([first, second]);
    const probeAfterCycle = controller.getSnapshot().probeByConnectionId.get("direct:lan:6767");
    expect(probeAfterCycle).toEqual({
      status: "available",
      latencyMs: 900,
    });
  });

  it("wakes an active routed client before an unrelated direct probe settles", async () => {
    useHostRuntimeClock();
    const route: HostConnection = {
      id: "via:srv_parent",
      type: "routed",
      originServerId: "srv_parent",
    };
    const host = makeHost({ connections: [route] });
    const client = makeConnectedProbeClient(5);
    const directProbeStarted = createDeferred<void>();
    const directProbe = createDeferred<void>();
    let directProbeCalls = 0;
    const controller = new HostRuntimeController({
      host,
      deps: {
        getClientId: async () => "blocked-direct-probe",
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async ({ connection }) => {
          if (connection.type === "directTcp") {
            directProbeCalls += 1;
            directProbeStarted.resolve();
            await directProbe.promise;
            throw new Error("Direct connection unavailable");
          }
          return {
            client: client as unknown as DaemonClient,
            serverId: host.serverId,
            hostname: host.label,
          };
        },
      },
    });
    await controller.start({ autoProbe: false });
    client.setConnectionState({
      status: "disconnected",
      reason: "origin offline",
      nextRetryAt: new Date(Date.now() + 12000).toISOString(),
    });
    const probing = controller.updateHost({
      ...host,
      connections: [
        route,
        { id: "direct:unreachable", type: "directTcp", endpoint: "unreachable:6767" },
      ],
    });
    await directProbeStarted.promise;
    const recovering = controller.reconnectVia("srv_parent");
    try {
      expect(client.ensureConnectedCalls).toBe(1);
      expect(controller.getSnapshot().connectionStatus).toBe("online");
      expect(directProbeCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(client.ensureConnectedCalls).toBe(1);
      expect(directProbeCalls).toBe(1);
    } finally {
      directProbe.resolve();
      await Promise.all([probing, recovering]);
      await controller.stop();
    }
    expect(directProbeCalls).toBe(1);
  });

  it("keeps active client generation stable during background probe cycles", async () => {
    useHostRuntimeClock();
    const host = makeHost({
      connections: [
        {
          id: "direct:lan:6767",
          type: "directTcp",
          endpoint: "lan:6767",
        },
      ],
    });
    const createdClients: FakeDaemonClient[] = [];

    const controller = new HostRuntimeController({
      host,
      deps: {
        createClient: () => {
          const client = new FakeDaemonClient();
          createdClients.push(client);
          return client as unknown as DaemonClient;
        },
        connectToDaemon: async ({ host: hostProfile }) => {
          const client = makeConnectedProbeClient(10);
          return {
            client: client as unknown as DaemonClient,
            serverId: hostProfile.serverId,
            hostname: hostProfile.label ?? null,
          };
        },
        getClientId: async () => "cid_test_runtime",
      },
    });

    await controller.start({ autoProbe: false });
    const activeClientBeforeProbes = controller.getSnapshot().client;
    const generationBeforeProbes = controller.getSnapshot().clientGeneration;

    await vi.advanceTimersByTimeAsync(10_000);
    await controller.runProbeCycleNow();
    expect(controller.getSnapshot().client).toBe(activeClientBeforeProbes);
    expect(controller.getSnapshot().clientGeneration).toBe(generationBeforeProbes);
    expect(createdClients).toHaveLength(0);
  });
});

const REGISTRY_KEY = "@paseo:daemon-registry";
const futureConnection = { id: "future:1", type: "futureKind", address: "future.example.com" };
const directA: HostConnection = {
  id: "direct:lan-a:6767",
  type: "directTcp",
  endpoint: "lan-a:6767",
};
const directB: HostConnection = {
  id: "direct:lan-b:6767",
  type: "directTcp",
  endpoint: "lan-b:6767",
};
// What a build with a connection kind this one doesn't know leaves behind: an extra connection
// on a host this build can reach, and a host reached only through it.
const storedWithUnreadableEntries = [
  {
    ...makeHost({ serverId: "srv_a", password: "secret-a" }),
    connections: [futureConnection, directA],
  },
  makeHost({ serverId: "srv_b", password: "secret-b", connections: [directB] }),
  { serverId: "srv_future", label: "future host", connections: [futureConnection] },
];

async function bootWithRegistry(registry: string): Promise<{
  store: HostRuntimeStore;
  storage: HostRuntimeStorage;
}> {
  const storage = createMemoryHostRuntimeStorage({
    [REGISTRY_KEY]: registry,
    "@paseo:e2e": "1",
  });
  const store = new HostRuntimeStore({
    storage,
    deps: {
      createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
      connectToDaemon: async ({ host }) => ({
        client: makeConnectedProbeClient(5) as unknown as DaemonClient,
        serverId: host.serverId,
        hostname: host.label ?? null,
      }),
      getClientId: async () => "cid_test_runtime",
    },
    revokePushNotifications: async () => undefined,
  });
  await store.boot();
  return { store, storage };
}

async function readRegistry(storage: HostRuntimeStorage): Promise<unknown> {
  const raw = await storage.getItem(REGISTRY_KEY);
  return raw === null ? null : JSON.parse(raw);
}

describe("HostRuntimeStore", () => {
  it("switches a saved host manually, restores the selection, and resumes automatic failover", async () => {
    const host = makeHost({ connections: [directA, directB, relayAlternate] });
    const storage = createMemoryHostRuntimeStorage({
      [REGISTRY_KEY]: JSON.stringify([host]),
      "@paseo:e2e": "1",
    });
    const probes: string[] = [];
    const unreachable = new Set([directB.id, relayAlternate.id]);
    const replacement = new FakeDaemonClient();
    const opened = createDeferred<void>();
    const admission = createDeferred<void>();
    vi.spyOn(replacement, "connect").mockImplementationOnce(async () => {
      opened.resolve();
      await admission.promise;
      replacement.setConnectionState({ status: "connected" });
    });
    const makeStore = () =>
      new HostRuntimeStore({
        storage,
        deps: {
          createClient: ({ connection }) => {
            if (connection.id === directB.id) return replacement as unknown as DaemonClient;
            return new FakeDaemonClient() as unknown as DaemonClient;
          },
          connectToDaemon: async ({ connection }) => {
            probes.push(connection.id);
            if (unreachable.has(connection.id)) throw new Error("Route unavailable");
            return {
              client: makeConnectedProbeClient(5) as unknown as DaemonClient,
              serverId: host.serverId,
              hostname: host.label,
            };
          },
          getClientId: async () => "cid_test_runtime",
        },
      });
    const store = makeStore();
    const restored = makeStore();
    try {
      await store.boot();
      await store.runProbeCycleNow(host.serverId);
      const automaticProfile = store.getHosts()[0];
      expect(automaticProfile?.manualConnectionId).toBeUndefined();
      const oldClient = store.getClient(host.serverId);
      expect(store.getSnapshot(host.serverId)?.activeConnectionId).toBe(directA.id);

      const selecting = store.setHostConnectionSelection(host.serverId, directB.id);
      await opened.promise;
      expect(store.getClient(host.serverId)).toBe(oldClient);
      expect(store.getHosts()[0]?.manualConnectionId).toBeUndefined();
      admission.resolve();
      await selecting;
      expect(store.getSnapshot(host.serverId)).toMatchObject({
        activeConnectionId: directB.id,
        connectionStatus: "online",
        client: replacement,
      });
      expect(store.getHosts()[0]?.manualConnectionId).toBe(directB.id);
      await store.renameHost(host.serverId, "Renamed host");
      expect(await readRegistry(storage)).toEqual([
        { ...automaticProfile, label: "Renamed host", updatedAt: expect.any(String) },
      ]);
      store.syncHosts([]);

      probes.length = 0;
      await restored.boot();
      await restored.runProbeCycleNow(host.serverId);
      expect(restored.getHosts()[0]?.manualConnectionId).toBe(directB.id);
      expect(restored.getSnapshot(host.serverId)?.connectionStatus).not.toBe("online");
      expect(probes).toEqual([directB.id]);

      await restored.setHostConnectionSelection(host.serverId, null);
      await restored.runProbeCycleNow(host.serverId);
      expect(restored.getHosts()[0]?.manualConnectionId).toBeUndefined();
      expect(restored.getSnapshot(host.serverId)?.activeConnectionId).toBe(directA.id);

      await restored.setHostConnectionSelection(host.serverId, directA.id);
      unreachable.delete(relayAlternate.id);
      await restored.removeConnection(host.serverId, directA.id);
      expect(restored.getHosts()[0]?.manualConnectionId).toBeUndefined();
      await vi.waitFor(() =>
        expect(restored.getSnapshot(host.serverId)?.activeConnectionId).toBe(relayAlternate.id),
      );
    } finally {
      admission.resolve();
      store.syncHosts([]);
      restored.syncHosts([]);
    }
  });

  it.each(["network", "identity", "storage"] as const)(
    "keeps the active connection if a manual selection fails at %s",
    async (failure) => {
      const host = makeHost({ connections: [directA, directB] });
      const storage = createMemoryHostRuntimeStorage({
        [REGISTRY_KEY]: JSON.stringify([host]),
        "@paseo:e2e": "1",
      });
      const replacement = new FakeDaemonClient();
      const close = vi.spyOn(replacement, "close");
      const message = {
        network: "Route unavailable",
        identity: "This connection did not reach the saved host.",
        storage: "Failed to save selection",
      }[failure];
      if (failure === "network") {
        vi.spyOn(replacement, "connect").mockRejectedValueOnce(new Error(message));
      }
      if (failure === "identity") {
        const info = replacement.getLastServerInfoMessage()!;
        vi.spyOn(replacement, "getLastServerInfoMessage").mockReturnValueOnce({
          ...info,
          serverId: "srv_other",
        });
      }
      if (failure === "storage") {
        vi.spyOn(storage, "setItem").mockRejectedValueOnce(new Error(message));
      }
      const store = new HostRuntimeStore({
        storage,
        deps: {
          createClient: () => replacement as unknown as DaemonClient,
          connectToDaemon: async ({ connection }) => {
            if (connection.id === directB.id) throw new Error("Route unavailable");
            return {
              client: makeConnectedProbeClient(5) as unknown as DaemonClient,
              serverId: host.serverId,
              hostname: host.label,
            };
          },
          getClientId: async () => "cid_test_runtime",
        },
      });
      try {
        await store.boot();
        await store.runProbeCycleNow(host.serverId);
        const oldClient = store.getClient(host.serverId);
        await expect(store.setHostConnectionSelection(host.serverId, directB.id)).rejects.toThrow(
          message,
        );
        expect(close).toHaveBeenCalledOnce();
        expect(store.getClient(host.serverId)).toBe(oldClient);
        expect(store.getSnapshot(host.serverId)?.connectionStatus).toBe("online");
        expect(store.getHosts()[0]?.manualConnectionId).toBeUndefined();
      } finally {
        store.syncHosts([]);
      }
    },
  );

  function gatewayRecoveryFixture() {
    const parent = new FakeDaemonClient();
    parent.connectedHosts = true;
    parent.hostDirectory = Promise.resolve({
      self: { serverId: "srv_parent", label: "parent" },
      hosts: ["srv_child", "srv_healthy"].map((serverId) => ({
        registrationId: `reg_${serverId}`,
        serverId,
        label: serverId,
        source: { id: "user", key: serverId },
        metadata: {},
        enabled: true,
        status: "online" as const,
        targetDescription: "relay",
        lastOnlineAt: null,
        nextRetryAt: null,
        error: null,
      })),
    });
    const parentReady = createDeferred<void>();
    const child = makeConnectedProbeClient(5);
    const healthy = makeConnectedProbeClient(5);
    const unrelated = makeConnectedProbeClient(5);
    const attempts = new Map<string, number>();
    const hosts = [
      makeHost({
        serverId: "srv_parent",
        connections: [
          {
            id: "relay:parent",
            type: "relay",
            relayEndpoint: "relay.paseo.sh:443",
            daemonPublicKeyB64: "pk_parent",
          },
        ],
      }),
      ...["srv_child", "srv_healthy"].map((serverId) =>
        makeHost({
          serverId,
          connections: [
            {
              id: "via:srv_parent",
              type: "routed" as const,
              originServerId: "srv_parent",
            },
          ],
        }),
      ),
      makeHost({
        serverId: "srv_unrelated",
        connections: [
          {
            id: "direct:unrelated:6767",
            type: "directTcp",
            endpoint: "unrelated:6767",
          },
        ],
      }),
    ];
    const store = new HostRuntimeStore({
      storage: createMemoryHostRuntimeStorage({
        "@paseo:e2e": "1",
        "@paseo:daemon-registry": JSON.stringify(hosts),
      }),
      deps: {
        getClientId: async () => "gateway-recovery",
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async ({ host, connection }) => {
          attempts.set(host.serverId, (attempts.get(host.serverId) ?? 0) + 1);
          let client: FakeDaemonClient;
          if (host.serverId === "srv_parent") {
            await parentReady.promise;
            parent.setConnectionState({ status: "connected" });
            client = parent;
          } else if (connection.type === "routed") {
            if (!parent.isConnected) throw new Error("Origin host srv_parent is unavailable");
            client = host.serverId === "srv_child" ? child : healthy;
          } else {
            client = unrelated;
          }
          return {
            client: client as unknown as DaemonClient,
            serverId: host.serverId,
            hostname: host.label,
          };
        },
      },
    });
    return { store, parent, parentReady, child, healthy, unrelated, attempts };
  }

  it("retries saved child routes immediately when their relay gateway first connects", async () => {
    useHostRuntimeClock();
    const { store, parentReady, attempts } = gatewayRecoveryFixture();
    try {
      await store.boot();
      await vi.advanceTimersByTimeAsync(100);
      expect(attempts.get("srv_child")).toBe(1);
      expect(store.getSnapshot("srv_child")?.connectionStatus).not.toBe("online");
      parentReady.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(store.getSnapshot("srv_parent")?.connectionStatus).toBe("online");
      expect(store.getSnapshot("srv_child")?.connectionStatus).toBe("online");
      expect(store.getSnapshot("srv_healthy")?.connectionStatus).toBe("online");
      expect(attempts.get("srv_child")).toBe(2);
      expect(attempts.get("srv_healthy")).toBe(2);
      expect(attempts.get("srv_unrelated")).toBe(1);
    } finally {
      store.syncHosts([]);
    }
  });

  it("wakes disconnected routed clients on gateway recovery without disturbing healthy hosts", async () => {
    useHostRuntimeClock();
    const { store, parent, parentReady, child, healthy, unrelated } = gatewayRecoveryFixture();
    try {
      parentReady.resolve();
      await store.boot();
      await vi.advanceTimersByTimeAsync(2000);
      expect(store.getSnapshot("srv_child")?.connectionStatus).toBe("online");
      parent.setConnectionState({ status: "disconnected", reason: "relay lost" });
      child.setConnectionState({
        status: "disconnected",
        reason: "origin offline",
        nextRetryAt: new Date(Date.now() + 12000).toISOString(),
      });
      parent.setConnectionState({ status: "connected" });
      await vi.advanceTimersByTimeAsync(0);
      expect(child.ensureConnectedCalls).toBe(1);
      expect(store.getSnapshot("srv_child")?.connectionStatus).toBe("online");
      expect(healthy.ensureConnectedCalls).toBe(0);
      expect(unrelated.ensureConnectedCalls).toBe(0);
      parent.setConnectionState({ status: "connected" });
      await vi.advanceTimersByTimeAsync(0);
      expect(child.ensureConnectedCalls).toBe(1);
    } finally {
      store.syncHosts([]);
    }
  });

  it.each([false, true])(
    "keeps B and C distinct with routed and direct candidates (B direct first: %s)",
    async (directFirst) => {
      const directory = new Deferred<HostDirectory>();
      const origin = new FakeDaemonClient();
      origin.setConnectionState({ status: "connected" });
      origin.connectedHosts = true;
      origin.hostDirectory = directory.promise;
      const store = new HostRuntimeStore({
        storage: createMemoryHostRuntimeStorage(),
        deps: {
          createClient: ({ host }) =>
            (host.serverId === "srv_a"
              ? origin
              : new FakeDaemonClient()) as unknown as DaemonClient,
          connectToDaemon: async ({ host }) => ({
            client: (host.serverId === "srv_a"
              ? origin
              : makeConnectedProbeClient(5)) as unknown as DaemonClient,
            serverId: host.serverId,
            hostname: host.label,
          }),
          getClientId: async () => "cid_fleet_candidates",
        },
      });
      const addDirectB = () =>
        store.upsertDirectConnection({
          serverId: "srv_b",
          endpoint: "b:6767",
          label: "My B",
        });
      try {
        if (directFirst) await addDirectB();
        await store.upsertDirectConnection({
          serverId: "srv_c",
          endpoint: "c:6767",
          label: "My C",
        });
        await store.upsertDirectConnection({ serverId: "srv_a", endpoint: "a:6767" });
        await waitForHostOnline(store, "srv_a");
        directory.resolve({
          self: { serverId: "srv_a", label: "A" },
          hosts: ["b", "c"].map((target) => ({
            registrationId: `reg_${target}`,
            serverId: `srv_${target}`,
            label: `Fleet ${target.toUpperCase()}`,
            source: { id: "user", key: target },
            metadata: {},
            enabled: true,
            status: "online" as const,
            targetDescription: `${target}:6767`,
            lastOnlineAt: null,
            nextRetryAt: null,
            error: null,
          })),
        });
        await vi.waitFor(() =>
          expect(store.getHosts()).toContainEqual(
            expect.objectContaining({
              serverId: "srv_b",
              connections: expect.arrayContaining([
                { id: "via:srv_a", type: "routed", originServerId: "srv_a" },
              ]),
            }),
          ),
        );
        await waitForHostOnline(store, "srv_b");
        if (!directFirst) await addDirectB();
        const targets = store.getHosts().filter((host) => host.serverId === "srv_b");
        expect(targets).toHaveLength(1);
        expect(targets[0]?.connections).toEqual(
          expect.arrayContaining([
            { id: "via:srv_a", type: "routed", originServerId: "srv_a" },
            { id: "direct:b:6767", type: "directTcp", endpoint: "b:6767", useTls: false },
          ]),
        );
        expect(targets[0]?.connections).toHaveLength(2);
        expect(targets[0]?.label).toBe(directFirst ? "My B" : "Fleet B");
        expect(store.getSnapshot("srv_b")?.connectionStatus).toBe("online");
        expect(store.getHosts()).toHaveLength(3);
        const targetC = store.getHosts().find((host) => host.serverId === "srv_c");
        expect(targetC).toMatchObject({
          serverId: "srv_c",
          label: "My C",
          connections: [
            { id: "direct:c:6767", type: "directTcp", endpoint: "c:6767", useTls: false },
            { id: "via:srv_a", type: "routed", originServerId: "srv_a" },
          ],
        });
        await waitForHostOnline(store, "srv_c");
        expect(store.getSnapshot("srv_c")?.connectionStatus).toBe("online");
      } finally {
        store.syncHosts([]);
      }
    },
  );

  it.each([
    {
      reachedDirectly: true,
      title: "discovers hosts through a host reached directly that also has a Via connection",
    },
    {
      reachedDirectly: false,
      title: "does not discover hosts through a host reached only through another host",
    },
  ])("$title", async ({ reachedDirectly }) => {
    const origin = new FakeDaemonClient();
    origin.setConnectionState({ status: "connected" });
    origin.connectedHosts = true;
    origin.hostDirectory = Promise.resolve({
      self: { serverId: "srv_a", label: "A" },
      hosts: [
        {
          registrationId: "reg_b",
          serverId: "srv_b",
          label: "B",
          source: { id: "user", key: "b" },
          metadata: {},
          enabled: true,
          status: "online" as const,
          targetDescription: "b:6767",
          lastOnlineAt: null,
          nextRetryAt: null,
          error: null,
        },
      ],
    });
    const hosts = [
      makeHost({
        serverId: "srv_a",
        connections: [
          ...(reachedDirectly
            ? [{ id: "direct:a:6767", type: "directTcp" as const, endpoint: "a:6767" }]
            : []),
          { id: "via:srv_b", type: "routed" as const, originServerId: "srv_b" },
        ],
      }),
      makeHost({
        serverId: "srv_b",
        connections: [{ id: "direct:b:6767", type: "directTcp", endpoint: "b:6767" }],
      }),
    ];
    const store = new HostRuntimeStore({
      storage: createMemoryHostRuntimeStorage({
        "@paseo:e2e": "1",
        "@paseo:daemon-registry": JSON.stringify(hosts),
      }),
      deps: {
        getClientId: async () => "cid_via_and_direct",
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async ({ host }) => ({
          client: (host.serverId === "srv_a"
            ? origin
            : makeConnectedProbeClient(5)) as unknown as DaemonClient,
          serverId: host.serverId,
          hostname: host.label,
        }),
      },
    });
    try {
      await store.boot();
      await waitForHostOnline(store, "srv_a");
      expect(store.getSnapshot("srv_a")?.activeConnection?.type).toBe(
        reachedDirectly ? "directTcp" : "routed",
      );
      const viaA = { id: "via:srv_a", type: "routed", originServerId: "srv_a" };
      const connectionsOfB = () =>
        store.getHosts().find((host) => host.serverId === "srv_b")?.connections;
      if (reachedDirectly) {
        await vi.waitFor(() => expect(connectionsOfB()).toContainEqual(viaA));
      } else {
        await origin.hostDirectory;
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(connectionsOfB()).not.toContainEqual(viaA);
      }
    } finally {
      store.syncHosts([]);
    }
  });

  it.each(["active", "inactive", "background"] as const)(
    "keeps reconnect enabled through inactive/background and resumes immediately (mounted %s)",
    async (currentState) => {
      const relay = (suffix: string): HostConnection => ({
        id: `relay:relay-${suffix}.paseo.sh:443`,
        type: "relay",
        relayEndpoint: `relay-${suffix}.paseo.sh:443`,
        daemonPublicKeyB64: `pk_${suffix}`,
      });
      const hostAConnection = relay("a");
      const hostBConnection = relay("b");
      const hostA = makeHost({
        serverId: "srv_a",
        connections: [hostAConnection],
        preferredConnectionId: hostAConnection.id,
      });
      const hostB = makeHost({
        serverId: "srv_b",
        connections: [hostBConnection],
        preferredConnectionId: hostBConnection.id,
      });
      const clientA = new FakeDaemonClient();
      const clientB = new FakeDaemonClient();
      clientA.setConnectionState({ status: "connected" });
      clientB.setConnectionState({ status: "connected" });
      const store = new HostRuntimeStore({
        storage: createMemoryHostRuntimeStorage(),
        deps: {
          createClient: () => {
            throw new Error("initial clients are supplied");
          },
          connectToDaemon: async () => {
            throw new Error("single-connection hosts reuse their active clients");
          },
          getClientId: async () => "cid_test_runtime",
        },
      });

      let changeAppState: (state: AppStateStatus) => void = () => {
        throw new Error("AppState listener not registered");
      };
      const unbind = bindHostRuntimeAppState(store, {
        currentState,
        addEventListener: (_event, listener) => {
          changeAppState = listener;
          return { remove: () => {} };
        },
      });
      store.syncHosts([hostA, hostB], {
        initialConnectionByServerId: new Map([
          [
            hostA.serverId,
            {
              connectionId: hostAConnection.id,
              existingClient: clientA as unknown as DaemonClient,
            },
          ],
          [
            hostB.serverId,
            {
              connectionId: hostBConnection.id,
              existingClient: clientB as unknown as DaemonClient,
            },
          ],
        ]),
      });
      await waitForHostOnline(store, hostA.serverId);
      await waitForHostOnline(store, hostB.serverId);
      expect(clientA.reconnectEnabledChanges.at(-1)).toBe(true);
      expect(clientB.reconnectEnabledChanges.at(-1)).toBe(true);
      changeAppState("inactive");
      expect(clientA.reconnectEnabledChanges.at(-1)).toBe(true);
      expect(clientB.reconnectEnabledChanges.at(-1)).toBe(true);
      changeAppState("background");
      expect(clientA.reconnectEnabledChanges.at(-1)).toBe(true);
      expect(clientB.reconnectEnabledChanges.at(-1)).toBe(true);
      expect(clientA.getConnectionState()).toEqual({ status: "connected" });
      expect(clientB.getConnectionState()).toEqual({ status: "connected" });
      expect(clientA.ensureConnectedCalls).toBe(0);
      expect(clientB.ensureConnectedCalls).toBe(0);
      clientA.setConnectionState({ status: "disconnected", reason: "backgrounded" });
      clientB.setConnectionState({ status: "disconnected", reason: "backgrounded" });

      changeAppState("active");
      expect(clientA.reconnectEnabledChanges.at(-1)).toBe(true);
      expect(clientB.reconnectEnabledChanges.at(-1)).toBe(true);
      expect(clientA.ensureConnectedCalls).toBe(1);
      expect(clientA.connectionVerifications).toBe(1);
      expect(clientB.connectionVerifications).toBe(1);
      expect(clientB.ensureConnectedCalls).toBe(1);
      expect(store.getSnapshot(hostA.serverId)?.connectionStatus).toBe("online");
      expect(store.getSnapshot(hostB.serverId)?.connectionStatus).toBe("online");

      unbind();
      store.syncHosts([]);
    },
  );

  it("recovers disconnected, connected, and unconnected hosts on network recovery without clearing refusals", async () => {
    const disconnectedHost = makeHost({
      serverId: "srv_disconnected",
      connections: [{ id: "direct:disconnected:6767", type: "directTcp", endpoint: "d:6767" }],
    });
    const connectedHost = makeHost({
      serverId: "srv_connected",
      connections: [{ id: "direct:connected:6767", type: "directTcp", endpoint: "c:6767" }],
    });
    const offlineHost = makeHost({
      serverId: "srv_offline",
      connections: [{ id: "direct:offline:6767", type: "directTcp", endpoint: "o:6767" }],
    });
    const refusedHost = makeHost({
      serverId: "srv_refused",
      connections: [{ id: "direct:refused:6767", type: "directTcp", endpoint: "r:6767" }],
    });

    const disconnectedClient = new FakeDaemonClient();
    const connectedClient = new FakeDaemonClient();
    disconnectedClient.setConnectionState({ status: "connected" });
    connectedClient.setConnectionState({ status: "connected" });

    let offlineProbeAttempts = 0;
    let refusedProbeAttempts = 0;
    let offlineShouldSucceed = false;

    const store = new HostRuntimeStore({
      storage: createMemoryHostRuntimeStorage(),
      deps: {
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async ({ host, connection }) => {
          if (host.serverId === offlineHost.serverId) {
            offlineProbeAttempts += 1;
            if (!offlineShouldSucceed) {
              throw new Error("Network unreachable");
            }
            const client = makeConnectedProbeClient(4);
            return {
              client: client as unknown as DaemonClient,
              serverId: host.serverId,
              hostname: host.label ?? null,
            };
          }
          if (host.serverId === refusedHost.serverId) {
            refusedProbeAttempts += 1;
            throw new DaemonAuthenticationError("password_required");
          }
          throw new Error(`Unexpected probe for ${host.serverId}:${connection.id}`);
        },
        getClientId: async () => "cid_network_recovery",
      },
    });

    let emitRecovery: (() => void) | undefined;
    const unbind = bindHostRuntimeNetworkRecovery(store, (onRecovery) => {
      emitRecovery = onRecovery;
      return () => {};
    });

    try {
      store.syncHosts([disconnectedHost, connectedHost, offlineHost, refusedHost], {
        initialConnectionByServerId: new Map([
          [
            disconnectedHost.serverId,
            {
              connectionId: disconnectedHost.connections[0]!.id,
              existingClient: disconnectedClient as unknown as DaemonClient,
            },
          ],
          [
            connectedHost.serverId,
            {
              connectionId: connectedHost.connections[0]!.id,
              existingClient: connectedClient as unknown as DaemonClient,
            },
          ],
        ]),
      });

      await waitForHostOnline(store, disconnectedHost.serverId);
      await waitForHostOnline(store, connectedHost.serverId);
      await vi.waitFor(() => {
        expect(offlineProbeAttempts).toBe(1);
        expect(store.getSnapshot(refusedHost.serverId)?.helloRejection?.reason).toBe(
          "password_required",
        );
      });
      expect(refusedProbeAttempts).toBe(1);
      const rejectionEpisodeBefore = store.getSnapshot(refusedHost.serverId)?.helloRejectionEpisode;

      // Put disconnectedHost into backed-off disconnected state; keep connectedHost online.
      disconnectedClient.setConnectionState({
        status: "disconnected",
        reason: "vpn switch",
        nextRetryAt: new Date(Date.now() + 30_000).toISOString(),
      });
      offlineShouldSucceed = true;

      emitRecovery?.();

      // Disconnected host wakes immediately with verify: true.
      expect(disconnectedClient.ensureConnectedCalls).toBe(1);
      expect(disconnectedClient.connectionVerifications).toBe(1);
      // Connected host runs safe verify: true without dropping its healthy connection.
      expect(connectedClient.ensureConnectedCalls).toBe(1);
      expect(connectedClient.connectionVerifications).toBe(1);
      expect(store.getSnapshot(connectedHost.serverId)?.connectionStatus).toBe("online");

      // Unconnected non-refused host re-probes immediately (bypassing backoff interval).
      await vi.waitFor(() => {
        expect(offlineProbeAttempts).toBe(2);
        expect(store.getSnapshot(offlineHost.serverId)?.connectionStatus).toBe("online");
      });

      // Refused host keeps its refusal state and helloRejection untouched without re-probing.
      expect(refusedProbeAttempts).toBe(1);
      expect(store.getSnapshot(refusedHost.serverId)?.helloRejection?.reason).toBe(
        "password_required",
      );
      expect(store.getSnapshot(refusedHost.serverId)?.helloRejectionEpisode).toBe(
        rejectionEpisodeBefore,
      );
    } finally {
      unbind();
      store.syncHosts([]);
    }
  });

  it("re-probes only non-refused connections on a mixed host and preserves helloRejection until connected", async () => {
    const refusedConn: HostConnection = {
      id: "direct:refused:6767",
      type: "directTcp",
      endpoint: "refused:6767",
    };
    const fallbackConn: HostConnection = {
      id: "direct:fallback:6767",
      type: "directTcp",
      endpoint: "fallback:6767",
    };
    const host = makeHost({
      serverId: "srv_mixed_recovery",
      connections: [refusedConn, fallbackConn],
    });
    const probeCounts = new Map<string, number>();

    const store = new HostRuntimeStore({
      storage: createMemoryHostRuntimeStorage(),
      deps: {
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async ({ connection }) => {
          probeCounts.set(connection.id, (probeCounts.get(connection.id) ?? 0) + 1);
          if (connection.id === refusedConn.id) {
            throw new DaemonAuthenticationError("password_required");
          }
          throw new Error("Fallback temporarily unreachable");
        },
        getClientId: async () => "cid_mixed_recovery",
      },
    });

    try {
      store.syncHosts([host]);
      await vi.waitFor(() => {
        expect(probeCounts.get(refusedConn.id)).toBe(1);
        expect(probeCounts.get(fallbackConn.id)).toBe(1);
        expect(store.getSnapshot(host.serverId)?.helloRejection?.reason).toBe("password_required");
      });

      await store.recoverFromNetworkChange();

      expect(probeCounts.get(refusedConn.id)).toBe(1);
      expect(probeCounts.get(fallbackConn.id)).toBe(2);
      expect(store.getSnapshot(host.serverId)?.helloRejection?.reason).toBe("password_required");
    } finally {
      store.syncHosts([]);
    }
  });

  it("revokes push notifications before removing a host", async () => {
    const host = makeHost({ connections: [makeHost().connections[0]!] });
    const revocation = createDeferred<void>();
    const storage = createMemoryHostRuntimeStorage({
      "@paseo:daemon-registry": JSON.stringify([host]),
      "@paseo:e2e": "1",
    });
    const store = new HostRuntimeStore({
      storage,
      deps: makeDeps({}, []),
      revokePushNotifications: async ({ serverId }) => {
        expect(serverId).toBe(host.serverId);
        expect(store.getHosts().map((candidate) => candidate.serverId)).toEqual([host.serverId]);
        await revocation.promise;
      },
    });
    await store.boot();

    const removal = store.removeHost(host.serverId);
    expect(store.getHosts().map((candidate) => candidate.serverId)).toEqual([host.serverId]);
    revocation.resolve();
    await removal;

    expect(store.getHosts()).toEqual([]);
  });

  it("revokes push notifications when removing a host's final connection", async () => {
    const host = makeHost({ connections: [makeHost().connections[0]!] });
    const revokedServerIds: string[] = [];
    const storage = createMemoryHostRuntimeStorage({
      "@paseo:daemon-registry": JSON.stringify([host]),
      "@paseo:e2e": "1",
    });
    const store = new HostRuntimeStore({
      storage,
      deps: makeDeps({}, []),
      revokePushNotifications: async ({ serverId }) => {
        revokedServerIds.push(serverId);
      },
    });
    await store.boot();

    await store.removeConnection(host.serverId, host.connections[0]!.id);

    expect(revokedServerIds).toEqual([host.serverId]);
    expect(store.getHosts()).toEqual([]);
  });

  it("loads the host registry and restores its cached directory", async () => {
    const host = makeHost();
    const storage = createMemoryHostRuntimeStorage();
    let fullScans = 0;
    const backingStore = createMemoryReplicaRowStore();
    const replicaRowStore: ReplicaRowStore = {
      ...backingStore,
      read: async (...args) => {
        fullScans += 1;
        return backingStore.read(...args);
      },
    };
    await storage.setItem("@paseo:daemon-registry", JSON.stringify([host]));
    await storage.setItem("@paseo:e2e", "1");
    const session = useSessionStore.getState();

    const store = new HostRuntimeStore({
      storage,
      replicaRowStore,
      deps: {
        createClient: () => {
          throw new Error("createClient should not be called");
        },
        connectToDaemon: async () => {
          throw new Error("connectToDaemon should not be called");
        },
        getClientId: async () => "cid_test_runtime",
      },
    });
    const registryLoaded = onceHostListMatches(store, () => store.isHostRegistryLoaded());
    store.boot();
    await registryLoaded;

    await vi.waitFor(() => expect(fullScans).toBe(1));
    expect(useSessionStore.getState().sessions[host.serverId]).toMatchObject({
      client: null,
      hasHydratedAgents: false,
      hasHydratedWorkspaces: false,
    });
    expect(useSessionStore.getState().sessions[host.serverId]?.agents.size).toBe(0);
    expect(useSessionStore.getState().sessions[host.serverId]?.workspaces.size).toBe(0);

    store.syncHosts([]);
    session.clearSession(host.serverId);
  });

  // A route waits on the cache until the host's cached directory is restored, so every host
  // restores it, not only the hosts in the registry at launch.
  it("restores the cached directory of a host added after the registry loaded", async () => {
    const host = makeHost();
    const storage = createMemoryHostRuntimeStorage({ "@paseo:e2e": "1" });
    let fullScans = 0;
    const backingStore = createMemoryReplicaRowStore();
    const replicaRowStore: ReplicaRowStore = {
      ...backingStore,
      read: async (...args) => {
        fullScans += 1;
        return backingStore.read(...args);
      },
    };
    const store = new HostRuntimeStore({
      storage,
      replicaRowStore,
      deps: {
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async () => {
          throw new Error("unreachable");
        },
        getClientId: async () => "cid_test_runtime",
      },
    });
    const registryLoaded = onceHostListMatches(store, () => store.isHostRegistryLoaded());
    store.boot();
    await registryLoaded;

    store.syncHosts([host]);

    await vi.waitFor(() =>
      expect(useSessionStore.getState().sessions[host.serverId]?.hasRestoredCachedDirectory).toBe(
        true,
      ),
    );
    expect(fullScans).toBe(1);

    store.syncHosts([]);
    useSessionStore.getState().clearSession(host.serverId);
  });

  it("loads the directory for a consumer that sees a restored host before the registry finishes loading", async () => {
    const host = makeHost({
      connections: [{ id: "direct:lan:6767", type: "directTcp", endpoint: "lan:6767" }],
    });
    const fakeClient = new FakeDaemonClient();
    fakeClient.setConnectionState({ status: "connected" });
    const store = new HostRuntimeStore({
      storage: createMemoryHostRuntimeStorage({
        [REGISTRY_KEY]: JSON.stringify([host]),
        "@paseo:e2e": "1",
      }),
      deps: {
        createClient: () => fakeClient as unknown as DaemonClient,
        connectToDaemon: async ({ host: hostProfile }) => ({
          client: fakeClient as unknown as DaemonClient,
          serverId: hostProfile.serverId,
          hostname: hostProfile.label ?? null,
        }),
        getClientId: async () => "cid_test_runtime",
      },
    });

    // A component renders on every tick while the registry loads, and acquires directory
    // demand for each host it reads, as the sidebar does on its first render.
    const registry = { loading: true };
    const boot = store.boot().finally(() => {
      registry.loading = false;
    });
    let releaseDemand: (() => void) | null = null;
    while (registry.loading && !releaseDemand) {
      if (store.getHosts().some((candidate) => candidate.serverId === host.serverId)) {
        releaseDemand = store.acquireDirectoryDemand(host.serverId);
      }
      await Promise.resolve();
    }
    await boot;
    expect(releaseDemand).not.toBeNull();

    await waitForHostOnline(store, host.serverId);
    await vi.waitFor(() => expect(fakeClient.fetchAgentsCalls).toHaveLength(1));

    releaseDemand?.();
    store.syncHosts([]);
    useSessionStore.getState().clearSession(host.serverId);
  });

  it("keeps readable hosts when the registry holds entries this build can't read", async () => {
    const { store, storage } = await bootWithRegistry(JSON.stringify(storedWithUnreadableEntries));

    expect(store.getHosts().map((host) => [host.serverId, host.password])).toEqual([
      ["srv_a", "secret-a"],
      ["srv_b", "secret-b"],
    ]);
    expect(store.getHosts()[0]?.connections.map((connection) => connection.id)).toEqual([
      directA.id,
    ]);
    expect(await readRegistry(storage)).toEqual(storedWithUnreadableEntries);

    store.syncHosts([]);
  });

  it("keeps the entries it can't read when it saves the registry", async () => {
    const { store, storage } = await bootWithRegistry(JSON.stringify(storedWithUnreadableEntries));

    await store.renameHost("srv_b", "renamed");

    expect(await readRegistry(storage)).toMatchObject([
      {
        serverId: "srv_a",
        password: "secret-a",
        connections: [{ id: directA.id }, futureConnection],
      },
      { serverId: "srv_b", password: "secret-b", label: "renamed" },
      storedWithUnreadableEntries[2],
    ]);

    store.syncHosts([]);
  });

  it("moves a stored connection password to its host and keeps the connection it can't read", async () => {
    const { store, storage } = await bootWithRegistry(
      JSON.stringify([
        {
          serverId: "srv_legacy",
          connections: [
            { type: "directTcp", endpoint: "lan-a:6767", password: "old-secret" },
            futureConnection,
          ],
        },
      ]),
    );

    expect(store.getHosts().map((host) => [host.serverId, host.password])).toEqual([
      ["srv_legacy", "old-secret"],
    ]);
    await vi.waitFor(async () =>
      expect(await readRegistry(storage)).toMatchObject([
        { serverId: "srv_legacy", password: "old-secret" },
      ]),
    );
    expect(await readRegistry(storage)).toMatchObject([
      { connections: [{ ...directA, useTls: false }, futureConnection] },
    ]);
    const [written] = (await readRegistry(storage)) as Array<{ connections: unknown[] }>;
    expect(written?.connections[0]).not.toHaveProperty("password");

    store.syncHosts([]);
  });

  it("forgets an entry it can't read once that host is paired again and removed", async () => {
    const { store, storage } = await bootWithRegistry(
      JSON.stringify([{ serverId: "srv_future", connections: [futureConnection] }]),
    );
    expect(store.getHosts()).toEqual([]);

    await store.upsertDirectConnection({ serverId: "srv_future", endpoint: directA.endpoint });
    await vi.waitFor(async () =>
      expect(await readRegistry(storage)).toMatchObject([
        { serverId: "srv_future", connections: [{ id: directA.id }] },
      ]),
    );

    await store.removeHost("srv_future");
    expect(await readRegistry(storage)).toEqual([]);

    store.syncHosts([]);
  });

  it("copies a registry that isn't JSON aside instead of deleting it", async () => {
    const { store, storage } = await bootWithRegistry("{not json");

    expect(store.getHosts()).toEqual([]);
    expect(await storage.getItem(`${REGISTRY_KEY}:unreadable`)).toBe("{not json");
    expect(await storage.getItem(REGISTRY_KEY)).toBe("{not json");

    store.syncHosts([]);
  });

  it("marks the host registry loaded after boot reads storage", async () => {
    const previousOverride = process.env.EXPO_PUBLIC_LOCAL_DAEMON;
    process.env.EXPO_PUBLIC_LOCAL_DAEMON = "not-an-endpoint";
    const store = new HostRuntimeStore({
      deps: {
        createClient: () => {
          throw new Error("createClient should not be called");
        },
        connectToDaemon: async () => {
          throw new Error("connectToDaemon should not be called");
        },
        getClientId: async () => "cid_test_runtime",
      },
    });

    try {
      let hostListNotifications = 0;
      let unsubscribeHostList = () => {};
      const registryLoaded = new Promise<void>((resolve) => {
        unsubscribeHostList = store.subscribeHostList(() => {
          hostListNotifications += 1;
          if (store.isHostRegistryLoaded()) {
            unsubscribeHostList();
            resolve();
          }
        });
      });

      store.boot();
      await registryLoaded;

      expect(store.isHostRegistryLoaded()).toBe(true);
      // Publishing the restored hosts, the registry turning ready, and the registry loading.
      expect(hostListNotifications).toBe(3);
    } finally {
      if (previousOverride === undefined) {
        delete process.env.EXPO_PUBLIC_LOCAL_DAEMON;
      } else {
        process.env.EXPO_PUBLIC_LOCAL_DAEMON = previousOverride;
      }
    }
  });

  it("exposes the default appearance for a host stored before the field existed", async () => {
    const storage = createMemoryHostRuntimeStorage();
    await storage.setItem(
      "@paseo:daemon-registry",
      JSON.stringify([
        {
          serverId: "srv_legacy",
          label: "Legacy",
          connections: [
            { id: "socket:/tmp/legacy.sock", type: "directSocket", path: "/tmp/legacy.sock" },
          ],
          preferredConnectionId: "socket:/tmp/legacy.sock",
        },
      ]),
    );
    await storage.setItem("@paseo:e2e", "1");
    const store = createAppearanceStore(storage);

    const registryLoaded = onceHostListMatches(store, () => store.isHostRegistryLoaded());
    store.boot();
    await registryLoaded;

    expect(store.getHosts()[0]?.appearance).toEqual({
      color: "none",
      badgeDisplay: null,
    });
    expect("icon" in (store.getHosts()[0]?.appearance ?? {})).toBe(false);

    store.syncHosts([]);
  });

  it("records a chosen host color and writes it through to storage", async () => {
    const host = makeHost({ serverId: "srv_appearance", updatedAt: new Date(0).toISOString() });
    const storage = createMemoryHostRuntimeStorage();
    await storage.setItem("@paseo:daemon-registry", JSON.stringify([host]));
    await storage.setItem("@paseo:e2e", "1");
    const store = createAppearanceStore(storage);

    const registryLoaded = onceHostListMatches(store, () => store.isHostRegistryLoaded());
    store.boot();
    await registryLoaded;

    const hostListChanged = onceHostListMatches(
      store,
      () => store.getHosts()[0]?.appearance.color === "teal",
    );
    await store.setHostColor("srv_appearance", "teal");
    await hostListChanged;

    const updated = store.getHosts()[0];
    expect(updated?.appearance).toEqual({ color: "teal", badgeDisplay: null });
    expect("icon" in (updated?.appearance ?? {})).toBe(false);
    expect(updated?.updatedAt).not.toBe(host.updatedAt);

    const persisted = await storage.getItem("@paseo:daemon-registry");
    expect(JSON.parse(persisted ?? "[]")[0].appearance).toEqual({
      color: "teal",
      badgeDisplay: null,
    });

    store.syncHosts([]);
  });

  it("records a chosen host icon and resets to auto without disturbing color or badge display", async () => {
    const host = makeHost({
      serverId: "srv_appearance",
      appearance: { color: "violet", badgeDisplay: "icon" },
    });
    const storage = createMemoryHostRuntimeStorage();
    await storage.setItem("@paseo:daemon-registry", JSON.stringify([host]));
    await storage.setItem("@paseo:e2e", "1");
    const store = createAppearanceStore(storage);

    const registryLoaded = onceHostListMatches(store, () => store.isHostRegistryLoaded());
    store.boot();
    await registryLoaded;

    const hostListChanged = onceHostListMatches(
      store,
      () => store.getHosts()[0]?.appearance.icon === "laptop",
    );
    await store.setHostIcon("srv_appearance", "laptop");
    await hostListChanged;

    expect(store.getHosts()[0]?.appearance).toEqual({
      color: "violet",
      icon: "laptop",
      badgeDisplay: "icon",
    });

    const persisted = await storage.getItem("@paseo:daemon-registry");
    expect(JSON.parse(persisted ?? "[]")[0].appearance).toEqual({
      color: "violet",
      icon: "laptop",
      badgeDisplay: "icon",
    });

    const resetToAuto = onceHostListMatches(
      store,
      () => store.getHosts()[0]?.appearance.icon === undefined,
    );
    await store.setHostIcon("srv_appearance", null);
    await resetToAuto;

    expect(store.getHosts()[0]?.appearance).toEqual({
      color: "violet",
      badgeDisplay: "icon",
    });
    expect("icon" in (store.getHosts()[0]?.appearance ?? {})).toBe(false);

    store.syncHosts([]);
  });

  it("records a chosen badge display without disturbing the color", async () => {
    const host = makeHost({
      serverId: "srv_appearance",
      appearance: { color: "amber", icon: "server", badgeDisplay: null },
    });
    const storage = createMemoryHostRuntimeStorage();
    await storage.setItem("@paseo:daemon-registry", JSON.stringify([host]));
    await storage.setItem("@paseo:e2e", "1");
    const store = createAppearanceStore(storage);

    const registryLoaded = onceHostListMatches(store, () => store.isHostRegistryLoaded());
    store.boot();
    await registryLoaded;

    const hostListChanged = onceHostListMatches(
      store,
      () => store.getHosts()[0]?.appearance.badgeDisplay === "icon",
    );
    await store.setHostBadgeDisplay("srv_appearance", "icon");
    await hostListChanged;

    expect(store.getHosts()[0]?.appearance).toEqual({
      color: "amber",
      icon: "server",
      badgeDisplay: "icon",
    });

    const persisted = await storage.getItem("@paseo:daemon-registry");
    expect(JSON.parse(persisted ?? "[]")[0].appearance).toEqual({
      color: "amber",
      icon: "server",
      badgeDisplay: "icon",
    });

    store.syncHosts([]);
  });

  it("keeps host appearance unchanged when persistence fails", async () => {
    const host = makeHost({ serverId: "srv_appearance" });
    const storage = createMemoryHostRuntimeStorage();
    await storage.setItem("@paseo:daemon-registry", JSON.stringify([host]));
    await storage.setItem("@paseo:e2e", "1");
    const store = createAppearanceStore(storage);

    const registryLoaded = onceHostListMatches(store, () => store.isHostRegistryLoaded());
    store.boot();
    await registryLoaded;

    storage.setItem = async () => {
      throw new Error("disk full");
    };

    await expect(store.setHostColor("srv_appearance", "teal")).rejects.toThrow("disk full");
    expect(store.getHosts()[0]?.appearance).toEqual(defaultHostAppearance());

    store.syncHosts([]);
  });

  it("serializes overlapping host appearance writes", async () => {
    const host = makeHost({ serverId: "srv_appearance" });
    const storage = createMemoryHostRuntimeStorage();
    await storage.setItem("@paseo:daemon-registry", JSON.stringify([host]));
    await storage.setItem("@paseo:e2e", "1");
    const store = createAppearanceStore(storage);

    const registryLoaded = onceHostListMatches(store, () => store.isHostRegistryLoaded());
    store.boot();
    await registryLoaded;

    const firstWrite = createDeferred<void>();
    let writeCount = 0;
    const setItem = storage.setItem.bind(storage);
    storage.setItem = async (key, value) => {
      writeCount += 1;
      if (writeCount === 1) await firstWrite.promise;
      await setItem(key, value);
    };

    const color = store.setHostColor("srv_appearance", "teal");
    const icon = store.setHostIcon("srv_appearance", "mini");
    const display = store.setHostBadgeDisplay("srv_appearance", "icon");
    await Promise.resolve();
    expect(writeCount).toBe(1);

    firstWrite.resolve();
    await Promise.all([color, icon, display]);

    expect(store.getHosts()[0]?.appearance).toEqual({
      color: "teal",
      icon: "mini",
      badgeDisplay: "icon",
    });
    const persistedHosts = JSON.parse((await storage.getItem("@paseo:daemon-registry")) ?? "[]");
    expect(persistedHosts[0]?.appearance).toEqual({
      color: "teal",
      icon: "mini",
      badgeDisplay: "icon",
    });
    store.syncHosts([]);
  });

  it("tracks connection status transitions independently of agent panels", async () => {
    useHostRuntimeClock();
    const host = makeHost({
      connections: [
        {
          id: "direct:lan:6767",
          type: "directTcp",
          endpoint: "lan:6767",
        },
      ],
    });
    const fakeClient = new FakeDaemonClient();
    fakeClient.setConnectionState({ status: "connected" });
    const store = new HostRuntimeStore({
      deps: {
        createClient: () => fakeClient as unknown as DaemonClient,
        connectToDaemon: async ({ host: hostProfile }) => ({
          client: fakeClient as unknown as DaemonClient,
          serverId: hostProfile.serverId,
          hostname: hostProfile.label ?? null,
        }),
        getClientId: async () => "cid_test_runtime",
      },
    });

    store.syncHosts([host]);
    await waitForHostOnline(store, host.serverId);
    await vi.advanceTimersByTimeAsync(1_500);

    const outageStartedAt = Date.now();
    fakeClient.setConnectionState({ status: "disconnected", reason: "transport closed" });
    expect(store.getConnectionStatusSince(host.serverId)).toBe(outageStartedAt);

    await vi.advanceTimersByTimeAsync(500);
    expect(store.getConnectionStatusSince(host.serverId)).toBe(outageStartedAt);

    const reconnectStartedAt = Date.now();
    fakeClient.setConnectionState({ status: "connected" });
    expect(store.getConnectionStatusSince(host.serverId)).toBe(reconnectStartedAt);

    store.syncHosts([]);
  });

  it("loads an agent directory only after a consumer requests it", async () => {
    const host = makeHost({
      connections: [
        {
          id: "direct:lan:6767",
          type: "directTcp",
          endpoint: "lan:6767",
        },
      ],
    });
    const fakeClient = new FakeDaemonClient();
    fakeClient.setConnectionState({ status: "connected" });
    const store = new HostRuntimeStore({
      deps: {
        createClient: () => fakeClient as unknown as DaemonClient,
        connectToDaemon: async ({ host: hostProfile }) => ({
          client: fakeClient as unknown as DaemonClient,
          serverId: hostProfile.serverId,
          hostname: hostProfile.label ?? null,
        }),
        getClientId: async () => "cid_test_runtime",
      },
    });

    useSessionStore
      .getState()
      .initializeSession(host.serverId, fakeClient as unknown as DaemonClient, 1);
    useSessionStore.getState().updateSessionServerInfo(host.serverId, {
      serverId: host.serverId,
      hostname: null,
      version: "test",
      features: { workspaceMultiplicity: false },
    });
    store.syncHosts([host]);
    await waitForHostOnline(store, host.serverId);
    expect(fakeClient.fetchAgentsCalls).toHaveLength(0);
    const releaseDemand = store.acquireDirectoryDemand(host.serverId);
    await fakeClient.waitForFetches(1);
    await vi.waitFor(() => {
      expect(store.getSnapshot(host.serverId)?.agentDirectoryStatus).toBe("ready");
    });

    expect(fakeClient.fetchAgentsCalls).toHaveLength(1);
    expect(fakeClient.fetchAgentsCalls[0]).toEqual({
      scope: "active",
      sort: [{ key: "updated_at", direction: "desc" }],
      subscribe: {},
      page: { limit: 200 },
    });

    const snapshot = store.getSnapshot(host.serverId);
    expect(snapshot?.agentDirectoryStatus).toBe("ready");
    expect(snapshot?.hasEverLoadedAgentDirectory).toBe(true);

    fakeClient.setConnectionState({ status: "disconnected", reason: "transport closed" });
    fakeClient.setConnectionState({ status: "connected" });
    await fakeClient.waitForFetches(2);
    expect(fakeClient.fetchAgentsCalls[1]).toMatchObject({ subscribe: {} });

    await store.refreshAgentDirectory({ serverId: host.serverId });
    expect(fakeClient.fetchAgentsCalls[2]).toEqual({
      scope: "active",
      sort: [{ key: "updated_at", direction: "desc" }],
      page: { limit: 200 },
    });

    releaseDemand();
    store.syncHosts([]);
    useSessionStore.getState().clearSession(host.serverId);
  });

  it("owns the session replica for the registered host lifecycle", async () => {
    const host = makeHost({
      serverId: "srv_no_session",
      connections: [
        {
          id: "direct:lan:6767",
          type: "directTcp",
          endpoint: "lan:6767",
        },
      ],
    });
    const fakeClient = new FakeDaemonClient();
    fakeClient.setConnectionState({ status: "connected" });
    const store = new HostRuntimeStore({
      deps: {
        createClient: () => fakeClient as unknown as DaemonClient,
        connectToDaemon: async ({ host: hostProfile }) => ({
          client: fakeClient as unknown as DaemonClient,
          serverId: hostProfile.serverId,
          hostname: hostProfile.label ?? null,
        }),
        getClientId: async () => "cid_test_runtime",
      },
    });

    store.syncHosts([host]);
    await waitForHostOnline(store, host.serverId);
    const load = store.refreshAgentDirectory({
      serverId: host.serverId,
      subscribe: {},
      page: { limit: 200 },
    });
    await fakeClient.waitForFetches(1);
    await load;

    const session = useSessionStore.getState().sessions[host.serverId];
    expect(session?.client).toBe(fakeClient);
    expect(session?.clientGeneration).toBe(1);
    expect(fakeClient.fetchAgentsCalls).toHaveLength(1);
    expect(fakeClient.fetchAgentsCalls[0]).toEqual({
      scope: "active",
      sort: [{ key: "updated_at", direction: "desc" }],
      subscribe: {},
      page: { limit: 200 },
    });

    store.syncHosts([]);
    expect(useSessionStore.getState().sessions[host.serverId]).toBeUndefined();
  });

  it("shows the restarted daemon's version after the same client reconnects", async () => {
    const host = makeHost({
      serverId: "srv_restarted",
      connections: [{ id: "direct:lan:6767", type: "directTcp", endpoint: "lan:6767" }],
    });
    const fakeClient = new FakeDaemonClient();
    fakeClient.setConnectionState({ status: "connected" });
    const store = new HostRuntimeStore({
      deps: {
        createClient: () => fakeClient as unknown as DaemonClient,
        connectToDaemon: async ({ host: hostProfile }) => ({
          client: fakeClient as unknown as DaemonClient,
          serverId: hostProfile.serverId,
          hostname: hostProfile.label ?? null,
        }),
        getClientId: async () => "cid_test_runtime",
      },
    });

    store.syncHosts([host]);
    await waitForHostOnline(store, host.serverId);
    expect(useSessionStore.getState().sessions[host.serverId]?.serverInfo?.version).toBe("0.8.0");

    fakeClient.daemonRestartsAs("0.9.1");

    expect(store.getSnapshot(host.serverId)?.client).toBe(fakeClient);
    expect(useSessionStore.getState().sessions[host.serverId]?.serverInfo?.version).toBe("0.9.1");

    store.syncHosts([]);
  });

  it("fetches all pages during bootstrap within the active agent scope", async () => {
    const host = makeHost({
      serverId: "srv_paged",
      connections: [
        {
          id: "direct:lan:6767",
          type: "directTcp",
          endpoint: "lan:6767",
        },
      ],
    });
    const fakeClient = new FakeDaemonClient();
    fakeClient.setConnectionState({ status: "connected" });
    fakeClient.fetchAgentsResponses.push(
      makeFetchAgentsPayload({
        entries: [
          makeFetchAgentsEntry({
            id: "agent-recent",
            cwd: "/workspaces/paseo",
            updatedAt: "2026-03-04T12:00:00.000Z",
            title: "Recent agent",
          }),
        ],
        hasMore: true,
        nextCursor: "cursor-page-2",
        subscriptionId: "app:srv_paged",
      }),
      makeFetchAgentsPayload({
        entries: [
          makeFetchAgentsEntry({
            id: "agent-stale-attention",
            cwd: "/workspaces/paseo-pr67-review",
            updatedAt: "2026-02-20T08:00:00.000Z",
            title: "Needs triage",
            requiresAttention: true,
            attentionReason: "error",
          }),
        ],
        hasMore: false,
      }),
    );
    const store = new HostRuntimeStore({
      deps: {
        createClient: () => fakeClient as unknown as DaemonClient,
        connectToDaemon: async ({ host: hostProfile }) => ({
          client: fakeClient as unknown as DaemonClient,
          serverId: hostProfile.serverId,
          hostname: hostProfile.label ?? null,
        }),
        getClientId: async () => "cid_test_runtime",
      },
    });

    useSessionStore
      .getState()
      .initializeSession(host.serverId, fakeClient as unknown as DaemonClient, 1);
    store.syncHosts([host]);
    await waitForHostOnline(store, host.serverId);
    const load = store.refreshAgentDirectory({
      serverId: host.serverId,
      subscribe: {},
      page: { limit: 200 },
    });
    await fakeClient.waitForFetches(2);
    await load;

    expect(fakeClient.fetchAgentsCalls).toHaveLength(2);
    expect(fakeClient.fetchAgentsCalls[0]).toEqual({
      scope: "active",
      sort: [{ key: "updated_at", direction: "desc" }],
      subscribe: {},
      page: { limit: 200 },
    });
    expect(fakeClient.fetchAgentsCalls[1]).toEqual({
      scope: "active",
      sort: [{ key: "updated_at", direction: "desc" }],
      page: { limit: 200, cursor: "cursor-page-2" },
    });

    const staleAgent =
      useSessionStore.getState().sessions[host.serverId]?.agents?.get("agent-stale-attention") ??
      null;
    expect(staleAgent?.requiresAttention).toBe(true);
    expect(staleAgent?.attentionReason).toBe("error");

    const snapshot = store.getSnapshot(host.serverId);
    expect(snapshot?.agentDirectoryStatus).toBe("ready");
    expect(snapshot?.hasEverLoadedAgentDirectory).toBe(true);

    store.syncHosts([]);
    useSessionStore.getState().clearSession(host.serverId);
  });

  it("replays agent updates received while a later bootstrap page is loading", async () => {
    const host = makeHost({
      serverId: "srv_paged_delta",
      connections: [{ id: "direct:lan:6767", type: "directTcp", endpoint: "lan:6767" }],
    });
    const fakeClient = new FakeDaemonClient();
    fakeClient.setConnectionState({ status: "connected" });
    let finishPageTwo!: (payload: Awaited<ReturnType<DaemonClient["fetchAgents"]>>) => void;
    const pageTwo = new Promise<Awaited<ReturnType<DaemonClient["fetchAgents"]>>>((resolve) => {
      finishPageTwo = resolve;
    });
    const pageOneAgent = makeFetchAgentsEntry({
      id: "agent-a",
      cwd: "/repo",
      updatedAt: "2026-07-12T10:00:00.000Z",
      title: "snapshot",
    });
    const recoveredAgent = makeFetchAgentsEntry({
      id: "agent-recovered",
      cwd: "/repo",
      updatedAt: "2026-07-12T10:00:00.000Z",
      title: "before refresh",
    });
    fakeClient.fetchAgentsResponses.push(
      makeFetchAgentsPayload({
        entries: [pageOneAgent],
        hasMore: true,
        nextCursor: "page-two",
        subscriptionId: "app:srv_paged_delta",
      }),
      pageTwo,
    );
    const store = new HostRuntimeStore({
      deps: {
        createClient: () => fakeClient as unknown as DaemonClient,
        connectToDaemon: async () => ({
          client: fakeClient as unknown as DaemonClient,
          serverId: host.serverId,
          hostname: null,
        }),
        getClientId: async () => "cid_paged_delta",
      },
    });
    const sessionStore = useSessionStore.getState();
    sessionStore.initializeSession(host.serverId, fakeClient as unknown as DaemonClient, 1);
    sessionStore.setAgents(
      host.serverId,
      new Map([[recoveredAgent.agent.id, replicaAgent(recoveredAgent.agent, host.serverId)]]),
    );
    sessionStore.setAgentTimelineCursor(
      host.serverId,
      new Map([[recoveredAgent.agent.id, { epoch: "epoch", startSeq: 10, endSeq: 20 }]]),
    );
    store.syncHosts([host]);
    await waitForHostOnline(store, host.serverId);
    const load = store.refreshAgentDirectory({
      serverId: host.serverId,
      subscribe: {},
      page: { limit: 200 },
    });
    await fakeClient.waitForFetches(2);

    fakeClient.agentUpdate({
      kind: "upsert",
      agent: { ...pageOneAgent.agent, title: "live" },
      project: pageOneAgent.project,
    });
    fakeClient.agentUpdate({
      kind: "upsert",
      agent: { ...recoveredAgent.agent, title: "recovered by delta" },
      project: recoveredAgent.project,
    });
    finishPageTwo(
      makeFetchAgentsPayload({
        entries: [
          makeFetchAgentsEntry({
            id: "agent-b",
            cwd: "/repo",
            updatedAt: "2026-07-12T09:00:00.000Z",
          }),
        ],
      }),
    );
    await load;

    expect(
      Array.from(useSessionStore.getState().sessions[host.serverId]?.agents.values() ?? []).map(
        (agent) => [agent.id, agent.title],
      ),
    ).toEqual([
      ["agent-a", "live"],
      ["agent-b", null],
      ["agent-recovered", "recovered by delta"],
    ]);
    expect(
      useSessionStore
        .getState()
        .sessions[host.serverId]?.agentTimelineCursor.get(recoveredAgent.agent.id),
    ).toEqual({ epoch: "epoch", startSeq: 10, endSeq: 20 });

    const agentB = makeFetchAgentsEntry({
      id: "agent-b",
      cwd: "/repo",
      updatedAt: "2026-07-12T11:00:00.000Z",
      title: "immediate",
    });
    fakeClient.agentUpdate({ kind: "upsert", agent: agentB.agent, project: agentB.project });
    expect(useSessionStore.getState().sessions[host.serverId]?.agents.get("agent-b")?.title).toBe(
      "immediate",
    );
    fakeClient.agentUpdate({ kind: "remove", agentId: "agent-b" });
    expect(useSessionStore.getState().sessions[host.serverId]?.agents.has("agent-b")).toBe(false);

    store.syncHosts([]);
    useSessionStore.getState().clearSession(host.serverId);
  });

  it("applies agent updates received during initial directory bootstrap", async () => {
    const host = makeHost({
      serverId: "srv_pre_session",
      connections: [{ id: "direct:lan:6767", type: "directTcp", endpoint: "lan:6767" }],
    });
    const fakeClient = new FakeDaemonClient();
    fakeClient.setConnectionState({ status: "connected" });
    const snapshotEntry = makeFetchAgentsEntry({
      id: "agent-pre-session",
      cwd: "/repo",
      updatedAt: "2026-07-12T10:00:00.000Z",
      title: "snapshot",
    });
    fakeClient.fetchAgentsResponses.push(makeFetchAgentsPayload({ entries: [snapshotEntry] }));
    const store = new HostRuntimeStore({
      deps: {
        createClient: () => fakeClient as unknown as DaemonClient,
        connectToDaemon: async () => ({
          client: fakeClient as unknown as DaemonClient,
          serverId: host.serverId,
          hostname: null,
        }),
        getClientId: async () => "cid_pre_session",
      },
    });

    store.syncHosts([host]);
    await waitForHostOnline(store, host.serverId);
    const load = store.refreshAgentDirectory({
      serverId: host.serverId,
      subscribe: {},
      page: { limit: 200 },
    });
    await fakeClient.waitForAgentUpdates();
    fakeClient.agentUpdate({
      kind: "upsert",
      agent: { ...snapshotEntry.agent, title: "before-session" },
      project: snapshotEntry.project,
    });
    useSessionStore.getState().updateSessionServerInfo(host.serverId, {
      serverId: host.serverId,
      hostname: null,
      version: "test",
    });
    await fakeClient.waitForFetches(1);
    await load;

    expect(
      useSessionStore.getState().sessions[host.serverId]?.agents.get("agent-pre-session")?.title,
    ).toBe("before-session");

    store.syncHosts([]);
    useSessionStore.getState().clearSession(host.serverId);
  });

  it("rejects a superseded refresh without overwriting the newer replica", async () => {
    const host = makeHost({
      serverId: "srv_overlap",
      connections: [{ id: "direct:lan:6767", type: "directTcp", endpoint: "lan:6767" }],
    });
    const fakeClient = new FakeDaemonClient();
    fakeClient.setConnectionState({ status: "connected" });
    fakeClient.fetchAgentsResponses.push(makeFetchAgentsPayload({ entries: [] }));
    const store = new HostRuntimeStore({
      deps: {
        createClient: () => fakeClient as unknown as DaemonClient,
        connectToDaemon: async () => ({
          client: fakeClient as unknown as DaemonClient,
          serverId: host.serverId,
          hostname: null,
        }),
        getClientId: async () => "cid_overlap",
      },
    });
    useSessionStore
      .getState()
      .initializeSession(host.serverId, fakeClient as unknown as DaemonClient, 1);
    store.syncHosts([host]);
    await waitForHostOnline(store, host.serverId);
    const releaseDemand = store.acquireDirectoryDemand(host.serverId);
    await vi.waitFor(() => {
      expect(store.getSnapshot(host.serverId)?.agentDirectoryStatus).toBe("ready");
    });
    const olderPage = new Deferred<Awaited<ReturnType<DaemonClient["fetchAgents"]>>>();
    fakeClient.fetchAgentsResponses.push(olderPage.promise);
    const olderRefresh = store.refreshAgentDirectory({ serverId: host.serverId });
    await fakeClient.waitForFetches(2);
    const newerEntry = makeFetchAgentsEntry({
      id: "newer",
      cwd: "/repo",
      updatedAt: "2026-07-12T11:00:00.000Z",
    });
    fakeClient.fetchAgentsResponses.push(makeFetchAgentsPayload({ entries: [newerEntry] }));

    const newerRefresh = store.refreshAgentDirectory({ serverId: host.serverId });
    await fakeClient.waitForFetches(3);
    await newerRefresh;
    olderPage.resolve(
      makeFetchAgentsPayload({
        entries: [
          makeFetchAgentsEntry({
            id: "older",
            cwd: "/repo",
            updatedAt: "2026-07-12T09:00:00.000Z",
          }),
        ],
      }),
    );
    await expect(olderRefresh).rejects.toThrow();

    fakeClient.agentUpdate({
      kind: "upsert",
      agent: { ...newerEntry.agent, title: "after cleanup" },
      project: newerEntry.project,
    });

    expect(
      Array.from(useSessionStore.getState().sessions[host.serverId]?.agents.values() ?? []).map(
        ({ id, title }) => [id, title],
      ),
    ).toEqual([["newer", "after cleanup"]]);

    releaseDemand();
    store.syncHosts([]);
    useSessionStore.getState().clearSession(host.serverId);
  });

  it("replays inherited deltas when a superseding refresh fails", async () => {
    const host = makeHost({
      serverId: "srv_overlap_failure",
      connections: [{ id: "direct:lan:6767", type: "directTcp", endpoint: "lan:6767" }],
    });
    const fakeClient = new FakeDaemonClient();
    fakeClient.setConnectionState({ status: "connected" });
    fakeClient.fetchAgentsResponses.push(makeFetchAgentsPayload({ entries: [] }));
    const store = new HostRuntimeStore({
      deps: {
        createClient: () => fakeClient as unknown as DaemonClient,
        connectToDaemon: async () => ({
          client: fakeClient as unknown as DaemonClient,
          serverId: host.serverId,
          hostname: null,
        }),
        getClientId: async () => "cid_overlap_failure",
      },
    });
    useSessionStore
      .getState()
      .initializeSession(host.serverId, fakeClient as unknown as DaemonClient, 1);
    store.syncHosts([host]);
    await waitForHostOnline(store, host.serverId);
    const releaseDemand = store.acquireDirectoryDemand(host.serverId);
    await vi.waitFor(() => {
      expect(store.getSnapshot(host.serverId)?.agentDirectoryStatus).toBe("ready");
    });

    const olderPage = new Deferred<Awaited<ReturnType<DaemonClient["fetchAgents"]>>>();
    fakeClient.fetchAgentsResponses.push(olderPage.promise);
    const olderRefresh = store.refreshAgentDirectory({ serverId: host.serverId });
    await fakeClient.waitForFetches(2);
    const liveEntry = makeFetchAgentsEntry({
      id: "live-delta",
      cwd: "/repo",
      updatedAt: "2026-07-17T10:00:00.000Z",
      title: "preserved",
    });
    fakeClient.agentUpdate({ kind: "upsert", agent: liveEntry.agent, project: liveEntry.project });

    const newerPage = new Deferred<Awaited<ReturnType<DaemonClient["fetchAgents"]>>>();
    fakeClient.fetchAgentsResponses.push(newerPage.promise);
    const newerRefresh = store.refreshAgentDirectory({ serverId: host.serverId });
    await fakeClient.waitForFetches(3);
    newerPage.reject(new Error("newer refresh failed"));
    await expect(newerRefresh).rejects.toThrow("newer refresh failed");

    expect(
      useSessionStore.getState().sessions[host.serverId]?.agents.get("live-delta")?.title,
    ).toBe("preserved");

    olderPage.resolve(makeFetchAgentsPayload({ entries: [] }));
    await expect(olderRefresh).rejects.toThrow();
    releaseDemand();
    store.syncHosts([]);
    useSessionStore.getState().clearSession(host.serverId);
  });

  it("rejects a refresh when the session generation changes before commit", async () => {
    const host = makeHost({
      serverId: "srv_stale_generation",
      connections: [{ id: "direct:lan:6767", type: "directTcp", endpoint: "lan:6767" }],
    });
    const fakeClient = new FakeDaemonClient();
    fakeClient.setConnectionState({ status: "connected" });
    const existingEntry = makeFetchAgentsEntry({
      id: "existing",
      cwd: "/repo",
      updatedAt: "2026-07-12T10:00:00.000Z",
    });
    fakeClient.fetchAgentsResponses.push(makeFetchAgentsPayload({ entries: [existingEntry] }));
    const store = new HostRuntimeStore({
      deps: {
        createClient: () => fakeClient as unknown as DaemonClient,
        connectToDaemon: async () => ({
          client: fakeClient as unknown as DaemonClient,
          serverId: host.serverId,
          hostname: null,
        }),
        getClientId: async () => "cid_stale_generation",
      },
    });
    const sessionStore = useSessionStore.getState();
    sessionStore.initializeSession(host.serverId, fakeClient as unknown as DaemonClient, 1);
    store.syncHosts([host]);
    await waitForHostOnline(store, host.serverId);
    await store.refreshAgentDirectory({ serverId: host.serverId });
    const stalePage = new Deferred<Awaited<ReturnType<DaemonClient["fetchAgents"]>>>();
    fakeClient.fetchAgentsResponses.push(stalePage.promise);

    const refresh = store.refreshAgentDirectory({ serverId: host.serverId });
    await fakeClient.waitForFetches(2);
    sessionStore.updateSessionClient(host.serverId, fakeClient as unknown as DaemonClient, 2);
    stalePage.resolve(
      makeFetchAgentsPayload({
        entries: [
          makeFetchAgentsEntry({
            id: "stale",
            cwd: "/repo",
            updatedAt: "2026-07-12T11:00:00.000Z",
          }),
        ],
      }),
    );

    await expect(refresh).rejects.toThrow();
    expect(
      Array.from(useSessionStore.getState().sessions[host.serverId]?.agents.keys() ?? []),
    ).toEqual(["existing"]);

    store.syncHosts([]);
    useSessionStore.getState().clearSession(host.serverId);
  });

  it("applies buffered stale side effects from the accepted page agent", async () => {
    const host = makeHost({
      serverId: "srv_buffered_stale_side_effects",
      connections: [{ id: "direct:lan:6767", type: "directTcp", endpoint: "lan:6767" }],
    });
    const fakeClient = new FakeDaemonClient();
    fakeClient.setConnectionState({ status: "connected" });
    const pageTwo = new Deferred<Awaited<ReturnType<DaemonClient["fetchAgents"]>>>();
    const base = makeFetchAgentsEntry({
      id: "stale-side-effects",
      cwd: "/repo",
      updatedAt: "2026-07-12T12:00:00.000Z",
      title: "newer page",
    });
    const pageAgent = {
      ...base.agent,
      status: "running" as const,
      lastUsage: { inputTokens: 10, outputTokens: 5 },
      pendingPermissions: [agentPermission("current-permission")],
    };
    fakeClient.fetchAgentsResponses.push(
      makeFetchAgentsPayload({
        entries: [{ ...base, agent: pageAgent }],
        hasMore: true,
        nextCursor: "page-two",
      }),
      pageTwo.promise,
    );
    const store = new HostRuntimeStore({
      deps: {
        createClient: () => fakeClient as unknown as DaemonClient,
        connectToDaemon: async () => ({
          client: fakeClient as unknown as DaemonClient,
          serverId: host.serverId,
          hostname: null,
        }),
        getClientId: async () => "cid_buffered_stale_side_effects",
      },
    });
    const sessionStore = useSessionStore.getState();
    sessionStore.initializeSession(host.serverId, fakeClient as unknown as DaemonClient, 1);
    sessionStore.setAgents(
      host.serverId,
      new Map([
        [
          pageAgent.id,
          replicaAgent({ ...pageAgent, updatedAt: "2026-07-12T10:00:00.000Z" }, host.serverId),
        ],
      ]),
    );
    sessionStore.setAgentLastActivity(pageAgent.id, new Date("2026-07-12T12:00:00.000Z"));
    sessionStore.flushAgentLastActivity();
    store.syncHosts([host]);
    await waitForHostOnline(store, host.serverId);
    store.setAgentArchiveDesired(host.serverId, pageAgent.id, "archived");
    const load = store.refreshAgentDirectory({ serverId: host.serverId, subscribe: {} });
    await fakeClient.waitForFetches(2);
    fakeClient.agentUpdate({
      kind: "upsert",
      agent: {
        ...pageAgent,
        status: "idle",
        title: "stale live",
        updatedAt: "2026-07-12T11:00:00.000Z",
        lastUsage: { inputTokens: 20, outputTokens: 8 },
        pendingPermissions: [agentPermission("stale-permission")],
        archivedAt: "2026-07-12T11:00:00.000Z",
      },
      project: base.project,
    });
    pageTwo.resolve(makeFetchAgentsPayload({ entries: [] }));
    await load;
    sessionStore.flushAgentLastActivity();

    const state = useSessionStore.getState();
    const agent = state.sessions[host.serverId]?.agents.get(pageAgent.id);
    expect({
      title: agent?.title,
      status: agent?.status,
      usage: agent?.lastUsage,
      permissions: Array.from(state.sessions[host.serverId]?.pendingPermissions.values() ?? []).map(
        ({ request }) => request.id,
      ),
      archivePending: store.isAgentArchiving(host.serverId, pageAgent.id),
      activity: state.agentLastActivity.get(pageAgent.id)?.toISOString(),
      sentMessages: fakeClient.sentAgentMessages.length,
    }).toEqual({
      title: "newer page",
      status: "running",
      usage: { inputTokens: 20, outputTokens: 8 },
      permissions: ["current-permission"],
      archivePending: true,
      activity: "2026-07-12T12:00:00.000Z",
      sentMessages: 0,
    });

    store.dispose();
    store.syncHosts([]);
    useSessionStore.getState().clearSession(host.serverId);
  });

  it("re-subscribes agent directory updates when the surface requests after reconnect", async () => {
    const host = makeHost({
      serverId: "srv_resubscribe",
      connections: [
        {
          id: "direct:lan:6767",
          type: "directTcp",
          endpoint: "lan:6767",
        },
      ],
    });
    const fakeClient = new FakeDaemonClient();
    fakeClient.setConnectionState({ status: "connected" });
    const store = new HostRuntimeStore({
      deps: {
        createClient: () => fakeClient as unknown as DaemonClient,
        connectToDaemon: async ({ host: hostProfile }) => ({
          client: fakeClient as unknown as DaemonClient,
          serverId: hostProfile.serverId,
          hostname: hostProfile.label ?? null,
        }),
        getClientId: async () => "cid_test_runtime",
      },
    });

    useSessionStore
      .getState()
      .initializeSession(host.serverId, fakeClient as unknown as DaemonClient, 1);
    store.syncHosts([host]);
    await waitForHostOnline(store, host.serverId);
    await store.refreshAgentDirectory({
      serverId: host.serverId,
      subscribe: {},
      page: { limit: 200 },
    });
    await fakeClient.waitForFetches(1);

    fakeClient.setConnectionState({ status: "connected" });
    await Promise.resolve();
    await Promise.resolve();
    expect(fakeClient.fetchAgentsCalls).toHaveLength(1);

    fakeClient.setConnectionState({
      status: "disconnected",
      reason: "client_closed",
    });
    fakeClient.setConnectionState({ status: "connected" });
    await waitForHostOnline(store, host.serverId);
    await store.refreshAgentDirectory({
      serverId: host.serverId,
      subscribe: {},
      page: { limit: 200 },
    });
    await fakeClient.waitForFetches(2);

    expect(fakeClient.fetchAgentsCalls).toEqual([
      {
        scope: "active",
        sort: [{ key: "updated_at", direction: "desc" }],
        subscribe: {},
        page: { limit: 200 },
      },
      {
        scope: "active",
        sort: [{ key: "updated_at", direction: "desc" }],
        subscribe: {},
        page: { limit: 200 },
      },
    ]);

    store.syncHosts([]);
    useSessionStore.getState().clearSession(host.serverId);
  });

  it("replaces stale active session state when active bootstrap omits an agent", async () => {
    const host = makeHost({
      serverId: "srv_archived_rehydrate",
      connections: [
        {
          id: "direct:lan:6767",
          type: "directTcp",
          endpoint: "lan:6767",
        },
      ],
    });
    const fakeClient = new FakeDaemonClient();
    fakeClient.setConnectionState({ status: "connected" });
    fakeClient.fetchAgentsResponses.push(
      makeFetchAgentsPayload({
        entries: [],
        subscriptionId: "app:srv_archived_rehydrate",
      }),
    );
    const store = new HostRuntimeStore({
      deps: {
        createClient: () => fakeClient as unknown as DaemonClient,
        connectToDaemon: async ({ host: hostProfile }) => ({
          client: fakeClient as unknown as DaemonClient,
          serverId: hostProfile.serverId,
          hostname: hostProfile.label ?? null,
        }),
        getClientId: async () => "cid_test_runtime",
      },
    });

    useSessionStore
      .getState()
      .initializeSession(host.serverId, fakeClient as unknown as DaemonClient, 1);
    useSessionStore.getState().setAgents(host.serverId, () => {
      const stale = makeFetchAgentsEntry({
        id: "agent-archived",
        cwd: "/workspaces/paseo",
        updatedAt: "2026-03-30T15:29:00.000Z",
        archivedAt: null,
        title: "Stale active copy",
      }).agent;
      const staleAgent: Agent = {
        ...stale,
        turn: stale.activeTurn
          ? {
              phase: "open",
              turnId: stale.activeTurn.turnId,
              startedAt: stale.activeTurn.startedAt ? new Date(stale.activeTurn.startedAt) : null,
              cancellationRequestId: null,
            }
          : { phase: "idle", cancellationRequestId: null },
        serverId: host.serverId,
        createdAt: new Date(stale.createdAt),
        updatedAt: new Date(stale.updatedAt),
        lastUserMessageAt: null,
        lastActivityAt: new Date(stale.updatedAt),
        archivedAt: stale.archivedAt ? new Date(stale.archivedAt) : null,
        attentionTimestamp: stale.attentionTimestamp ? new Date(stale.attentionTimestamp) : null,
        parentAgentId: null,
      };
      return new Map([[stale.id, staleAgent]]);
    });

    store.syncHosts([host]);
    await waitForHostOnline(store, host.serverId);
    await store.refreshAgentDirectory({
      serverId: host.serverId,
      subscribe: {},
      page: { limit: 200 },
    });
    await fakeClient.waitForFetches(1);

    expect(useSessionStore.getState().sessions[host.serverId]?.agents.has("agent-archived")).toBe(
      false,
    );

    store.syncHosts([]);
    useSessionStore.getState().clearSession(host.serverId);
  });

  it("records unavailable startup probes when no connection can be established", async () => {
    const host = makeHost({
      connections: [
        {
          id: "direct:lan:6767",
          type: "directTcp",
          endpoint: "lan:6767",
        },
      ],
    });
    const store = new HostRuntimeStore({
      deps: {
        createClient: () => {
          throw new Error("create client failed");
        },
        connectToDaemon: async () => {
          throw new Error("probe unavailable");
        },
        getClientId: async () => "cid_test_runtime",
      },
    });

    store.syncHosts([host]);
    let snapshot = store.getSnapshot(host.serverId);
    const timeoutAt = Date.now() + 100;
    while (
      snapshot?.probeByConnectionId.get("direct:lan:6767")?.status !== "unavailable" &&
      Date.now() < timeoutAt
    ) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      snapshot = store.getSnapshot(host.serverId);
    }

    expect(snapshot?.connectionStatus).toBe("connecting");
    expect(snapshot?.lastError).toBeNull();
    expect(snapshot?.probeByConnectionId.get("direct:lan:6767")).toEqual({
      status: "unavailable",
      latencyMs: null,
    });
  });

  it("renameHost updates label in memory", async () => {
    const store = new HostRuntimeStore({
      deps: {
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async ({ host }) => ({
          client: makeConnectedProbeClient(5) as unknown as DaemonClient,
          serverId: host.serverId,
          hostname: host.label ?? null,
        }),
        getClientId: async () => "cid_test_runtime",
      },
    });

    // upsertDirectConnection goes through setHostsAndSync, which both sets
    // this.hosts and syncs controllers — matching the real init path.
    await store.upsertDirectConnection({
      serverId: "srv_rename",
      endpoint: "lan:6767",
      label: "old name",
    });
    expect(store.getHosts().find((h) => h.serverId === "srv_rename")?.label).toBe("old name");

    // persistHosts may throw in test env (no AsyncStorage/window), but the
    // in-memory state should still be updated by setHostsAndSync.
    await store.renameHost("srv_rename", "new name").catch(() => undefined);

    const renamed = store.getHosts().find((h) => h.serverId === "srv_rename");
    expect(renamed?.label).toBe("new name");

    store.syncHosts([]);
  });

  it("preserves a manual host rename when desktop status re-advertises the daemon hostname", async () => {
    const advertisedHostname = "macbook-pro.local";
    const store = new HostRuntimeStore({
      deps: {
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async ({ host }) => ({
          client: makeConnectedProbeClient(5) as unknown as DaemonClient,
          serverId: host.serverId,
          hostname: advertisedHostname,
        }),
        getClientId: async () => "cid_test_runtime",
      },
      storage: createMemoryHostRuntimeStorage(),
    });

    try {
      await store.upsertConnectionFromListen({
        listenAddress: "127.0.0.1:6767",
        serverId: "srv_desktop",
        hostname: advertisedHostname,
      });
      await store.renameHost("srv_desktop", "mac-dev");

      await store.upsertConnectionFromListen({
        listenAddress: "127.0.0.1:6767",
        serverId: "srv_desktop",
        hostname: advertisedHostname,
      });

      expect(store.getHosts().find((h) => h.serverId === "srv_desktop")?.label).toBe("mac-dev");
    } finally {
      store.syncHosts([]);
    }
  });

  it("upsertDirectConnection stores SSL on the connection and password on the host", async () => {
    const store = new HostRuntimeStore({
      deps: {
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async ({ host }) => ({
          client: makeConnectedProbeClient(5) as unknown as DaemonClient,
          serverId: host.serverId,
          hostname: host.label ?? null,
        }),
        getClientId: async () => "cid_test_runtime",
      },
    });

    await store.upsertDirectConnection({
      serverId: "srv_tls_password",
      endpoint: "example.paseo.test:7443",
      useTls: true,
      password: "shared-secret",
      label: "tls host",
    });

    const host = store.getHosts().find((entry) => entry.serverId === "srv_tls_password");
    expect(host?.connections).toEqual([
      {
        id: "direct:example.paseo.test:7443",
        type: "directTcp",
        endpoint: "example.paseo.test:7443",
        useTls: true,
      },
    ]);
    expect(host?.password).toBe("shared-secret");

    store.syncHosts([]);
  });

  it("probeAndUpsertConnection learns the real server id before storing a direct host", async () => {
    const connection: HostConnection = {
      id: "direct:lan:6767",
      type: "directTcp",
      endpoint: "lan:6767",
    };
    const probeClient = makeConnectedProbeClient(5);
    const seenProbeHosts: string[] = [];
    const store = new HostRuntimeStore({
      deps: {
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async ({ host, connection: probedConnection }) => {
          seenProbeHosts.push(host.serverId);
          expect(probedConnection).toEqual(connection);
          return {
            client: probeClient as unknown as DaemonClient,
            serverId: "srv_real_direct",
            hostname: "mbp",
          };
        },
        getClientId: async () => "cid_test_runtime",
      },
    });

    const result = await store.probeAndUpsertConnection({ connection });

    expect(result.serverId).toBe("srv_real_direct");
    expect(result.hostname).toBe("mbp");
    expect(seenProbeHosts).toEqual([""]);
    expect(probeClient.isDisposed()).toBe(false);
    expect(store.getHosts()).toMatchObject([
      {
        serverId: "srv_real_direct",
        label: "mbp",
        connections: [connection],
      },
    ]);

    store.syncHosts([]);
  });

  it("probeAndUpsertConnection replaces a matching placeholder host with the real server id", async () => {
    const connection: HostConnection = {
      id: "direct:lan:6767",
      type: "directTcp",
      endpoint: "lan:6767",
    };
    const store = new HostRuntimeStore({
      deps: {
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async () => ({
          client: makeConnectedProbeClient(5) as unknown as DaemonClient,
          serverId: "srv_real_direct",
          hostname: "mbp",
        }),
        getClientId: async () => "cid_test_runtime",
      },
    });
    (
      store as unknown as {
        hosts: HostProfile[];
      }
    ).hosts = [
      makeHost({
        serverId: "local:lan:6767",
        label: "local:lan:6767",
        connections: [connection],
        preferredConnectionId: connection.id,
      }),
    ];

    await store.probeAndUpsertConnection({ connection });

    expect(store.getHosts().map((host) => host.serverId)).toEqual(["srv_real_direct"]);
    expect(store.getHosts()[0]?.label).toBe("mbp");

    store.syncHosts([]);
  });

  it("uses the advertised hostname when adding a relay host from a pairing offer", async () => {
    const store = createPairingStore({ hostname: "mbp" });
    answerHostConfirmations(store, true);

    await store.beginLinkPairing().submit(encodeOfferUrl(makeOffer()));

    const pairedHost = store.getHosts().find((host) => host.serverId === "srv_offer");
    expect(pairedHost?.label).toBe("mbp");

    store.syncHosts([]);
  });

  it("stores relay TLS from a pairing offer", async () => {
    const store = createPairingStore();
    answerHostConfirmations(store, true);

    await store
      .beginLinkPairing()
      .submit(
        encodeOfferUrl(makeOffer({ relay: { endpoint: "relay.example.com:443", useTls: true } })),
      );

    const pairedHost = store.getHosts().find((host) => host.serverId === "srv_offer");
    expect(pairedHost?.connections).toEqual([
      {
        id: "relay:wss:relay.example.com:443",
        type: "relay",
        relayEndpoint: "relay.example.com:443",
        useTls: true,
        daemonPublicKeyB64: "pk_test_offer",
      },
    ]);

    store.syncHosts([]);
  });

  it("uses TLS for old pairing URLs that omit relay TLS on port 443", async () => {
    const store = createPairingStore();
    answerHostConfirmations(store, true);
    const oldPairingUrl = encodeOfferUrl({
      v: 2,
      serverId: "srv_offer",
      daemonPublicKeyB64: "pk_test_offer",
      relay: { endpoint: "relay.paseo.sh:443" },
    });

    await store.beginLinkPairing().submitExternal(oldPairingUrl);

    const pairedHost = store.getHosts().find((host) => host.serverId === "srv_offer");
    expect(pairedHost?.connections).toEqual([
      {
        id: "relay:wss:relay.paseo.sh:443",
        type: "relay",
        relayEndpoint: "relay.paseo.sh:443",
        useTls: true,
        daemonPublicKeyB64: "pk_test_offer",
      },
    ]);

    store.syncHosts([]);
  });

  it("keeps a strict offer's security pin through both pairing paths and a reload", async () => {
    const storage = createMemoryHostRuntimeStorage();
    const store = createPairingStore({ storage });
    answerHostConfirmations(store, true);
    const strictOffer = (serverId: string): ConnectionOffer => ({
      ...makeOffer({ serverId, daemonPublicKeyB64: `pk_${serverId}` }),
      minimumSecurityMode: "protected",
    });

    await store.beginLinkPairing().submitExternal(encodeOfferUrl(strictOffer("srv_import")));
    await store.beginLinkPairing().submit(encodeOfferUrl(strictOffer("srv_pair")));

    const pinOf = (hosts: HostProfile[], serverId: string) =>
      relayPinOf(hosts.find((host) => host.serverId === serverId));
    expect(pinOf(store.getHosts(), "srv_import")).toBe("protected");
    expect(pinOf(store.getHosts(), "srv_pair")).toBe("protected");

    await waitForHostOnline(store, "srv_pair");
    const persisted = JSON.parse((await storage.getItem("@paseo:daemon-registry")) ?? "[]");
    expect(pinOf(persisted, "srv_import")).toBe("protected");
    expect(pinOf(persisted, "srv_pair")).toBe("protected");
    store.syncHosts([]);

    const reloaded = createPairingStore({ storage });
    const registryLoaded = onceHostListMatches(reloaded, () => reloaded.isHostRegistryLoaded());
    reloaded.boot();
    await registryLoaded;
    expect(pinOf(reloaded.getHosts(), "srv_import")).toBe("protected");
    expect(pinOf(reloaded.getHosts(), "srv_pair")).toBe("protected");

    reloaded.syncHosts([]);
  });

  it("learns the security pin from an adopted probe client and keeps it across a reload", async () => {
    const relay: HostConnection = {
      id: "relay:relay.paseo.sh:443",
      type: "relay",
      relayEndpoint: "relay.paseo.sh:443",
      daemonPublicKeyB64: "pk_saved",
    };
    const host = makeHost({
      serverId: "srv_saved",
      connections: [relay],
      preferredConnectionId: relay.id,
    });
    const storage = createMemoryHostRuntimeStorage({
      "@paseo:daemon-registry": JSON.stringify([host]),
      "@paseo:e2e": "1",
    });
    const store = createPairingStore({ storage, probeSecurityFloor: "protected" });

    store.boot();
    await waitForHostOnline(store, "srv_saved");
    const pinned = onceHostListMatches(
      store,
      () => relayPinOf(store.getHosts()[0]) === "protected",
    );
    await pinned;

    const activeClient = store.getSnapshot("srv_saved")?.client as unknown as FakeDaemonClient;
    expect(activeClient.relaySecurityFloor).toBe("protected");
    expect(activeClient.isDisposed()).toBe(false);
    const persisted = JSON.parse((await storage.getItem("@paseo:daemon-registry")) ?? "[]");
    expect(persisted[0]?.connections[0]?.minimumSecurityMode).toBe("protected");
    store.syncHosts([]);

    const reloaded = createPairingStore({ storage, probeSecurityFloor: "legacy" });
    const registryLoaded = onceHostListMatches(reloaded, () => reloaded.isHostRegistryLoaded());
    reloaded.boot();
    await registryLoaded;
    expect(relayPinOf(reloaded.getHosts()[0])).toBe("protected");

    reloaded.syncHosts([]);
  });

  it("learns the security pin for a host paired from an old offer once it goes online", async () => {
    const storage = createMemoryHostRuntimeStorage();
    const store = createPairingStore({ storage, probeSecurityFloor: "protected" });
    answerHostConfirmations(store, true);

    await store.beginLinkPairing().submit(encodeOfferUrl(makeOffer()));
    await waitForHostOnline(store, "srv_offer");
    await onceHostListMatches(store, () => relayPinOf(store.getHosts()[0]) === "protected");

    const persisted = JSON.parse((await storage.getItem("@paseo:daemon-registry")) ?? "[]");
    expect(persisted[0]?.connections[0]?.minimumSecurityMode).toBe("protected");

    store.syncHosts([]);
  });

  it("probes a pairing link immediately and saves only after admission", async () => {
    const store = createPairingStore({ password: "correct-password" });
    answerHostConfirmations(store, true);
    const offerUrl = encodeOfferUrl(makeOffer());
    const pairing = store.beginLinkPairing();

    await expect(pairing.submit(offerUrl)).resolves.toMatchObject({ status: "password_required" });
    expect(store.getHosts()).toHaveLength(0);
    const result = await pairing.submit(offerUrl, "correct-password");
    expect(result).toMatchObject({ status: "connected", serverId: "srv_offer" });
    expect(store.getHosts()[0]?.password).toBe("correct-password");
    store.syncHosts([]);
  });

  it("asks before a pairing link adds a new host, and Cancel saves and connects nothing", async () => {
    const connectAttempts: string[] = [];
    const store = createPairingStore({ connectAttempts });
    const requests = answerHostConfirmations(store, false);
    const offerUrl = encodeOfferUrl(makeOffer());
    const relayLink = "relay://relay.example:443/srv_relay?key=AAAA&ssl=true";

    // An opened or scanned link, then the pair-link and add-host modals.
    await expect(store.beginLinkPairing().submitExternal(offerUrl)).resolves.toEqual({
      status: "cancelled",
    });
    await expect(store.beginLinkPairing().submit(offerUrl)).resolves.toEqual({
      status: "cancelled",
    });
    await expect(store.beginLinkPairing().submit(relayLink)).resolves.toEqual({
      status: "cancelled",
    });

    expect(requests).toEqual([
      ...Array.from({ length: 2 }, () => ({
        id: expect.any(Number),
        serverId: "srv_offer",
        keyFingerprint: "pkte stof fer",
        relayEndpoint: "relay.paseo.sh:443",
        kind: "newHost",
      })),
      {
        id: expect.any(Number),
        serverId: "srv_relay",
        keyFingerprint: "AAAA",
        relayEndpoint: "relay.example:443",
        kind: "newHost",
      },
    ]);
    expect(store.getHosts()).toEqual([]);
    expect(connectAttempts).toEqual([]);
    store.syncHosts([]);
  });

  it("connects a saved host from a matching pairing link without asking", async () => {
    const store = createPairingStore();
    const requests = answerHostConfirmations(store, true);
    const offerUrl = encodeOfferUrl(makeOffer());
    await store.beginLinkPairing().submit(offerUrl);
    expect(requests).toHaveLength(1);

    await expect(store.beginLinkPairing().submitExternal(offerUrl)).resolves.toMatchObject({
      status: "connected",
      serverId: "srv_offer",
    });
    await expect(store.beginLinkPairing().submit(offerUrl)).resolves.toMatchObject({
      status: "connected",
    });

    expect(requests).toHaveLength(1);
    expect(store.getHosts()).toHaveLength(1);
    store.syncHosts([]);
  });

  it("asks when a pairing link changes a saved host's key, relay, or TLS setting", async () => {
    const store = createPairingStore();
    const requests = answerHostConfirmations(store, (_request, index) => index === 0);
    await store.beginLinkPairing().submit(encodeOfferUrl(makeOffer()));
    const savedHosts = store.getHosts();

    const changedLinks = [
      makeOffer({ daemonPublicKeyB64: "pk_other_key" }),
      makeOffer({ relay: { endpoint: "relay.example:443", useTls: false } }),
      makeOffer({ relay: { endpoint: "relay.paseo.sh:443", useTls: true } }),
    ].map(encodeOfferUrl);
    for (const link of changedLinks) {
      await expect(store.beginLinkPairing().submitExternal(link)).resolves.toEqual({
        status: "cancelled",
      });
      await expect(store.beginLinkPairing().submit(link)).resolves.toEqual({
        status: "cancelled",
      });
    }

    expect(requests.map((request) => request.kind)).toEqual([
      "newHost",
      "keyChanged",
      "keyChanged",
      ...Array.from({ length: 4 }, () => "changedConnection"),
    ]);
    expect(store.getHosts()).toEqual(savedHosts);
    store.syncHosts([]);
  });

  describe("a pairing link that carries a login for a saved host", () => {
    const { storage: savedStorage } = savedRelayHost("pk_test_offer");
    const inviteLink = encodeOfferUrl({ ...makeOffer(), invite: "paseo_inv_test" });
    const passwordLink =
      "relay://relay.paseo.sh:443/srv_offer?key=pk_test_offer&ssl=false&password=link-secret";

    const invited = { password: undefined, invite: "paseo_inv_test" };
    const passworded = { password: "link-secret", invite: undefined };
    const externalLinks = [
      ["invite", inviteLink, invited],
      ["password", passwordLink, passworded],
    ] as const;

    it.each(externalLinks)(
      "asks before an opened %s link replaces the saved login, and Cancel sends nothing",
      async (_name, link, login) => {
        const relayDials: RelayDial[] = [];
        const store = createPairingStore({ storage: savedStorage(), relayDials });
        const requests = answerHostConfirmations(store, false);

        await expect(store.beginLinkPairing().submitExternal(link)).resolves.toEqual({
          status: "cancelled",
        });

        expect(requests).toEqual([
          {
            id: expect.any(Number),
            kind: "replaceLogin",
            serverId: "srv_offer",
            savedLabel: "MacBook Pro",
            keyFingerprint: "pkte stof fer",
            relayEndpoint: "relay.paseo.sh:443",
          },
        ]);
        // The saved route is still probed in the background, with the saved password only.
        expect(relayDials).not.toContainEqual({ daemonPublicKeyB64: "pk_test_offer", ...login });
        expect(store.getHosts()[0]?.password).toBe("saved-secret");
        store.syncHosts([]);
      },
    );

    it.each(externalLinks)(
      "signs in with the login of an opened %s link once confirmed",
      async (_name, link, login) => {
        const relayDials: RelayDial[] = [];
        const store = createPairingStore({ storage: savedStorage(), relayDials });
        answerHostConfirmations(store, true);

        await expect(store.beginLinkPairing().submitExternal(link)).resolves.toMatchObject({
          status: "connected",
          serverId: "srv_offer",
        });

        expect(relayDials).toContainEqual({ daemonPublicKeyB64: "pk_test_offer", ...login });
        store.syncHosts([]);
      },
    );

    it.each([
      ["invite", inviteLink],
      ["password", passwordLink],
    ])("does not ask about a pasted %s link", async (_name, link) => {
      const store = createPairingStore({ storage: savedStorage() });
      const requests = answerHostConfirmations(store, false);

      await expect(store.beginLinkPairing().submit(link)).resolves.toMatchObject({
        status: "connected",
        serverId: "srv_offer",
      });

      expect(requests).toEqual([]);
      store.syncHosts([]);
    });
  });

  describe("a pairing link with a different key for a saved host", () => {
    const { relay: savedRelay, storage: savedStorage } = savedRelayHost("pk_saved_key");

    it.each([
      ["the same relay", "relay.paseo.sh:443"],
      ["another relay", "relay.example:443"],
    ])(
      "through %s warns, replaces the identity, and never sends the saved password",
      async (_name, endpoint) => {
        const relayDials: Array<{ daemonPublicKeyB64: string; password: string | undefined }> = [];
        const store = createPairingStore({ storage: savedStorage(), relayDials });
        const requests = answerHostConfirmations(store, true);
        const link = encodeOfferUrl(
          makeOffer({ daemonPublicKeyB64: "pk_new_key", relay: { endpoint, useTls: false } }),
        );

        await expect(store.beginLinkPairing().submit(link)).resolves.toMatchObject({
          status: "connected",
          serverId: "srv_offer",
        });
        await waitForHostOnline(store, "srv_offer");

        expect(requests).toEqual([
          {
            id: expect.any(Number),
            kind: "keyChanged",
            serverId: "srv_offer",
            savedLabel: "MacBook Pro",
            savedKeyFingerprint: "pksa vedk ey",
            keyFingerprint: "pkne wkey",
            relayEndpoint: endpoint,
          },
        ]);
        const host = store.getHosts()[0];
        expect(host?.password).toBeUndefined();
        expect(host?.connections).toEqual([
          {
            ...savedRelay,
            id: `relay:${endpoint}`,
            relayEndpoint: endpoint,
            daemonPublicKeyB64: "pk_new_key",
          },
        ]);
        expect(relayDials).toContainEqual({
          daemonPublicKeyB64: "pk_new_key",
          password: undefined,
        });
        expect(relayDials).not.toContainEqual({
          daemonPublicKeyB64: "pk_new_key",
          password: "saved-secret",
        });
        store.syncHosts([]);
      },
    );

    it("through an opened link replaces the identity too", async () => {
      const relayDials: Array<{ daemonPublicKeyB64: string; password: string | undefined }> = [];
      const store = createPairingStore({ storage: savedStorage(), relayDials });
      answerHostConfirmations(store, true);

      await store
        .beginLinkPairing()
        .submitExternal(encodeOfferUrl(makeOffer({ daemonPublicKeyB64: "pk_new_key" })));
      await waitForHostOnline(store, "srv_offer");

      expect(store.getHosts()[0]?.password).toBeUndefined();
      expect(relayDials).not.toContainEqual({
        daemonPublicKeyB64: "pk_new_key",
        password: "saved-secret",
      });
      store.syncHosts([]);
    });

    it("keeps the saved identity and password when the warning is cancelled", async () => {
      const store = createPairingStore({ storage: savedStorage() });
      answerHostConfirmations(store, false);

      await expect(
        store
          .beginLinkPairing()
          .submitExternal(encodeOfferUrl(makeOffer({ daemonPublicKeyB64: "pk_new_key" }))),
      ).resolves.toEqual({ status: "cancelled" });

      expect(store.getHosts()[0]).toMatchObject({
        password: "saved-secret",
        connections: [savedRelay],
      });
      store.syncHosts([]);
    });

    it("asks about a changed connection and keeps the password when only the relay differs", async () => {
      const relayDials: Array<{ daemonPublicKeyB64: string; password: string | undefined }> = [];
      const store = createPairingStore({ storage: savedStorage(), relayDials });
      const requests = answerHostConfirmations(store, true);

      await store.beginLinkPairing().submitExternal(
        encodeOfferUrl(
          makeOffer({
            daemonPublicKeyB64: "pk_saved_key",
            relay: { endpoint: "relay.example:443", useTls: false },
          }),
        ),
      );

      expect(requests).toEqual([
        {
          id: expect.any(Number),
          kind: "changedConnection",
          serverId: "srv_offer",
          savedLabel: "MacBook Pro",
          keyFingerprint: "pksa vedk ey",
          relayEndpoint: "relay.example:443",
        },
      ]);
      expect(store.getHosts()[0]?.password).toBe("saved-secret");
      expect(store.getHosts()[0]?.connections).toMatchObject([
        { id: "relay:relay.paseo.sh:443" },
        { id: "relay:relay.example:443" },
      ]);
      store.syncHosts([]);
    });

    it("uses calm changedConnection, updates routeId in place, and keeps password + security pin when v3 offer rotates routeId", async () => {
      const routeA = "rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq";
      const routeB = "rt-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const savedV3Relay: HostConnection = {
        id: "relay:wss:relay.paseo.sh:443",
        type: "relay",
        relayEndpoint: "relay.paseo.sh:443",
        useTls: true,
        daemonPublicKeyB64: "pk_saved_key",
        routeId: routeA,
        minimumSecurityMode: "protected",
      };
      const storage = createMemoryHostRuntimeStorage({
        "@paseo:daemon-registry": JSON.stringify([
          makeHost({
            serverId: "srv_offer",
            label: "MacBook Pro",
            password: "saved-secret",
            connections: [savedV3Relay],
            preferredConnectionId: savedV3Relay.id,
          }),
        ]),
        "@paseo:e2e": "1",
      });
      const dialedConnections: HostConnection[] = [];
      const probeDials: Array<{ connection: HostConnection; password: string | undefined }> = [];
      const store = new HostRuntimeStore({
        storage,
        deps: {
          createClient: ({ connection }) => {
            dialedConnections.push(connection);
            return new FakeDaemonClient() as unknown as DaemonClient;
          },
          connectToDaemon: async ({ host, connection }) => {
            dialedConnections.push(connection);
            probeDials.push({ connection, password: host.password });
            if (host.password !== "saved-secret") {
              throw new DaemonAuthenticationError("password_required");
            }
            const client = makeConnectedProbeClient(5);
            return {
              client: client as unknown as DaemonClient,
              serverId: host.serverId,
              hostname: "MacBook Pro",
            };
          },
          getClientId: async () => "cid_pairing",
          readInitialConnectionHint: () => null,
        },
      });
      const requests = answerHostConfirmations(store, true);

      const rotatedOfferUrl = encodeOfferUrl({
        v: 3,
        serverId: "srv_offer",
        daemonPublicKeyB64: "pk_saved_key",
        relay: { endpoint: "relay.paseo.sh:443", useTls: true, routeId: routeB },
      });

      await expect(store.beginLinkPairing().submit(rotatedOfferUrl)).resolves.toMatchObject({
        status: "connected",
        serverId: "srv_offer",
      });
      await waitForHostOnline(store, "srv_offer");

      expect(requests).toEqual([
        {
          id: expect.any(Number),
          kind: "changedConnection",
          serverId: "srv_offer",
          savedLabel: "MacBook Pro",
          keyFingerprint: "pksa vedk ey",
          relayEndpoint: "relay.paseo.sh:443",
        },
      ]);
      expect(probeDials).toContainEqual({
        connection: { ...savedV3Relay, routeId: routeB },
        password: "saved-secret",
      });
      const host = store.getHosts()[0];
      expect(host?.password).toBe("saved-secret");
      expect(host?.connections).toEqual([
        {
          ...savedV3Relay,
          routeId: routeB,
        },
      ]);
      expect(dialedConnections).toContainEqual({
        ...savedV3Relay,
        routeId: routeB,
      });
      store.syncHosts([]);
    });

    it("upgrades saved v2 relay connection to v3 routeId via calm changedConnection while preserving password and security pin", async () => {
      const routeId = "rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq";
      const savedV2Relay: HostConnection = {
        id: "relay:wss:relay.paseo.sh:443",
        type: "relay",
        relayEndpoint: "relay.paseo.sh:443",
        useTls: true,
        daemonPublicKeyB64: "pk_saved_key",
        minimumSecurityMode: "protected",
      };
      const storage = createMemoryHostRuntimeStorage({
        "@paseo:daemon-registry": JSON.stringify([
          makeHost({
            serverId: "srv_offer",
            label: "MacBook Pro",
            password: "saved-secret",
            connections: [savedV2Relay],
            preferredConnectionId: savedV2Relay.id,
          }),
        ]),
        "@paseo:e2e": "1",
      });
      const dialedConnections: HostConnection[] = [];
      const store = new HostRuntimeStore({
        storage,
        deps: {
          createClient: ({ connection }) => {
            dialedConnections.push(connection);
            return new FakeDaemonClient() as unknown as DaemonClient;
          },
          connectToDaemon: async ({ host, connection }) => {
            dialedConnections.push(connection);
            return {
              client: makeConnectedProbeClient(5) as unknown as DaemonClient,
              serverId: host.serverId,
              hostname: "MacBook Pro",
            };
          },
          getClientId: async () => "cid_pairing",
          readInitialConnectionHint: () => null,
        },
      });
      const requests = answerHostConfirmations(store, true);

      const v3OfferUrl = encodeOfferUrl({
        v: 3,
        serverId: "srv_offer",
        daemonPublicKeyB64: "pk_saved_key",
        relay: { endpoint: "relay.paseo.sh:443", useTls: true, routeId },
      });

      await expect(store.beginLinkPairing().submit(v3OfferUrl)).resolves.toMatchObject({
        status: "connected",
        serverId: "srv_offer",
      });
      await waitForHostOnline(store, "srv_offer");

      expect(requests).toMatchObject([{ kind: "changedConnection" }]);
      const host = store.getHosts()[0];
      expect(host?.password).toBe("saved-secret");
      expect(host?.connections).toEqual([{ ...savedV2Relay, routeId }]);
      expect(dialedConnections).toContainEqual({ ...savedV2Relay, routeId });
      store.syncHosts([]);
    });

    it("handles saved v3 relay connection receiving a v2 offer via calm changedConnection, clearing routeId and preserving password and security pin", async () => {
      const routeId = "rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq";
      const savedV3Relay: HostConnection = {
        id: "relay:wss:relay.paseo.sh:443",
        type: "relay",
        relayEndpoint: "relay.paseo.sh:443",
        useTls: true,
        daemonPublicKeyB64: "pk_saved_key",
        routeId,
        minimumSecurityMode: "protected",
      };
      const storage = createMemoryHostRuntimeStorage({
        "@paseo:daemon-registry": JSON.stringify([
          makeHost({
            serverId: "srv_offer",
            label: "MacBook Pro",
            password: "saved-secret",
            connections: [savedV3Relay],
            preferredConnectionId: savedV3Relay.id,
          }),
        ]),
        "@paseo:e2e": "1",
      });
      const dialedConnections: HostConnection[] = [];
      const store = new HostRuntimeStore({
        storage,
        deps: {
          createClient: ({ connection }) => {
            dialedConnections.push(connection);
            return new FakeDaemonClient() as unknown as DaemonClient;
          },
          connectToDaemon: async ({ host, connection }) => {
            dialedConnections.push(connection);
            return {
              client: makeConnectedProbeClient(5) as unknown as DaemonClient,
              serverId: host.serverId,
              hostname: "MacBook Pro",
            };
          },
          getClientId: async () => "cid_pairing",
          readInitialConnectionHint: () => null,
        },
      });
      const requests = answerHostConfirmations(store, true);

      const v2OfferUrl = encodeOfferUrl({
        v: 2,
        serverId: "srv_offer",
        daemonPublicKeyB64: "pk_saved_key",
        relay: { endpoint: "relay.paseo.sh:443", useTls: true },
      });

      await expect(store.beginLinkPairing().submit(v2OfferUrl)).resolves.toMatchObject({
        status: "connected",
        serverId: "srv_offer",
      });
      await waitForHostOnline(store, "srv_offer");

      expect(requests).toMatchObject([{ kind: "changedConnection" }]);
      const host = store.getHosts()[0];
      expect(host?.password).toBe("saved-secret");
      const expectedLegacy: HostConnection = {
        id: "relay:wss:relay.paseo.sh:443",
        type: "relay",
        relayEndpoint: "relay.paseo.sh:443",
        useTls: true,
        daemonPublicKeyB64: "pk_saved_key",
        minimumSecurityMode: "protected",
      };
      expect(host?.connections).toEqual([expectedLegacy]);
      expect(dialedConnections).toContainEqual(expectedLegacy);
      store.syncHosts([]);
    });

    it("still triggers red keyChanged and wipes saved password when v3 offer has a different key", async () => {
      const routeA = "rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq";
      const routeB = "rt-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const savedV3Relay: HostConnection = {
        id: "relay:wss:relay.paseo.sh:443",
        type: "relay",
        relayEndpoint: "relay.paseo.sh:443",
        useTls: true,
        daemonPublicKeyB64: "pk_saved_key",
        routeId: routeA,
        minimumSecurityMode: "protected",
      };
      const storage = createMemoryHostRuntimeStorage({
        "@paseo:daemon-registry": JSON.stringify([
          makeHost({
            serverId: "srv_offer",
            label: "MacBook Pro",
            password: "saved-secret",
            connections: [savedV3Relay],
            preferredConnectionId: savedV3Relay.id,
          }),
        ]),
        "@paseo:e2e": "1",
      });
      const relayDials: Array<{ daemonPublicKeyB64: string; password: string | undefined }> = [];
      const store = createPairingStore({ storage, relayDials });
      const requests = answerHostConfirmations(store, true);

      const differentKeyUri = `relay://relay.paseo.sh:443/srv_offer?key=pk_new_key&route=${routeB}&ssl=true&security=protected`;
      await expect(store.beginLinkPairing().submitExternal(differentKeyUri)).resolves.toMatchObject(
        {
          status: "connected",
          serverId: "srv_offer",
        },
      );
      await waitForHostOnline(store, "srv_offer");

      expect(requests).toEqual([
        {
          id: expect.any(Number),
          kind: "keyChanged",
          serverId: "srv_offer",
          savedLabel: "MacBook Pro",
          savedKeyFingerprint: "pksa vedk ey",
          keyFingerprint: "pkne wkey",
          relayEndpoint: "relay.paseo.sh:443",
        },
      ]);
      expect(store.getHosts()[0]?.password).toBeUndefined();
      expect(store.getHosts()[0]?.connections).toEqual([
        {
          ...savedV3Relay,
          daemonPublicKeyB64: "pk_new_key",
          routeId: routeB,
        },
      ]);
      expect(relayDials).not.toContainEqual({
        daemonPublicKeyB64: "pk_new_key",
        password: "saved-secret",
      });
      store.syncHosts([]);
    });

    it("does not send a direct-only host's saved password when probing an unverified relay key", async () => {
      const routeId = "rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq";
      const directOnly: HostConnection = {
        id: "direct:127.0.0.1:6767",
        type: "directTcp",
        endpoint: "127.0.0.1:6767",
      };
      const storage = createMemoryHostRuntimeStorage({
        "@paseo:daemon-registry": JSON.stringify([
          makeHost({
            serverId: "srv_offer",
            label: "MacBook Pro",
            password: "saved-secret",
            connections: [directOnly],
            preferredConnectionId: directOnly.id,
          }),
        ]),
        "@paseo:e2e": "1",
      });
      const relayDials: Array<{ daemonPublicKeyB64: string; password: string | undefined }> = [];
      const store = createPairingStore({ storage, relayDials, password: "saved-secret" });
      answerHostConfirmations(store, true);

      const v3OfferUrl = encodeOfferUrl({
        v: 3,
        serverId: "srv_offer",
        daemonPublicKeyB64: "pk_unverified_relay",
        relay: { endpoint: "relay.paseo.sh:443", useTls: true, routeId },
      });
      await expect(store.beginLinkPairing().submit(v3OfferUrl)).resolves.toMatchObject({
        status: "password_required",
      });
      expect(relayDials).toEqual([
        {
          daemonPublicKeyB64: "pk_unverified_relay",
          password: undefined,
        },
      ]);
      store.syncHosts([]);
    });

    it("does not send saved password during probe when saved profile has mixed relay keys", async () => {
      const routeId = "rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq";
      const matchingRelay: HostConnection = {
        id: "relay:wss:relay.paseo.sh:443",
        type: "relay",
        relayEndpoint: "relay.paseo.sh:443",
        useTls: true,
        daemonPublicKeyB64: "pk_saved_key",
      };
      const conflictingRelay: HostConnection = {
        id: "relay:wss:other.paseo.sh:443",
        type: "relay",
        relayEndpoint: "other.paseo.sh:443",
        useTls: true,
        daemonPublicKeyB64: "pk_other_key",
      };
      const storage = createMemoryHostRuntimeStorage({
        "@paseo:daemon-registry": JSON.stringify([
          makeHost({
            serverId: "srv_offer",
            label: "MacBook Pro",
            password: "saved-secret",
            connections: [matchingRelay, conflictingRelay],
            preferredConnectionId: matchingRelay.id,
          }),
        ]),
        "@paseo:e2e": "1",
      });
      const relayDials: Array<{ daemonPublicKeyB64: string; password: string | undefined }> = [];
      const store = createPairingStore({ storage, relayDials, password: "saved-secret" });
      answerHostConfirmations(store, true);

      const v3OfferUrl = encodeOfferUrl({
        v: 3,
        serverId: "srv_offer",
        daemonPublicKeyB64: "pk_saved_key",
        relay: { endpoint: "relay.paseo.sh:443", useTls: true, routeId },
      });
      await expect(store.beginLinkPairing().submit(v3OfferUrl)).resolves.toMatchObject({
        status: "password_required",
      });
      expect(relayDials).toContainEqual({
        daemonPublicKeyB64: "pk_saved_key",
        password: undefined,
      });
      store.syncHosts([]);
    });
  });

  it("asks once per pairing flow and link when the host asks for a password", async () => {
    const store = createPairingStore({ password: "correct-password" });
    const requests = answerHostConfirmations(store, (_request, index) => index < 2);
    const offerUrl = encodeOfferUrl(makeOffer());
    const pairing = store.beginLinkPairing();

    await expect(pairing.submit(offerUrl)).resolves.toMatchObject({ status: "password_required" });
    await expect(pairing.submit(offerUrl, "wrong-password")).resolves.toMatchObject({
      status: "password_required",
    });
    expect(requests).toHaveLength(1);

    // A new pairing flow for the same link asks again.
    await expect(
      store.beginLinkPairing().submit(offerUrl, "wrong-password"),
    ).resolves.toMatchObject({ status: "password_required" });
    expect(requests).toHaveLength(2);

    await expect(pairing.submit(offerUrl, "correct-password")).resolves.toMatchObject({
      status: "connected",
    });
    expect(requests).toHaveLength(2);
    expect(store.getHosts()[0]).toMatchObject({
      serverId: "srv_offer",
      password: "correct-password",
    });

    // A different link in the same flow asks again.
    const otherKeyUrl = encodeOfferUrl(makeOffer({ daemonPublicKeyB64: "pk_other_key" }));
    await expect(pairing.submit(otherKeyUrl, "correct-password")).resolves.toEqual({
      status: "cancelled",
    });
    expect(requests).toHaveLength(3);
    store.syncHosts([]);
  });

  it("continues a scanned link's password retry without asking again", async () => {
    const store = createPairingStore({ password: "correct-password" });
    const requests = answerHostConfirmations(store, true);
    const link = "relay://relay.example:443/srv_pair?key=AAAA&ssl=true";

    const pairing = store.beginLinkPairing();
    await expect(pairing.submitExternal(link)).resolves.toMatchObject({
      status: "password_required",
    });
    expect(store.getHosts()).toHaveLength(0);

    await pairing.submit(link, "correct-password");
    expect(requests).toHaveLength(1);
    expect(store.getHosts()[0]).toMatchObject({
      serverId: "srv_pair",
      password: "correct-password",
    });
    store.syncHosts([]);
  });

  it("keeps a host confirmation pending until it is answered, and a newer one cancels it", async () => {
    const store = createPairingStore();
    const first = store.beginLinkPairing().submitExternal(encodeOfferUrl(makeOffer()));
    await vi.waitFor(() =>
      expect(store.getPendingHostConfirmation()).toMatchObject({ serverId: "srv_offer" }),
    );

    const second = store
      .beginLinkPairing()
      .submitExternal(encodeOfferUrl(makeOffer({ serverId: "srv_second" })));
    await expect(first).resolves.toEqual({ status: "cancelled" });
    await vi.waitFor(() =>
      expect(store.getPendingHostConfirmation()).toMatchObject({ serverId: "srv_second" }),
    );

    store.answerHostConfirmation(requirePendingConfirmation(store).id, true);
    await expect(second).resolves.toMatchObject({ status: "connected", serverId: "srv_second" });
    expect(store.getPendingHostConfirmation()).toBeNull();
    expect(store.getHosts().map((host) => host.serverId)).toEqual(["srv_second"]);
    store.syncHosts([]);
  });

  it("ignores an answer for a host confirmation that a newer one replaced", async () => {
    const store = createPairingStore();
    const first = store.beginLinkPairing().submitExternal(encodeOfferUrl(makeOffer()));
    await vi.waitFor(() =>
      expect(store.getPendingHostConfirmation()).toMatchObject({ serverId: "srv_offer" }),
    );
    const firstRequest = requirePendingConfirmation(store);
    const second = store
      .beginLinkPairing()
      .submitExternal(encodeOfferUrl(makeOffer({ serverId: "srv_second" })));
    await expect(first).resolves.toEqual({ status: "cancelled" });

    // Connect tapped on the first sheet as the second link arrives.
    store.answerHostConfirmation(firstRequest.id, true);

    const secondRequest = requirePendingConfirmation(store);
    expect(secondRequest.serverId).toBe("srv_second");
    store.answerHostConfirmation(secondRequest.id, false);
    await expect(second).resolves.toEqual({ status: "cancelled" });
    expect(store.getHosts()).toEqual([]);
  });

  it("waits for saved hosts to load before deciding whether a pairing link asks", async () => {
    const savedHost = makeHost({
      serverId: "srv_offer",
      connections: [
        {
          id: "relay:relay.paseo.sh:443",
          type: "relay",
          relayEndpoint: "relay.paseo.sh:443",
          useTls: false,
          daemonPublicKeyB64: "pk_test_offer",
        },
      ],
    });
    const store = createPairingStore({
      storage: createMemoryHostRuntimeStorage({
        "@paseo:daemon-registry": JSON.stringify([savedHost]),
        "@paseo:e2e": "1",
      }),
    });
    const requests = answerHostConfirmations(store, true);

    await expect(
      store.beginLinkPairing().submitExternal(encodeOfferUrl(makeOffer())),
    ).resolves.toMatchObject({ status: "connected", serverId: "srv_offer" });

    expect(requests).toEqual([]);
    expect(store.getHosts().map((host) => host.serverId)).toEqual(["srv_offer"]);
    store.syncHosts([]);
  });

  it("adds hosts by address and the default localhost without asking", async () => {
    const store = createPairingStore({
      serverIdForHost: (host) =>
        host.connections[0]?.type === "directTcp" ? `srv_${host.connections[0].endpoint}` : "",
    });
    const requests = answerHostConfirmations(store, false);

    await store.boot();
    await store.probeAndUpsertDirectConnection({ endpoint: "10.0.0.5:6767" });

    expect(requests).toEqual([]);
    expect(store.getHosts().map((host) => host.serverId)).toEqual([
      "srv_localhost:6767",
      "srv_10.0.0.5:6767",
    ]);
    store.syncHosts([]);
  });

  it("authenticates Remote SSH probes with the entered daemon password and stores it verbatim", async () => {
    const store = createPairingStore({
      password: " s3cret ",
      serverIdForHost: (host) => (host.connections[0]?.type === "remoteSsh" ? "srv_ssh" : ""),
    });
    answerHostConfirmations(store, false);

    await store.boot();
    await store.probeAndUpsertRemoteSshConnection({
      host: "deploy@example.com",
      password: " s3cret ",
    });

    const host = store.getHosts().find((entry) => entry.serverId === "srv_ssh");
    expect(host?.password).toBe(" s3cret ");
    expect(host?.connections[0]).toMatchObject({
      type: "remoteSsh",
      host: "deploy@example.com",
    });

    // The fix promises the saved password is sent on every connection: a later
    // cycle must authenticate from the stored profile alone.
    await store.runProbeCycleNow("srv_ssh");
    await waitForHostOnline(store, "srv_ssh");
    store.syncHosts([]);
  });

  it("rejects Remote SSH probes without the daemon password, the way the daemon does", async () => {
    const store = createPairingStore({
      password: "s3cret",
      serverIdForHost: (host) => (host.connections[0]?.type === "remoteSsh" ? "srv_ssh" : ""),
    });
    answerHostConfirmations(store, false);

    await store.boot();
    const failure = await store
      .probeAndUpsertRemoteSshConnection({ host: "deploy@example.com" })
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(failure).toBeInstanceOf(DaemonAuthenticationError);
    expect((failure as DaemonAuthenticationError).reason).toBe("password_required");
    expect(store.getHosts().find((entry) => entry.serverId === "srv_ssh")).toBeUndefined();
    store.syncHosts([]);
  });

  it("preserves the existing host label when re-pairing an existing relay host", async () => {
    const store = createPairingStore({ hostname: "mbp" });
    answerHostConfirmations(store, true);

    await store.beginLinkPairing().submit(encodeOfferUrl(makeOffer()));
    await store.renameHost("srv_offer", "Custom name");

    await store.beginLinkPairing().submit(encodeOfferUrl(makeOffer()));

    const pairedHost = store.getHosts().find((host) => host.serverId === "srv_offer");
    expect(pairedHost?.label).toBe("Custom name");

    store.syncHosts([]);
  });
});

describe("HostRuntimeStore reloading a chat", () => {
  it("shows the host's rows, not the answer to a read sent before the reload", async () => {
    const host = makeHost();
    const agentId = "agent-reloaded";
    const client = new FakeDaemonClient();
    const reads: ReturnType<typeof createDeferred<TimelineResponsePayload>>[] = [];
    client.fetchAgentTimeline = () => {
      const read = createDeferred<TimelineResponsePayload>();
      reads.push(read);
      return read.promise;
    };
    const page = (text: string): TimelineResponsePayload => {
      const history = createTestTimelineProjection("claude");
      const item = { type: "assistant_message" as const, text, messageId: "reply" };
      history.append({ seq: 1, item, turnId: "turn", timestamp: "2026-12-27T10:00:00.000Z" });
      const request = planTimelineTailFetch();
      return answerTimelineRead({
        history,
        head: 1,
        request,
        limit: request.limit,
        epoch: "epoch-1",
        agentId,
        agent: null,
      });
    };
    const store = new HostRuntimeStore({
      storage: createMemoryHostRuntimeStorage(),
      deps: {
        createClient: () => client as unknown as DaemonClient,
        connectToDaemon: async () => {
          client.setConnectionState({ status: "connected" });
          return {
            client: client as unknown as DaemonClient,
            serverId: host.serverId,
            hostname: null,
          };
        },
        getClientId: async () => "cid_test_runtime",
      },
    });
    onTestFinished(() => {
      store.syncHosts([]);
      useSessionStore.getState().clearSession(host.serverId);
    });
    store.syncHosts([host]);
    await waitForHostOnline(store, host.serverId);
    const owner = store.createViewedTimelineOwner(host.serverId, {
      afterPaint: createManualAfterPaintScheduler(),
      canCheckFreshness: () => false,
      observe: () => ({ ready: new Promise(() => undefined), release: async () => undefined }),
      fetchPage: () => new Promise(() => undefined),
      fetchLatestTail: async () => undefined,
      reportError: () => undefined,
    });
    onTestFinished(() => owner.dispose());
    useSessionStore.getState().setViewedTimelineSync(host.serverId, owner);
    owner.replaceVisibleAgentIds("test", [agentId]);
    const shownText = () => {
      const session = useSessionStore.getState().sessions[host.serverId];
      return session?.agentStreamTail.get(agentId)?.map((item) => "text" in item && item.text);
    };

    const earlier = store.fetchAgentTimeline(host.serverId, agentId, planTimelineTailFetch());
    const reload = store.replaceAgentTimeline(host.serverId, agentId);
    expect(reads).toHaveLength(2);
    reads[0].resolve(page("damaged"));
    await earlier;
    expect(shownText()).toEqual(["damaged"]);
    reads[1].resolve(page("repaired"));
    await reload;
    expect(shownText()).toEqual(["repaired"]);
  });

  it("prefetches a timeline page without mutating the session store and reports apply outcomes", async () => {
    const host = makeHost();
    const agentId = "agent-prefetch";
    const client = new FakeDaemonClient();
    const reads: ReturnType<typeof createDeferred<TimelineResponsePayload>>[] = [];
    client.fetchAgentTimeline = () => {
      const read = createDeferred<TimelineResponsePayload>();
      reads.push(read);
      return read.promise;
    };
    const buildHistory = () => {
      const history = createTestTimelineProjection("claude");
      history.append({
        seq: 1,
        item: { type: "user_message" as const, text: "prefetched" },
        turnId: "turn-1",
        timestamp: "2026-12-27T10:00:00.000Z",
      });
      history.append({
        seq: 5,
        item: { type: "user_message" as const, text: "latest" },
        turnId: "turn-5",
        timestamp: "2026-12-27T10:00:05.000Z",
      });
      return history;
    };
    const history = buildHistory();
    const tailPage = answerTimelineRead({
      history,
      head: 5,
      request: planTimelineTailFetch(),
      limit: 1,
      epoch: "epoch-1",
      agentId,
      agent: null,
    });
    const store = new HostRuntimeStore({
      storage: createMemoryHostRuntimeStorage(),
      deps: {
        createClient: () => client as unknown as DaemonClient,
        connectToDaemon: async () => {
          client.setConnectionState({ status: "connected" });
          return {
            client: client as unknown as DaemonClient,
            serverId: host.serverId,
            hostname: null,
          };
        },
        getClientId: async () => "cid_test_runtime",
      },
    });
    onTestFinished(() => {
      store.syncHosts([]);
      useSessionStore.getState().clearSession(host.serverId);
    });
    store.syncHosts([host]);
    await waitForHostOnline(store, host.serverId);
    const owner = store.createViewedTimelineOwner(host.serverId, {
      afterPaint: createManualAfterPaintScheduler(),
      canCheckFreshness: () => false,
      observe: () => ({ ready: new Promise(() => undefined), release: async () => undefined }),
      fetchPage: () => new Promise(() => undefined),
      fetchLatestTail: async () => undefined,
      reportError: () => undefined,
    });
    onTestFinished(() => owner.dispose());
    useSessionStore.getState().setViewedTimelineSync(host.serverId, owner);
    owner.replaceVisibleAgentIds("test", [agentId]);

    // Seed the loaded tail so a merged prompt-jump window applies on top of it.
    expect(owner.applyTimelineResponse(tailPage)).toBe("applied");
    const shownTexts = () =>
      useSessionStore
        .getState()
        .sessions[host.serverId]?.agentStreamTail.get(agentId)
        ?.map((item) => "text" in item && item.text);
    expect(shownTexts()).toEqual(["latest"]);

    const request = {
      direction: "before" as const,
      cursor: { epoch: "epoch-1", seq: 2 },
      limit: 12,
      projection: "projected" as const,
      wholeTurns: true,
      mergeWindow: true,
    };
    const { startSeq, endSeq, ...beforeSelected } = history.selectPage({
      direction: "before",
      cursorSeq: 2,
      limit: 12,
      wholeTurns: true,
      bounds: { minSeq: 1, maxSeq: 5 },
    });
    const prefetchedAgentSnapshot = {
      ...makeFetchAgentsEntry({
        id: agentId,
        cwd: "/repo",
        updatedAt: "2026-12-27T10:00:05.000Z",
        title: "prefetched title",
      }).agent,
      status: "running" as const,
      pendingPermissions: [agentPermission("prefetched-permission")],
    };
    const prefetchedPage: TimelineResponsePayload = {
      ...beforeSelected,
      requestId: "read",
      agentId,
      agent: prefetchedAgentSnapshot,
      direction: "before",
      projection: "projected",
      epoch: "epoch-1",
      reset: false,
      staleCursor: false,
      gap: false,
      window: { minSeq: 1, maxSeq: 5, nextSeq: 6 },
      startCursor: startSeq === null ? null : { epoch: "epoch-1", seq: startSeq },
      endCursor: endSeq === null ? null : { epoch: "epoch-1", seq: endSeq },
      mergeWindow: true,
      error: null,
    };
    const permissionIds = () =>
      Array.from(
        useSessionStore.getState().sessions[host.serverId]?.pendingPermissions.keys() ?? [],
      );
    // Concurrent prefetch calls share the single in-flight fetchAgentTimelineOnce RPC.
    const first = store.prefetchAgentTimelinePage(host.serverId, agentId, request);
    const second = store.prefetchAgentTimelinePage(host.serverId, agentId, request);
    expect(reads).toHaveLength(1);
    reads[0].resolve(prefetchedPage);
    const [entryA, entryB] = await Promise.all([first, second]);
    expect(entryA.page).toBe(prefetchedPage);
    expect(entryB.page).toBe(prefetchedPage);

    // Must not have mutated useSessionStore timeline OR agent/permission state during prefetch.
    expect(shownTexts()).toEqual(["latest"]);
    expect(permissionIds()).toEqual([]);

    // Applying a mismatched agentId is discarded and does not commit the agent snapshot.
    expect(store.applyAgentTimelinePage(host.serverId, "other-agent", entryA)).toBe("discarded");
    expect(permissionIds()).toEqual([]);

    // Applying for the matching agent applies the timeline page without overwriting live
    // agent/permission state from the speculative snapshot.
    expect(store.applyAgentTimelinePage(host.serverId, agentId, entryA)).toBe("applied");
    expect(shownTexts()).toContain("prefetched");
    expect(permissionIds()).toEqual([]);

    // After a rewind retires seq 1, applying a page served before that rewind reports "stale".
    owner.applyStreamEvent(agentId, {
      event: { type: "rewind", retireFromSeq: 1 },
      seq: 6,
      epoch: "epoch-1",
      timestamp: new Date("2026-12-27T10:00:06.000Z"),
    });
    expect(store.applyAgentTimelinePage(host.serverId, agentId, entryA)).toBe("stale");

    // A page captured under a previous timeline owner is discarded after owner replacement,
    // even when serverId, agentId, and epoch match.
    const replacementOwner = store.createViewedTimelineOwner(host.serverId, {
      afterPaint: createManualAfterPaintScheduler(),
      canCheckFreshness: () => false,
      observe: () => ({ ready: new Promise(() => undefined), release: async () => undefined }),
      fetchPage: () => new Promise(() => undefined),
      fetchLatestTail: async () => undefined,
      reportError: () => undefined,
    });
    onTestFinished(() => replacementOwner.dispose());
    useSessionStore.getState().setViewedTimelineSync(host.serverId, replacementOwner);
    replacementOwner.replaceVisibleAgentIds("test", [agentId]);
    expect(store.applyAgentTimelinePage(host.serverId, agentId, entryA)).toBe("discarded");
  });
});

describe("readInitialDaemonConnectionHint", () => {
  it("returns null when no hint is present", () => {
    expect(readInitialDaemonConnectionHint({ isWebRuntime: true })).toBeNull();
  });

  it("parses a valid listen-only hint", () => {
    (globalThis as Record<string, unknown>).__PASEO_INITIAL_DAEMON_CONNECTION__ = {
      listen: "localhost:6767",
    };
    expect(readInitialDaemonConnectionHint({ isWebRuntime: true })).toEqual({
      listen: "localhost:6767",
      useTls: false,
    });
  });

  it("preserves useTls when explicitly true", () => {
    (globalThis as Record<string, unknown>).__PASEO_INITIAL_DAEMON_CONNECTION__ = {
      listen: "paseo.example.com:443",
      useTls: true,
    };
    expect(readInitialDaemonConnectionHint({ isWebRuntime: true })).toEqual({
      listen: "paseo.example.com:443",
      useTls: true,
    });
  });

  it("ignores invalid shapes", () => {
    (globalThis as Record<string, unknown>).__PASEO_INITIAL_DAEMON_CONNECTION__ = "localhost:6767";
    expect(readInitialDaemonConnectionHint({ isWebRuntime: true })).toBeNull();

    (globalThis as Record<string, unknown>).__PASEO_INITIAL_DAEMON_CONNECTION__ = {
      useTls: true,
    };
    expect(readInitialDaemonConnectionHint({ isWebRuntime: true })).toBeNull();
  });
});

describe("HostRuntimeStore initial connection hint bootstrap", () => {
  it("starts saved remote-host probes while desktop daemon startup is still pending", async () => {
    const host = makeHost({
      serverId: "srv_remote_saved",
      connections: [
        { id: "direct:remote.example:6799", type: "directTcp", endpoint: "remote.example:6799" },
      ],
    });
    const storage = createMemoryHostRuntimeStorage();
    await storage.setItem("@paseo:daemon-registry", JSON.stringify([host]));
    let remoteProbeStarted = false;
    let finishDesktopStart: (() => void) | undefined;
    const desktopStartPending = new Promise<void>((resolve) => {
      finishDesktopStart = resolve;
    });
    const store = new HostRuntimeStore({
      storage,
      deps: {
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async () => {
          remoteProbeStarted = true;
          return {
            client: makeConnectedProbeClient(5) as unknown as DaemonClient,
            serverId: host.serverId,
            hostname: host.label,
          };
        },
        getClientId: async () => "cid_remote_saved",
      },
    });
    startHostRuntimeBootstrap({
      store,
      shouldStartDaemon: true,
      daemonStartService: {
        startIfEnabled: async () => {
          await desktopStartPending;
          return { ok: true };
        },
      },
    });
    try {
      await vi.waitFor(() => expect(remoteProbeStarted).toBe(true), { timeout: 400 });
      expect(store.isHostRegistryLoaded()).toBe(true);
    } finally {
      finishDesktopStart?.();
      await store.boot();
      store.syncHosts([]);
    }
  });
  it("reopens a saved desktop socket without a password", async () => {
    const host = makeHost({
      serverId: "srv_desktop_reopened",
      connections: [
        { id: "socket:/tmp/owner.sock", type: "directSocket", path: "/tmp/owner.sock" },
      ],
    });
    const storage = createMemoryHostRuntimeStorage();
    await storage.setItem("@paseo:daemon-registry", JSON.stringify([host]));
    const probes: string[] = [];
    const store = new HostRuntimeStore({
      storage,
      deps: {
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async ({ host: probeHost, connection }) => {
          expect(probeHost.password).toBeUndefined();
          probes.push(connection.id);
          return {
            client: makeConnectedProbeClient(5) as unknown as DaemonClient,
            serverId: host.serverId,
            hostname: host.label,
          };
        },
        getClientId: async () => "cid_desktop_reopened",
      },
    });
    startHostRuntimeBootstrap({
      store,
      shouldStartDaemon: true,
      daemonStartService: {
        startIfEnabled: async () => ({ ok: true }),
      },
    });
    await waitForHostOnline(store, host.serverId);
    expect(probes).toContain("socket:/tmp/owner.sock");
    store.syncHosts([]);
  });
  it("hands a changed password to an online host's client without replacing it", async () => {
    const host = makeHost({
      serverId: "srv_desktop_password",
      password: "old-password",
      connections: [
        { id: "socket:/tmp/owner.sock", type: "directSocket", path: "/tmp/owner.sock" },
      ],
    });
    const storage = createMemoryHostRuntimeStorage();
    await storage.setItem("@paseo:daemon-registry", JSON.stringify([host]));
    const clients: FakeDaemonClient[] = [];
    const makeClient = () => {
      const client = makeConnectedProbeClient(5);
      clients.push(client);
      return client as unknown as DaemonClient;
    };
    const store = new HostRuntimeStore({
      storage,
      deps: {
        createClient: makeClient,
        connectToDaemon: async ({ connection }) => {
          // Keeps boot's default localhost route out of the profile: only the socket answers.
          if (connection.type !== "directSocket") throw new Error("Nothing listens there");
          return { client: makeClient(), serverId: host.serverId, hostname: host.label };
        },
        getClientId: async () => "cid_desktop_password",
      },
    });
    await store.boot();
    await waitForHostOnline(store, host.serverId);
    const admitted = store.getClient(host.serverId);
    const dialed = clients.length;
    const statuses: string[] = [];
    const unsubscribe = store.subscribe(host.serverId, () => {
      statuses.push(store.getSnapshot(host.serverId)!.connectionStatus);
    });

    await store.setHostPassword(host.serverId, "new-password");
    await store.setHostPassword(host.serverId, "");

    unsubscribe();
    expect(store.getClient(host.serverId)).toBe(admitted);
    expect(clients).toHaveLength(dialed);
    expect((admitted as unknown as FakeDaemonClient).passwordChanges).toEqual([
      "new-password",
      undefined,
    ]);
    expect(statuses.filter((status) => status !== "online")).toEqual([]);
    store.syncHosts([]);
  });
  it("requires a new password and stops reconnecting after a previously connected client is rejected", async () => {
    const client = makeConnectedProbeClient(5);
    const host = makeHost({
      serverId: "srv_changed_password",
      password: "old-password",
      connections: [{ id: "direct:lan:6767", type: "directTcp", endpoint: "lan:6767" }],
    });
    const store = new HostRuntimeStore({
      storage: createMemoryHostRuntimeStorage(),
      deps: {
        createClient: () => client as unknown as DaemonClient,
        connectToDaemon: async () => ({
          client: client as unknown as DaemonClient,
          serverId: host.serverId,
          hostname: host.label,
        }),
        getClientId: async () => "cid_changed_password",
      },
    });
    store.syncHosts([host], {
      initialConnectionByServerId: new Map([
        [
          host.serverId,
          {
            connectionId: host.connections[0]!.id,
            existingClient: client as unknown as DaemonClient,
          },
        ],
      ]),
    });
    await waitForHostOnline(store, host.serverId);
    client.helloRejection = { reason: "incorrect_password", accepts: ["password"] };
    client.setConnectionState({ status: "disconnected", reason: "Incorrect password" });
    await onceHostSnapshotMatches(
      store,
      host.serverId,
      (snapshot) => snapshot?.helloRejection?.reason === "incorrect_password",
    );
    expect(store.getSnapshot(host.serverId)?.lastError).toBe("Incorrect password");
    expect(client.reconnectEnabledChanges.at(-1)).toBe(false);
    store.syncHosts([]);
  });

  it("tries another connection after the active connection rejects its password", async () => {
    const relayClient = makeConnectedProbeClient(5);
    const directClient = makeConnectedProbeClient(5);
    const host = makeHost({
      serverId: "srv_rejected_relay_with_local_direct",
      password: "stale-password",
      preferredConnectionId: "relay:remote:443",
      connections: [
        {
          id: "relay:remote:443",
          type: "relay",
          relayEndpoint: "remote:443",
          daemonPublicKeyB64: "pk_test_offer",
        },
        { id: "direct:localhost:6799", type: "directTcp", endpoint: "localhost:6799" },
      ],
    });
    const probeAttempts: string[] = [];
    const store = new HostRuntimeStore({
      storage: createMemoryHostRuntimeStorage(),
      deps: {
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async ({ connection }) => {
          probeAttempts.push(connection.id);
          if (connection.type === "relay")
            throw new DaemonAuthenticationError("incorrect_password");
          return {
            client: directClient as unknown as DaemonClient,
            serverId: host.serverId,
            hostname: host.label,
          };
        },
        getClientId: async () => "cid_rejected_relay_with_local_direct",
      },
    });
    store.syncHosts([host], {
      initialConnectionByServerId: new Map([
        [
          host.serverId,
          {
            connectionId: "relay:remote:443",
            existingClient: relayClient as unknown as DaemonClient,
          },
        ],
      ]),
    });
    await waitForHostOnline(store, host.serverId);
    relayClient.helloRejection = { reason: "incorrect_password", accepts: ["password"] };
    relayClient.setConnectionState({ status: "disconnected", reason: "Incorrect password" });
    await onceHostSnapshotMatches(
      store,
      host.serverId,
      (snapshot) => snapshot?.helloRejection?.reason === "incorrect_password",
    );
    await store.runProbeCycleNow(host.serverId);
    await onceHostSnapshotMatches(
      store,
      host.serverId,
      (snapshot) =>
        snapshot?.connectionStatus === "online" &&
        snapshot.activeConnectionId === "direct:localhost:6799",
    );
    expect(probeAttempts).toContain("direct:localhost:6799");
    expect(probeAttempts).not.toContain("relay:remote:443");
    store.syncHosts([]);
  });

  it("keeps five rejected hosts red with independent password errors", async () => {
    let probeAttempts = 0;
    const store = new HostRuntimeStore({
      storage: createMemoryHostRuntimeStorage(),
      deps: {
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async () => {
          probeAttempts += 1;
          throw new DaemonAuthenticationError("password_required");
        },
        getClientId: async () => "cid_five_rejected_hosts",
      },
    });
    for (let index = 1; index <= 5; index += 1) {
      const serverId = `srv_rejected_${index}`;
      await store.upsertDirectConnection({ serverId, endpoint: `host-${index}:6767` });
      await onceHostSnapshotMatches(
        store,
        serverId,
        (snapshot) => snapshot?.helloRejection?.reason === "password_required",
      );
    }
    for (let index = 1; index <= 5; index += 1) {
      const snapshot = store.getSnapshot(`srv_rejected_${index}`);
      expect(snapshot?.connectionStatus).toBe("error");
      expect(snapshot?.lastError).toBe("Password required");
    }
    const attemptsBeforeRetry = probeAttempts;
    await store.runProbeCycleNow("srv_rejected_1");
    expect(probeAttempts).toBe(attemptsBeforeRetry);
    store.syncHosts([]);
  });
  it("saves nothing from an opened link without a login until its host answers", async () => {
    const storage = createMemoryHostRuntimeStorage();
    const store = new HostRuntimeStore({
      storage,
      deps: {
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async () => {
          throw new Error("Server disconnected");
        },
        getClientId: async () => "cid_opened_link",
      },
    });
    answerHostConfirmations(store, true);

    await expect(
      store
        .beginLinkPairing()
        .submitExternal("relay://relay.example:443/srv_deep?key=AAAA&ssl=true"),
    ).resolves.toMatchObject({ status: "failed" });

    expect(store.getHosts()).toEqual([]);
    expect(await readRegistry(storage)).toBeNull();
  });
  it("stops connecting to a host removed while its first probe is pending", async () => {
    useHostRuntimeClock();
    const firstProbe = createDeferred<void>();
    let connectCalls = 0;
    const store = new HostRuntimeStore({
      storage: createMemoryHostRuntimeStorage(),
      deps: {
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async ({ host }) => {
          connectCalls += 1;
          if (connectCalls === 1) await firstProbe.promise;
          return {
            client: makeConnectedProbeClient(5) as unknown as DaemonClient,
            serverId: host.serverId,
            hostname: host.label ?? null,
          };
        },
        getClientId: async () => "cid_test_removed_host",
      },
    });
    await store.upsertDirectConnection({ serverId: "srv_removed", endpoint: "lan:6767" });
    await vi.waitFor(() => expect(connectCalls).toBe(1));

    await store.removeHost("srv_removed");
    firstProbe.resolve();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(connectCalls).toBe(1);
    expect(store.getSnapshot("srv_removed")).toBeNull();
    expect(useSessionStore.getState().sessions["srv_removed"]).toBeUndefined();
  });

  it("saves and reconnects a rejected saved host after changing its password", async () => {
    const store = new HostRuntimeStore({
      storage: createMemoryHostRuntimeStorage(),
      deps: {
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async ({ host }) => {
          if (host.password !== "correct-password")
            throw new DaemonAuthenticationError("password_required");
          return {
            client: makeConnectedProbeClient(5) as unknown as DaemonClient,
            serverId: host.serverId,
            hostname: host.label,
          };
        },
        getClientId: async () => "cid_test_password_setting",
      },
    });
    await store.upsertDirectConnection({ serverId: "srv_test", endpoint: "lan:6767" });
    await onceHostSnapshotMatches(
      store,
      "srv_test",
      (snapshot) => snapshot?.helloRejection?.reason === "password_required",
    );
    expect(store.getSnapshot("srv_test")?.connectionStatus).toBe("error");
    await store.setHostPassword("srv_test", "correct-password");
    await waitForHostOnline(store, "srv_test");
    expect(store.getHosts()[0]?.password).toBe("correct-password");
    expect(store.getSnapshot("srv_test")?.helloRejection).toBeNull();
    await store.setHostPassword("srv_test", "");
    expect(store.getHosts()[0]?.password).toBeUndefined();
    store.syncHosts([]);
  });

  it("halts automatic probes on non-password refusals and recovers on explicit clearRefusals retry", async () => {
    const initialClient = makeConnectedProbeClient(5);
    const recoveredClient = makeConnectedProbeClient(5);
    const host = makeHost({
      serverId: "srv_maintenance",
      connections: [{ id: "direct:maint:6767", type: "directTcp", endpoint: "maint:6767" }],
    });
    let allowConnect = false;
    let probeAttempts = 0;
    const store = new HostRuntimeStore({
      storage: createMemoryHostRuntimeStorage(),
      deps: {
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async () => {
          probeAttempts += 1;
          if (!allowConnect) {
            throw new DaemonHelloRejectedError({
              reason: "maintenance",
              accepts: [],
              message: "Back in 5m",
            });
          }
          return {
            client: recoveredClient as unknown as DaemonClient,
            serverId: host.serverId,
            hostname: host.label,
          };
        },
        getClientId: async () => "cid_maintenance",
      },
    });
    store.syncHosts([host], {
      initialConnectionByServerId: new Map([
        [
          host.serverId,
          {
            connectionId: "direct:maint:6767",
            existingClient: initialClient as unknown as DaemonClient,
          },
        ],
      ]),
    });
    await waitForHostOnline(store, host.serverId);

    initialClient.helloRejection = {
      reason: "maintenance",
      accepts: [],
      message: "Back in 5m",
    };
    initialClient.setConnectionState({ status: "disconnected", reason: "Connection refused" });
    await onceHostSnapshotMatches(
      store,
      host.serverId,
      (snapshot) => snapshot?.helloRejection?.reason === "maintenance",
    );
    expect(store.getSnapshot(host.serverId)?.helloRejectionEpisode).toBe(1);

    // Background probe cycle skips refused connection without bumping episode.
    await store.runProbeCycleNow(host.serverId);
    expect(probeAttempts).toBe(0);
    expect(store.getSnapshot(host.serverId)?.helloRejectionEpisode).toBe(1);

    // Explicit user retry clears refusals and reconnects once the host accepts again.
    allowConnect = true;
    await store.runProbeCycleNow(host.serverId, { clearRefusals: true });
    await waitForHostOnline(store, host.serverId);
    expect(probeAttempts).toBe(1);
    expect(store.getSnapshot(host.serverId)?.helloRejection).toBeNull();
    expect(store.getSnapshot(host.serverId)?.helloRejectionEpisode).toBe(1);

    // Re-refusing after a reconnect bumps helloRejectionEpisode monotonically.
    const activeClient = store.getSnapshot(host.serverId)?.client as unknown as FakeDaemonClient;
    activeClient.helloRejection = {
      reason: "maintenance",
      accepts: [],
      message: "Back in 5m",
    };
    activeClient.setConnectionState({ status: "disconnected", reason: "Connection refused" });
    await onceHostSnapshotMatches(
      store,
      host.serverId,
      (snapshot) => snapshot?.helloRejection?.reason === "maintenance",
    );
    expect(store.getSnapshot(host.serverId)?.helloRejectionEpisode).toBe(2);
    store.syncHosts([]);
  });

  it("submitHostPassword reports incorrect_password and closes cleanly once the right password succeeds", async () => {
    let activePassword = "old-password";
    const initialClient = makeConnectedProbeClient(5);
    const store = new HostRuntimeStore({
      storage: createMemoryHostRuntimeStorage(),
      deps: {
        createClient: ({ host: currentHost }) => {
          const client = makeConnectedProbeClient(5);
          const originalConnect = client.connect.bind(client);
          client.connect = async () => {
            if (currentHost.password !== activePassword) {
              throw new DaemonAuthenticationError("incorrect_password");
            }
            return originalConnect();
          };
          return client as unknown as DaemonClient;
        },
        connectToDaemon: async ({ host: currentHost }) => {
          if (currentHost.password !== activePassword) {
            throw new DaemonAuthenticationError("incorrect_password");
          }
          return {
            client: initialClient as unknown as DaemonClient,
            serverId: currentHost.serverId,
            hostname: currentHost.label,
          };
        },
        getClientId: async () => "cid_pw_sheet",
      },
    });
    await store.upsertDirectConnection({
      serverId: "srv_pw_sheet",
      endpoint: "pw:6767",
      password: "old-password",
    });
    await waitForHostOnline(store, "srv_pw_sheet");

    // Daemon rotates password.
    activePassword = "new-secret";
    initialClient.helloRejection = { reason: "incorrect_password", accepts: ["password"] };
    initialClient.setConnectionState({ status: "disconnected", reason: "Incorrect password" });
    await onceHostSnapshotMatches(
      store,
      "srv_pw_sheet",
      (snapshot) => snapshot?.helloRejection?.reason === "incorrect_password",
    );

    const wrongResult = await store.submitHostPassword("srv_pw_sheet", "still-wrong");
    expect(wrongResult).toEqual({
      status: "rejected",
      rejection: { reason: "incorrect_password", accepts: ["password"] },
    });
    expect(store.getSnapshot("srv_pw_sheet")?.helloRejection?.reason).toBe("incorrect_password");

    const okResult = await store.submitHostPassword("srv_pw_sheet", "new-secret");
    expect(okResult).toEqual({ status: "online" });
    expect(store.getSnapshot("srv_pw_sheet")?.connectionStatus).toBe("online");
    expect(store.getSnapshot("srv_pw_sheet")?.helloRejection).toBeNull();
    store.syncHosts([]);
  });

  it("submitHostPassword bounds the wait and returns failed if the host hangs unreachable", async () => {
    const initialClient = makeConnectedProbeClient(5);
    const store = new HostRuntimeStore({
      storage: createMemoryHostRuntimeStorage(),
      deps: {
        createClient: () => {
          const client = new FakeDaemonClient();
          client.connect = () => new Promise<void>(() => {});
          return client as unknown as DaemonClient;
        },
        connectToDaemon: async ({ host: currentHost }) => ({
          client: initialClient as unknown as DaemonClient,
          serverId: currentHost.serverId,
          hostname: currentHost.label,
        }),
        getClientId: async () => "cid_pw_timeout",
      },
    });
    await store.upsertDirectConnection({
      serverId: "srv_pw_timeout",
      endpoint: "pw-timeout:6767",
      password: "old-password",
    });
    await waitForHostOnline(store, "srv_pw_timeout");
    initialClient.helloRejection = { reason: "incorrect_password", accepts: ["password"] };
    initialClient.setConnectionState({ status: "disconnected", reason: "Incorrect password" });
    await onceHostSnapshotMatches(
      store,
      "srv_pw_timeout",
      (snapshot) => snapshot?.helloRejection?.reason === "incorrect_password",
    );

    const timedOut = await store.submitHostPassword("srv_pw_timeout", "new-password", {
      timeoutMs: 25,
    });
    expect(timedOut.status).toBe("failed");
    store.syncHosts([]);
  });

  it("superseding submitHostPassword closes a hanging password attempt and connects with the new password", async () => {
    const initialClient = makeConnectedProbeClient(5);
    const hangingClients: FakeDaemonClient[] = [];
    const stuckConnecting = createDeferred<void>();
    const seenPasswords: Array<string | undefined> = [];
    const store = new HostRuntimeStore({
      storage: createMemoryHostRuntimeStorage(),
      deps: {
        createClient: ({ host: currentHost }) => {
          seenPasswords.push(currentHost.password);
          const client = new FakeDaemonClient();
          if (currentHost.password === "stuck-password") {
            hangingClients.push(client);
            client.connect = () => {
              stuckConnecting.resolve();
              return new Promise<void>(() => {});
            };
          }
          return client as unknown as DaemonClient;
        },
        connectToDaemon: async ({ host: currentHost }) => ({
          client: initialClient as unknown as DaemonClient,
          serverId: currentHost.serverId,
          hostname: currentHost.label,
        }),
        getClientId: async () => "cid_pw_supersede",
      },
    });
    await store.upsertDirectConnection({
      serverId: "srv_pw_supersede",
      endpoint: "pw-supersede:6767",
      password: "old-password",
    });
    await waitForHostOnline(store, "srv_pw_supersede");
    initialClient.helloRejection = { reason: "incorrect_password", accepts: ["password"] };
    initialClient.setConnectionState({ status: "disconnected", reason: "Incorrect password" });
    await onceHostSnapshotMatches(
      store,
      "srv_pw_supersede",
      (snapshot) => snapshot?.helloRejection?.reason === "incorrect_password",
    );

    // Long enough that only the second submission can end the first.
    const superseded = store.submitHostPassword("srv_pw_supersede", "stuck-password", {
      timeoutMs: 60_000,
    });
    await stuckConnecting.promise;
    expect(hangingClients).toHaveLength(1);

    const recovered = await store.submitHostPassword("srv_pw_supersede", "working-password", {
      timeoutMs: 1_000,
    });
    expect(recovered).toEqual({ status: "online" });
    await expect(superseded).resolves.toMatchObject({ status: "failed" });
    expect(store.getSnapshot("srv_pw_supersede")?.client).not.toBe(hangingClients[0]);
    expect(hangingClients[0]?.getConnectionState()).toEqual({
      status: "disconnected",
      reason: "client_closed",
    });
    // The background probe may still try the saved password; the superseded one is never retried.
    expect(seenPasswords.filter((password) => password !== "old-password")).toEqual([
      "stuck-password",
      "working-password",
    ]);
    store.syncHosts([]);
  });

  /** A saved host with a direct and a relay connection, both waiting for its password. */
  async function bootHostWantingPasswordOnBothConnections(
    passwordClient: (attempt: number) => FakeDaemonClient,
  ) {
    const host = makeHost({ serverId: "srv_pw_routes" });
    const attempted: string[] = [];
    const storage = createMemoryHostRuntimeStorage({
      "@paseo:daemon-registry": JSON.stringify([host]),
      "@paseo:e2e": "1",
    });
    const store = new HostRuntimeStore({
      storage,
      deps: {
        createClient: ({ connection }) => {
          attempted.push(connection.id);
          return passwordClient(attempted.length) as unknown as DaemonClient;
        },
        connectToDaemon: async () => {
          throw new DaemonAuthenticationError("password_required");
        },
        getClientId: async () => "cid_pw_routes",
      },
    });
    store.boot();
    await onceHostSnapshotMatches(store, host.serverId, (snapshot) =>
      Boolean(snapshot?.helloRejection),
    );
    const connectionIds = host.connections.map((connection) => connection.id);
    return { store, storage, serverId: host.serverId, connectionIds, attempted };
  }

  it("submitHostPassword signs in over the other connection when the first one hangs", async () => {
    const hanging = new FakeDaemonClient();
    hanging.connect = () => new Promise<void>(() => {});
    const answering = new FakeDaemonClient();
    const { store, serverId, connectionIds, attempted } =
      await bootHostWantingPasswordOnBothConnections((attempt) =>
        attempt === 1 ? hanging : answering,
      );
    useHostRuntimeClock();

    const submitted = store.submitHostPassword(serverId, "owner-password", { timeoutMs: 10_000 });
    // Short of the whole timeout, so the first connection cannot have had all of it.
    await vi.advanceTimersByTimeAsync(9_000);

    expect([...attempted].sort()).toEqual([...connectionIds].sort());
    await expect(submitted).resolves.toEqual({ status: "online" });
    expect(store.getSnapshot(serverId)?.client).toBe(answering);
    expect(store.getSnapshot(serverId)?.activeConnectionId).toBe(attempted[1]);
    expect(hanging.getConnectionState()).toEqual({
      status: "disconnected",
      reason: "client_closed",
    });
    store.syncHosts([]);
  });

  it("submitHostPassword stops at a refused password without trying the other connection", async () => {
    const refusing = new FakeDaemonClient();
    refusing.connect = async () => {
      throw new DaemonAuthenticationError("incorrect_password");
    };
    const { store, serverId, attempted } = await bootHostWantingPasswordOnBothConnections(
      (attempt) => (attempt === 1 ? refusing : new FakeDaemonClient()),
    );

    const submitted = await store.submitHostPassword(serverId, "wrong-password");

    expect(submitted).toEqual({
      status: "rejected",
      rejection: { reason: "incorrect_password", accepts: ["password"] },
    });
    expect(attempted).toHaveLength(1);
    store.syncHosts([]);
  });

  it("submitHostPassword saves nothing when the host is removed while it signs in", async () => {
    const dialed = createDeferred<void>();
    const admitted = createDeferred<void>();
    const signingIn = new FakeDaemonClient();
    signingIn.connect = () => {
      dialed.resolve();
      return admitted.promise;
    };
    const { store, storage, serverId } = await bootHostWantingPasswordOnBothConnections(
      () => signingIn,
    );

    const submitted = store.submitHostPassword(serverId, "owner-password");
    await dialed.promise;
    await store.removeHost(serverId);
    admitted.resolve();

    await expect(submitted).resolves.toMatchObject({ status: "failed" });
    expect(signingIn.getConnectionState()).toEqual({
      status: "disconnected",
      reason: "client_closed",
    });
    expect(store.getHosts()).toEqual([]);
    expect(await readRegistry(storage)).toEqual([]);
  });

  /** A connect link that carries its password, opened from outside the app. */
  async function openPasswordLink(connect: (client: FakeDaemonClient) => void) {
    const probes: Array<{ password: string | undefined; invite: string | undefined }> = [];
    const storage = createMemoryHostRuntimeStorage();
    const store = new HostRuntimeStore({
      storage,
      deps: {
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async ({ host, invite }) => {
          probes.push({ password: host.password, invite });
          const client = makeConnectedProbeClient(0);
          connect(client);
          return {
            client: client as unknown as DaemonClient,
            serverId: host.serverId,
            hostname: null,
          };
        },
        getClientId: async () => "cid_password_link",
      },
    });
    answerHostConfirmations(store, true);
    const opened = store
      .beginLinkPairing()
      .submitExternal(
        "relay://relay.example:443/srv_link_pw?key=AAAA&ssl=true&password=link-secret",
      );
    return { store, storage, probes, opened };
  }

  it("signs in with a connect link's password and saves it", async () => {
    const { store, probes, opened } = await openPasswordLink(() => {});

    await expect(opened).resolves.toMatchObject({ status: "connected", serverId: "srv_link_pw" });

    expect(probes).toContainEqual({ password: "link-secret", invite: undefined });
    expect(store.getHosts().map((host) => host.password)).toEqual(["link-secret"]);
    store.syncHosts([]);
  });

  it("saves nothing from a connect link whose password the host refuses", async () => {
    const { store, storage, opened } = await openPasswordLink(() => {
      throw new DaemonAuthenticationError("incorrect_password");
    });

    await expect(opened).resolves.toMatchObject({
      status: "password_required",
      rejection: { reason: "incorrect_password" },
    });

    expect(store.getHosts()).toEqual([]);
    expect(await readRegistry(storage)).toBeNull();
  });

  it("removing an active connection closes a hanging update attempt and switches to the remaining route", async () => {
    const initialClient = makeConnectedProbeClient(5);
    const hangingClients: FakeDaemonClient[] = [];
    const store = new HostRuntimeStore({
      storage: createMemoryHostRuntimeStorage(),
      deps: {
        createClient: ({ connection }) => {
          const client = new FakeDaemonClient();
          if (connection.type === "directTcp" && connection.endpoint === "route-remove:6767") {
            hangingClients.push(client);
            client.connect = () => new Promise<void>(() => {});
          }
          return client as unknown as DaemonClient;
        },
        connectToDaemon: async ({ host: currentHost, connection }) => {
          if (connection.type === "directTcp" && connection.endpoint === "fallback:6767") {
            if (currentHost.password === "old-password") {
              throw new DaemonAuthenticationError("incorrect_password");
            }
            return {
              client: makeConnectedProbeClient(8) as unknown as DaemonClient,
              serverId: currentHost.serverId,
              hostname: currentHost.label,
            };
          }
          return {
            client: initialClient as unknown as DaemonClient,
            serverId: currentHost.serverId,
            hostname: currentHost.label,
          };
        },
        getClientId: async () => "cid_route_remove",
      },
    });
    await store.upsertDirectConnection({
      serverId: "srv_route_remove",
      endpoint: "route-remove:6767",
      password: "old-password",
    });
    await waitForHostOnline(store, "srv_route_remove");
    await store.upsertDirectConnection({
      serverId: "srv_route_remove",
      endpoint: "fallback:6767",
      password: "old-password",
    });
    initialClient.helloRejection = { reason: "incorrect_password", accepts: ["password"] };
    initialClient.setConnectionState({ status: "disconnected", reason: "Incorrect password" });
    await onceHostSnapshotMatches(
      store,
      "srv_route_remove",
      (snapshot) => snapshot?.helloRejection?.reason === "incorrect_password",
    );
    const activeConnectionId = store.getSnapshot("srv_route_remove")?.activeConnectionId;
    expect(activeConnectionId).toBe("direct:route-remove:6767");

    void store.setHostPassword("srv_route_remove", "stuck-password");
    await vi.waitFor(() => expect(hangingClients).toHaveLength(1));

    await store.removeConnection("srv_route_remove", activeConnectionId!);
    await onceHostSnapshotMatches(
      store,
      "srv_route_remove",
      (snapshot) =>
        snapshot?.connectionStatus === "online" &&
        snapshot.activeConnectionId === "direct:fallback:6767",
    );
    expect(hangingClients[0]?.getConnectionState()).toEqual({
      status: "disconnected",
      reason: "client_closed",
    });
    store.syncHosts([]);
  });

  it("removing an online active connection when remaining routes are unreachable marks the host offline", async () => {
    const activeClient = makeConnectedProbeClient(5);
    const store = new HostRuntimeStore({
      storage: createMemoryHostRuntimeStorage(),
      deps: {
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async ({ host: currentHost, connection }) => {
          if (connection.type === "directTcp" && connection.endpoint === "active:6767") {
            return {
              client: activeClient as unknown as DaemonClient,
              serverId: currentHost.serverId,
              hostname: currentHost.label,
            };
          }
          throw new Error("Connection refused");
        },
        getClientId: async () => "cid_route_remove_down",
      },
    });
    await store.upsertDirectConnection({
      serverId: "srv_route_remove_down",
      endpoint: "active:6767",
    });
    await waitForHostOnline(store, "srv_route_remove_down");
    await store.upsertDirectConnection({
      serverId: "srv_route_remove_down",
      endpoint: "down:6767",
    });
    expect(store.getSnapshot("srv_route_remove_down")?.activeConnectionId).toBe(
      "direct:active:6767",
    );

    await store.removeConnection("srv_route_remove_down", "direct:active:6767");
    await onceHostSnapshotMatches(
      store,
      "srv_route_remove_down",
      (snapshot) =>
        snapshot?.connectionStatus === "offline" &&
        snapshot.activeConnectionId === null &&
        snapshot.client === null,
    );
    expect(activeClient.getConnectionState()).toEqual({
      status: "disconnected",
      reason: "client_closed",
    });
    store.syncHosts([]);
  });

  describe("pairing outcomes", () => {
    const relayLink = "relay://relay.example:443/srv_refuse?key=AAAA&ssl=true";
    const directTarget = { endpoint: "lan.example:6767", useTls: false };
    const passwordRejection = { reason: "password_expired", accepts: ["password"] };
    const inviteRejection = {
      reason: "pairing_required",
      accepts: ["invite"],
      message: "Pair again",
    };
    const failure = new Error("Server disconnected");

    /** A store whose every probe ends with `error`, and which approves every link. */
    function createFailingStore(error: Error) {
      const store = new HostRuntimeStore({
        storage: createMemoryHostRuntimeStorage(),
        deps: {
          createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
          connectToDaemon: async () => {
            throw error;
          },
          getClientId: async () => "cid_pairing_outcome",
        },
      });
      answerHostConfirmations(store, true);
      return store;
    }

    const probeEndings = [
      {
        ending: "a refusal a password gets past",
        error: new DaemonHelloRejectedError(passwordRejection),
        outcome: { status: "password_required", rejection: passwordRejection },
      },
      {
        ending: "a refusal no password gets past",
        error: new DaemonHelloRejectedError(inviteRejection),
        outcome: { status: "refused", rejection: inviteRejection },
      },
      {
        ending: "a failure that is not a refusal",
        error: failure,
        outcome: { status: "failed", error: failure },
      },
    ];

    it.each(probeEndings)(
      "reports $ending from every way of pairing",
      async ({ error, outcome }) => {
        const store = createFailingStore(error);
        const pairing = store.beginLinkPairing();

        await expect(pairing.submit(relayLink)).resolves.toEqual(outcome);
        await expect(pairing.submitExternal(relayLink)).resolves.toEqual(outcome);
        await expect(pairing.submitDirect(directTarget)).resolves.toEqual(outcome);

        expect(store.getHosts()).toEqual([]);
        store.syncHosts([]);
      },
    );

    it("reports a scanned link it cannot read as failed", async () => {
      const store = createFailingStore(failure);

      await expect(
        store.beginLinkPairing().submitExternal("https://app.paseo.sh/#offer=%"),
      ).resolves.toEqual({ status: "failed", error: expect.any(Error) });
      store.syncHosts([]);
    });

    it("does not confirm again when a scanned link is retried with a password", async () => {
      const store = createPairingStore({ password: "correct-password" });
      const requests = answerHostConfirmations(store, true);
      const link = "relay://relay.example:443/srv_offer?key=AAAA&ssl=true&password=stale";

      const pairing = store.beginLinkPairing();
      await expect(pairing.submitExternal(link)).resolves.toMatchObject({
        status: "password_required",
      });
      const retried = await pairing.submit(link, "correct-password");

      expect(retried).toMatchObject({ status: "connected", serverId: "srv_offer" });
      expect(requests).toHaveLength(1);
      store.syncHosts([]);
    });

    it("reports cancelled when the user declines the host, then connected with the saved host", async () => {
      const store = createPairingStore({});
      const declineFirst = (_request: HostConfirmationRequest, index: number) => index > 0;
      answerHostConfirmations(store, declineFirst);
      const pairing = store.beginLinkPairing();
      const offerUrl = encodeOfferUrl(makeOffer());

      await expect(pairing.submit(offerUrl)).resolves.toEqual({ status: "cancelled" });
      const outcome = await pairing.submit(offerUrl);

      expect(outcome).toEqual({
        status: "connected",
        profile: store.getHosts()[0],
        serverId: "srv_offer",
        hostname: "paired",
      });
      store.syncHosts([]);
    });

    it("withdraws the question of an ended attempt", async () => {
      const store = createPairingStore({});
      const pairing = store.beginLinkPairing();
      const ended = new AbortController();
      const asked = new Promise<void>((resolve) => store.subscribeHostConfirmation(resolve));

      const submitted = pairing.submit(encodeOfferUrl(makeOffer()), undefined, ended.signal);
      await asked;
      ended.abort();

      await expect(submitted).resolves.toEqual({ status: "cancelled" });
      expect(store.getPendingHostConfirmation()).toBeNull();
      expect(store.getHosts()).toEqual([]);
      store.syncHosts([]);
    });

    it("leaves a newer question alone when an ended attempt is submitted", async () => {
      const store = createPairingStore({});
      const asked = new Promise<void>((resolve) => store.subscribeHostConfirmation(resolve));
      const waiting = store.beginLinkPairing().submit(encodeOfferUrl(makeOffer()));
      await asked;
      const newer = requirePendingConfirmation(store);

      const stale = store
        .beginLinkPairing()
        .submit(encodeOfferUrl(makeOffer()), undefined, AbortSignal.abort());

      await expect(stale).resolves.toEqual({ status: "cancelled" });
      expect(store.getPendingHostConfirmation()).toBe(newer);
      store.answerHostConfirmation(newer.id, false);
      await expect(waiting).resolves.toEqual({ status: "cancelled" });
      store.syncHosts([]);
    });

    it("saves a direct address that needs no invitation", async () => {
      const store = createPairingStore({ serverIdForHost: () => "srv_direct" });

      const outcome = await store.beginLinkPairing().submitDirect(directTarget);

      expect(outcome).toMatchObject({ status: "connected", serverId: "srv_direct" });
      expect(store.getHosts()).toMatchObject([{ serverId: "srv_direct" }]);
      store.syncHosts([]);
    });
  });

  it("attempts the explicit initial connection hint before default localhost bootstrap", async () => {
    const seenProbes: { endpoint: string; useTls?: boolean }[] = [];
    const store = new HostRuntimeStore({
      deps: {
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async ({ connection }) => {
          if (connection.type === "directTcp") {
            seenProbes.push({ endpoint: connection.endpoint, useTls: connection.useTls });
          }
          return {
            client: makeConnectedProbeClient(5) as unknown as DaemonClient,
            serverId: "srv_hint",
            hostname: "hint host",
          };
        },
        getClientId: async () => "cid_test_runtime",
        readInitialConnectionHint: () => ({
          listen: "daemon-origin:6767",
          useTls: true,
        }),
      },
      storage: createMemoryHostRuntimeStorage(),
    });

    const hostAdded = onceHostListMatches(store, () => store.getHosts().length > 0);
    store.boot();
    await hostAdded;

    expect(seenProbes).toContainEqual({ endpoint: "daemon-origin:6767", useTls: true });
    const host = store.getHosts()[0];
    expect(host?.serverId).toBe("srv_hint");
    expect(host?.connections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ endpoint: "daemon-origin:6767", useTls: true }),
      ]),
    );

    store.syncHosts([]);
  });

  it("does not infer window.location.host when no explicit hint is present", async () => {
    const seenProbes: { endpoint: string; useTls?: boolean }[] = [];
    const firstProbe = createDeferred<void>();
    const store = new HostRuntimeStore({
      deps: {
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async ({ connection }) => {
          if (connection.type === "directTcp") {
            seenProbes.push({ endpoint: connection.endpoint, useTls: connection.useTls });
          }
          firstProbe.resolve();
          throw new Error("probe unavailable");
        },
        getClientId: async () => "cid_test_runtime",
        readInitialConnectionHint: () => null,
      },
      storage: createMemoryHostRuntimeStorage(),
    });

    (globalThis as { window?: unknown }).window = {
      location: { host: "metro-host:8081", protocol: "http:" },
    };
    store.boot();
    await firstProbe.promise;

    expect(seenProbes).not.toContainEqual(expect.objectContaining({ endpoint: "metro-host:8081" }));
    expect(store.getHosts()).toHaveLength(0);
  });

  it("resets host trust on host removal and relay identity key replacement", async () => {
    const resetHosts: string[] = [];
    const store = new HostRuntimeStore({
      storage: createMemoryHostRuntimeStorage(),
      onHostTrustReset: (serverId) => resetHosts.push(serverId),
      deps: {
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async ({ host }) => ({
          client: makeConnectedProbeClient(5) as unknown as DaemonClient,
          serverId: host.serverId,
          hostname: host.label ?? null,
        }),
        getClientId: async () => "cid_test_trust_reset",
      },
    });
    const offerUrl = (key: string) => {
      const offer = makeOffer({
        serverId: "srv_rotated",
        daemonPublicKeyB64: key,
        relay: { endpoint: "127.0.0.1:59998", useTls: false },
      });
      return `paseo://pair#offer=${encodeConnectionOffer(offer)}`;
    };

    const initialImport = store.beginLinkPairing().submitExternal(offerUrl("old-daemon-key"));
    await vi.waitFor(() => expect(store.getPendingHostConfirmation()).not.toBeNull());
    store.answerHostConfirmation(store.getPendingHostConfirmation()!.id, true);
    await initialImport;
    expect(resetHosts).toEqual([]);

    const rotatedImport = store.beginLinkPairing().submitExternal(offerUrl("new-daemon-key"));
    await vi.waitFor(() => expect(store.getPendingHostConfirmation()?.kind).toBe("keyChanged"));
    store.answerHostConfirmation(store.getPendingHostConfirmation()!.id, true);
    await rotatedImport;
    expect(resetHosts).toEqual(["srv_rotated"]);

    await store.removeHost("srv_rotated");
    expect(resetHosts).toEqual(["srv_rotated", "srv_rotated"]);
  });

  it("uses persisted clientId and resolved app client identity on routed probes with an isolated route scope", async () => {
    const cancelledScopes: string[] = [];
    const openedScopes: string[] = [];
    const origin = {
      subscribeRawMessages: () => () => undefined,
      subscribeHostFrames: () => () => undefined,
      subscribeConnectionStatus: () => () => undefined,
      openHostRoute: (_serverId: string, scopeId: string) => {
        openedScopes.push(scopeId);
        return new Promise<never>(() => undefined);
      },
      cancelHostRoute: (scopeId: string) => {
        cancelledScopes.push(scopeId);
      },
      closeHostRoute: () => undefined,
    } as unknown as DaemonClient;

    const config = await buildRoutedProbeClientConfig({
      getOrigin: () => origin,
      serverId: "srv_routed_target",
      getClientId: async () => "cid_persisted_device",
      resolveClientIdentity: () => ({
        clientType: "browser",
        clientInfo: {
          appKind: "desktop",
          platform: "linux",
          name: "workstation",
          osName: "Linux",
          osVersion: "Ubuntu 24.04",
        },
      }),
    });

    expect(config.clientId).toBe("cid_persisted_device");
    expect(config.clientType).toBe("browser");
    expect(config.clientInfo).toEqual({
      appKind: "desktop",
      platform: "linux",
      name: "workstation",
      osName: "Linux",
      osVersion: "Ubuntu 24.04",
    });

    const transport = config.transportFactory!({ url: "ws://routed-host/ws" });
    transport.close();
    expect(openedScopes).toHaveLength(1);
    expect(openedScopes[0]).not.toBe("cid_persisted_device");
    expect(cancelledScopes).toEqual([openedScopes[0]]);
  });

  it("submitHostPassword connects with user password", async () => {
    const createAuthServerTransport = (): DaemonTransport => {
      let onOpen = () => {};
      let onMessage = (_data: unknown, _isBinary: boolean) => {};
      let onClose = (_event?: unknown) => {};
      return {
        onOpen: (handler) => {
          onOpen = handler;
          queueMicrotask(() => handler());
          return () => {
            onOpen = () => {};
          };
        },
        onMessage: (handler) => {
          onMessage = handler;
          return () => {
            onMessage = () => {};
          };
        },
        onClose: (handler) => {
          onClose = handler;
          return () => {
            onClose = () => {};
          };
        },
        onError: () => () => {},
        send: (data) => {
          if (typeof data !== "string") return;
          const parsed = JSON.parse(data) as {
            type?: string;
            auth?: { kind?: string; password?: string; token?: string };
          };
          if (parsed.type === "ping") {
            queueMicrotask(() => {
              onMessage(JSON.stringify({ type: "pong" }), false);
            });
            return;
          }
          if (parsed.type !== "hello") return;
          if (parsed.auth?.kind === "password" && parsed.auth.password === "right-password") {
            queueMicrotask(() => {
              onMessage(
                JSON.stringify({
                  type: "session",
                  message: {
                    type: "status",
                    payload: {
                      status: "server_info",
                      serverId: "srv_local_cred_fallback",
                      hostname: "lan-host",
                      version: "0.21.0",
                      features: { ownedSubscriptions: true },
                    },
                  },
                }),
                false,
              );
            });
            return;
          }
          queueMicrotask(() => {
            onMessage(
              JSON.stringify({
                type: "hello.rejected",
                reason: "incorrect_password",
                accepts: ["password"],
              }),
              false,
            );
            onClose({ code: 4401, reason: "Incorrect password" });
          });
        },
        close: () => {
          void onOpen;
        },
      };
    };

    const store = new HostRuntimeStore({
      storage: createMemoryHostRuntimeStorage(),
      deps: {
        createClient: ({ host: currentHost, clientId }) =>
          new DaemonClient({
            url: "ws://192.168.1.50:6767/ws",
            clientId,
            ...(currentHost.password ? { password: currentHost.password } : {}),
            transportFactory: () => createAuthServerTransport(),
          }),
        connectToDaemon: async ({ host: currentHost }) => {
          const client = new DaemonClient({
            url: "ws://192.168.1.50:6767/ws",
            clientId: "cid_probe_local_cred",
            ...(currentHost.password ? { password: currentHost.password } : {}),
            reconnect: { enabled: false },
            transportFactory: () => createAuthServerTransport(),
          });
          try {
            await client.connect();
            return {
              client,
              serverId: currentHost.serverId,
              hostname: currentHost.label,
            };
          } catch (error) {
            await client.close();
            throw error;
          }
        },
        getClientId: async () => "cid_host_fallback",
      },
    });

    await store.upsertDirectConnection({
      serverId: "srv_local_cred_fallback",
      endpoint: "192.168.1.50:6767",
    });

    await onceHostSnapshotMatches(
      store,
      "srv_local_cred_fallback",
      (snapshot) => snapshot?.helloRejection?.reason === "incorrect_password",
    );

    const wrongResult = await store.submitHostPassword("srv_local_cred_fallback", "wrong-password");
    expect(wrongResult).toEqual({
      status: "rejected",
      rejection: { reason: "incorrect_password", accepts: ["password"] },
    });

    const okResult = await store.submitHostPassword("srv_local_cred_fallback", "right-password");
    expect(okResult).toEqual({ status: "online" });
    expect(store.getSnapshot("srv_local_cred_fallback")?.connectionStatus).toBe("online");
    expect(store.getSnapshot("srv_local_cred_fallback")?.helloRejection).toBeNull();
    store.syncHosts([]);
  });

  it("chunks >15 closeItems per host, commits confirmed observed outcomes, holds on transport timeout, and reconciles on reconnect", async () => {
    const host = makeHost({
      serverId: "srv_archive_reconcile",
      connections: [{ id: "direct:lan:6767", type: "directTcp", endpoint: "lan:6767" }],
    });
    const fakeClient = new FakeDaemonClient();
    fakeClient.setConnectionState({ status: "connected" });

    const closeItemsCalls: Array<{ agentIds: string[]; terminalIds: string[] }> = [];
    const archiveCalls: string[] = [];
    const unarchiveCalls: string[] = [];
    const refreshCalls: string[] = [];
    let unarchiveFeature = true;
    let failSecondChunkTransient = true;

    const entries = Array.from({ length: 18 }, (_, index) =>
      makeFetchAgentsEntry({
        id: `agent-${index + 1}`,
        cwd: "/repo",
        archivedAt: null,
        updatedAt: "2026-10-01T00:00:00.000Z",
      }),
    );
    fakeClient.fetchAgentsResponses.push(makeFetchAgentsPayload({ entries }));

    Object.assign(fakeClient, {
      getLastServerInfoMessage: () => ({
        status: "server_info",
        serverId: host.serverId,
        hostname: "test",
        version: "0.23.0",
        features: { ownedSubscriptions: true, unarchiveAgent: unarchiveFeature },
      }),
      archiveAgent: async (agentId: string) => {
        archiveCalls.push(agentId);
        return { archivedAt: "2026-10-01T00:00:00.000Z" };
      },
      unarchiveAgent: async (agentId: string) => {
        unarchiveCalls.push(agentId);
        const entry = entries.find((candidate) => candidate.agent.id === agentId);
        if (entry) {
          fakeClient.agentUpdate({
            kind: "upsert",
            ...entry,
            agent: { ...entry.agent, archivedAt: null },
          });
        }
      },
      refreshAgent: async (agentId: string) => {
        refreshCalls.push(agentId);
        const entry = entries.find((candidate) => candidate.agent.id === agentId);
        if (entry) {
          fakeClient.agentUpdate({
            kind: "upsert",
            ...entry,
            agent: { ...entry.agent, archivedAt: null },
          });
        }
        return { historyDiverged: false };
      },
      closeItems: async (input: { agentIds?: string[]; terminalIds?: string[] }) => {
        const agentIds = input.agentIds ?? [];
        const terminalIds = input.terminalIds ?? [];
        closeItemsCalls.push({ agentIds, terminalIds });
        if (failSecondChunkTransient && agentIds.length === 3) {
          throw new DaemonConnectionError("Connection lost", "DAEMON_CONNECTION_LOST");
        }
        return {
          agents: agentIds.map((agentId) => ({
            agentId,
            archivedAt: "2026-10-01T00:00:00.000Z",
          })),
          terminals: [],
          requestId: "close-chunk",
        };
      },
    });

    const store = new HostRuntimeStore({
      deps: {
        createClient: () => fakeClient as unknown as DaemonClient,
        connectToDaemon: async ({ host: profile }) => ({
          client: fakeClient as unknown as DaemonClient,
          serverId: profile.serverId,
          hostname: null,
        }),
        getClientId: async () => "cid_archive_reconcile",
      },
    });

    store.syncHosts([host]);
    await waitForHostOnline(store, host.serverId);
    const releaseDemand = store.acquireDirectoryDemand(host.serverId);
    await vi.waitFor(() => {
      expect(store.getSnapshot(host.serverId)?.agentDirectoryStatus).toBe("ready");
    });

    // Batch 18 agents -> chunked into 15 + 3; chunk 1 commits to observed, chunk 2 times out & holds.
    store.setAgentArchiveDesiredBatch(
      entries.map((entry) => ({
        serverId: host.serverId,
        agentId: entry.agent.id,
        desired: "archived" as const,
      })),
      { immediate: true },
    );

    await store.whenAgentArchiveSettled(host.serverId, "agent-1");
    expect(closeItemsCalls.map((c) => c.agentIds.length)).toEqual([15, 3]);
    expect(store.isAgentArchiving(host.serverId, "agent-1")).toBe(false);
    expect(store.isAgentArchiving(host.serverId, "agent-16")).toBe(true);
    expect(
      useSessionStore.getState().sessions[host.serverId]?.agents.get("agent-16")?.archivedAt,
    ).not.toBeNull();

    // Reconnect: daemon reports agent-16 already archived, while agent-17 & agent-18 are still active.
    failSecondChunkTransient = false;
    const reconnectPayload = makeFetchAgentsPayload({
      entries: entries.slice(16), // agent-17, agent-18 active; agent-1..16 archived (absent)
    });
    fakeClient.fetchAgentsResponses.push(reconnectPayload, reconnectPayload);
    fakeClient.setConnectionState({ status: "disconnected", reason: "transport closed" });
    fakeClient.setConnectionState({ status: "connected" });
    await waitForHostOnline(store, host.serverId);

    await Promise.all([
      store.whenAgentArchiveSettled(host.serverId, "agent-16"),
      store.whenAgentArchiveSettled(host.serverId, "agent-17"),
      store.whenAgentArchiveSettled(host.serverId, "agent-18"),
    ]);

    // agent-16 converged with 0 extra RPCs; agent-17 & agent-18 retried and archived.
    expect(closeItemsCalls.at(-1)?.agentIds).toEqual(["agent-17", "agent-18"]);

    // Unarchive uses unarchiveAgent when feature flag is enabled, and falls back to refreshAgent otherwise.
    store.setAgentArchiveDesired(host.serverId, "agent-1", "active", {
      immediate: true,
      optimisticProjection: true,
    });
    await store.whenAgentArchiveSettled(host.serverId, "agent-1");
    expect(unarchiveCalls).toEqual(["agent-1"]);
    expect(refreshCalls).toEqual([]);

    unarchiveFeature = false;
    useSessionStore.getState().updateSessionServerInfo(host.serverId, {
      serverId: host.serverId,
      hostname: "test",
      version: "0.22.0",
      features: { ownedSubscriptions: true, unarchiveAgent: false },
    });
    store.setAgentArchiveDesired(host.serverId, "agent-2", "active", {
      immediate: true,
      optimisticProjection: true,
    });
    await store.whenAgentArchiveSettled(host.serverId, "agent-2");
    expect(refreshCalls).toEqual(["agent-2"]);

    releaseDemand();
    store.dispose();
    store.syncHosts([]);
    useSessionStore.getState().clearSession(host.serverId);
  });

  it("resyncs directory and settles without deadlocking when DAEMON_REQUEST_TIMEOUT happens while online", async () => {
    const host = makeHost({
      serverId: "srv_online_timeout",
      connections: [{ id: "direct:lan:6767", type: "directTcp", endpoint: "lan:6767" }],
    });
    const fakeClient = new FakeDaemonClient();
    fakeClient.setConnectionState({ status: "connected" });

    const entry1 = makeFetchAgentsEntry({
      id: "agent-timeout-1",
      cwd: "/repo",
      archivedAt: null,
      updatedAt: "2026-10-01T00:00:00.000Z",
    });
    const entry2 = makeFetchAgentsEntry({
      id: "agent-timeout-2",
      cwd: "/repo",
      archivedAt: null,
      updatedAt: "2026-10-01T00:00:00.000Z",
    });
    fakeClient.fetchAgentsResponses.push(makeFetchAgentsPayload({ entries: [entry1, entry2] }));

    let unarchiveAttempts = 0;
    let persistentTimeoutError: unknown = null;
    const unarchiveCalls: string[] = [];

    Object.assign(fakeClient, {
      getLastServerInfoMessage: () => ({
        status: "server_info",
        serverId: host.serverId,
        hostname: "test",
        version: "0.23.0",
        features: { ownedSubscriptions: true, unarchiveAgent: true },
      }),
      unarchiveAgent: async (agentId: string) => {
        unarchiveCalls.push(agentId);
        unarchiveAttempts += 1;
        throw new DaemonConnectionError("Request timed out", "DAEMON_REQUEST_TIMEOUT");
      },
      archiveAgent: async (agentId: string) => {
        if (agentId === "agent-timeout-1") {
          throw new DaemonConnectionError("Request timed out", "DAEMON_REQUEST_TIMEOUT");
        }
        return { archivedAt: "2026-10-01T00:00:00.000Z" };
      },
    });

    const store = new HostRuntimeStore({
      deps: {
        createClient: () => fakeClient as unknown as DaemonClient,
        connectToDaemon: async ({ host: profile }) => ({
          client: fakeClient as unknown as DaemonClient,
          serverId: profile.serverId,
          hostname: null,
        }),
        getClientId: async () => "cid_online_timeout",
      },
    });

    store.syncHosts([host]);
    await waitForHostOnline(store, host.serverId);
    const releaseDemand = store.acquireDirectoryDemand(host.serverId);
    await vi.waitFor(() => {
      expect(store.getSnapshot(host.serverId)?.agentDirectoryStatus).toBe("ready");
    });

    // 1. Archive times out while WebSocket stays online, but daemon already archived agent-timeout-1.
    //    Directory resync observes agent-timeout-1 absent and converges without hanging.
    fakeClient.fetchAgentsResponses.push(makeFetchAgentsPayload({ entries: [entry2] }));
    store.setAgentArchiveDesired(host.serverId, "agent-timeout-1", "archived", {
      immediate: true,
      confirmedRunning: true,
    });
    await store.whenAgentArchiveSettled(host.serverId, "agent-timeout-1");
    expect(store.isAgentArchiving(host.serverId, "agent-timeout-1")).toBe(false);

    // 2. Unarchive keeps timing out while WebSocket stays online: resync + single retry -> clears with onError cleanly.
    fakeClient.fetchAgentsResponses.push(makeFetchAgentsPayload({ entries: [entry2] }));
    store.setAgentArchiveDesired(host.serverId, "agent-timeout-1", "active", {
      immediate: true,
      optimisticProjection: true,
      onError: (error) => {
        persistentTimeoutError = error;
      },
    });
    await store.whenAgentArchiveSettled(host.serverId, "agent-timeout-1");

    expect(unarchiveAttempts).toBe(2);
    expect(unarchiveCalls).toEqual(["agent-timeout-1", "agent-timeout-1"]);
    expect(persistentTimeoutError).toBeInstanceOf(DaemonConnectionError);
    expect(store.isAgentUnarchiving(host.serverId, "agent-timeout-1")).toBe(false);

    // 3. Batch closeItems DAEMON_REQUEST_TIMEOUT while online: single refreshDirectory converges applied item
    //    (agent-timeout-1) and batch-retries the remaining active items (agent-timeout-2, agent-timeout-3).
    const entry3 = makeFetchAgentsEntry({
      id: "agent-timeout-3",
      cwd: "/repo",
      archivedAt: null,
      updatedAt: "2026-10-01T00:00:00.000Z",
    });
    const closeItemsCalls: Array<string[]> = [];
    let failBatchFirstAttempt = true;
    Object.assign(fakeClient, {
      closeItems: async (input: { agentIds?: string[] }) => {
        const agentIds = input.agentIds ?? [];
        closeItemsCalls.push(agentIds);
        if (failBatchFirstAttempt) {
          failBatchFirstAttempt = false;
          throw new DaemonConnectionError("Request timed out", "DAEMON_REQUEST_TIMEOUT");
        }
        return {
          agents: agentIds.map((agentId) => ({
            agentId,
            archivedAt: "2026-10-01T00:00:00.000Z",
          })),
          terminals: [],
          requestId: "close-batch-retry",
        };
      },
    });
    store.restoreAgentSnapshot(
      host.serverId,
      entry1.agent.id,
      normalizeAgentSnapshot(entry1.agent, host.serverId),
    );
    store.restoreAgentSnapshot(
      host.serverId,
      entry3.agent.id,
      normalizeAgentSnapshot(entry3.agent, host.serverId),
    );
    const fetchCountBeforeBatch = fakeClient.fetchAgentsCalls.length;
    fakeClient.fetchAgentsResponses.push(makeFetchAgentsPayload({ entries: [entry2, entry3] }));

    store.setAgentArchiveDesiredBatch(
      [
        { serverId: host.serverId, agentId: "agent-timeout-1", desired: "archived" },
        { serverId: host.serverId, agentId: "agent-timeout-2", desired: "archived" },
        { serverId: host.serverId, agentId: "agent-timeout-3", desired: "archived" },
      ],
      { immediate: true },
    );
    await Promise.all([
      store.whenAgentArchiveSettled(host.serverId, "agent-timeout-1"),
      store.whenAgentArchiveSettled(host.serverId, "agent-timeout-2"),
      store.whenAgentArchiveSettled(host.serverId, "agent-timeout-3"),
    ]);

    expect(fakeClient.fetchAgentsCalls.length - fetchCountBeforeBatch).toBe(1);
    expect(closeItemsCalls).toEqual([
      ["agent-timeout-1", "agent-timeout-2", "agent-timeout-3"],
      ["agent-timeout-2", "agent-timeout-3"],
    ]);

    releaseDemand();
    store.dispose();
    store.syncHosts([]);
    useSessionStore.getState().clearSession(host.serverId);
  });

  it("archiveProviderSubagents resolves active client and feature support per host", async () => {
    const fakeClient = makeConnectedProbeClient(5);
    const archiveCalls: Array<{
      parentId: string;
      options: { subagentIds: readonly string[]; parentSubagentId?: string | null };
    }> = [];
    Object.assign(fakeClient, {
      archiveProviderSubagents: async (
        parentId: string,
        options: { subagentIds: readonly string[]; parentSubagentId?: string | null },
      ) => {
        archiveCalls.push({ parentId, options });
        return {
          requestId: "req-1",
          parentAgentId: parentId,
          archived: options.subagentIds.map((subagentId) => ({
            subagentId,
            archivedAt: "2026-12-16T10:00:00.000Z",
          })),
          skippedIds: [],
          error: null,
        };
      },
    });
    const host = makeHost({ preferredConnectionId: "direct:lan:6767" });
    const store = new HostRuntimeStore({
      storage: createMemoryHostRuntimeStorage(),
      deps: {
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async () => ({
          client: fakeClient as unknown as DaemonClient,
          serverId: host.serverId,
          hostname: null,
        }),
        getClientId: async () => "cid_test_provider_archive",
      },
    });
    store.syncHosts([host]);
    await waitForHostOnline(store, host.serverId);
    const releaseDemand = store.acquireDirectoryDemand(host.serverId);

    useSessionStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        [host.serverId]: {
          ...state.sessions[host.serverId]!,
          serverInfo: {
            serverId: host.serverId,
            hostname: "test",
            version: "0.23.0",
            features: { providerSubagentArchive: true },
          },
        },
      },
    }));

    const result = await store.archiveProviderSubagents(host.serverId, "parent-1", ["child-1"], {
      parentSubagentId: "nested-1",
    });

    expect(archiveCalls).toEqual([
      {
        parentId: "parent-1",
        options: { subagentIds: ["child-1"], parentSubagentId: "nested-1" },
      },
    ]);
    expect(result).toEqual({
      archivedIds: ["child-1"],
      skippedIds: [],
      dismissedIds: [],
      failures: [],
    });

    releaseDemand();
    store.dispose();
    store.syncHosts([]);
    useSessionStore.getState().clearSession(host.serverId);
  });

  it("threads pairing invite through connectToDaemon without persisting it to @paseo:daemon-registry", async () => {
    const storage = createMemoryHostRuntimeStorage();
    const capturedInvites: Array<string | undefined> = [];
    const enrollment = enrollmentFixture();
    const store = new HostRuntimeStore({
      deviceKeys: enrollment.deviceKeys,
      storage,
      deps: {
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async (probe) => {
          const { host, invite } = probe;
          capturedInvites.push(invite);
          return enrollment.answerProbe(probe, {
            client: makeConnectedProbeClient(0),
            serverId: host.serverId || "srv_invited",
            hostname: "invited-host",
          });
        },
        getClientId: async () => "cid_invite_test",
      },
    });

    const pairing = store.beginLinkPairing();
    const linkPromise = pairing.submit(
      "relay://relay.paseo.sh:443/srv_invited?key=pubkey_b64&ssl=true&invite=inv_relay_secret",
    );
    await expect.poll(() => store.getPendingHostConfirmation()).not.toBeNull();
    store.answerHostConfirmation(store.getPendingHostConfirmation()!.id, true);
    const relayResult = await linkPromise;
    expect(relayResult.status).toBe("connected");

    await store.probeAndUpsertDirectConnection({
      endpoint: "192.168.1.20:6767",
      invite: "inv_direct_secret",
    });

    expect(capturedInvites).toContain("inv_relay_secret");
    expect(capturedInvites).toContain("inv_direct_secret");

    const storedRegistry = await storage.getItem("@paseo:daemon-registry");
    expect(storedRegistry).toBeTruthy();
    expect(storedRegistry).not.toContain("inv_relay_secret");
    expect(storedRegistry).not.toContain("inv_direct_secret");

    store.dispose();
    store.syncHosts([]);
    useSessionStore.getState().clearSession("srv_invited");
  });

  const invitedStores: HostRuntimeStore[] = [];
  afterEach(() => {
    for (const store of invitedStores.splice(0)) {
      store.dispose();
      store.syncHosts([]);
    }
    useSessionStore.getState().clearSession("srv_invite_probe");
  });

  interface InvitedHostScript {
    /** Hosts already in the registry. */
    saved?: HostProfile[];
    /** The password the host asks of an invited sign-in. */
    password?: string;
    /** Runs before each invited dial reaches the host. Rejecting is a dial that never did. */
    dial?: (signal: AbortSignal | undefined) => Promise<void>;
  }

  /**
   * A host that names itself `srv_invite_probe` and records the invites it redeemed. Disposed after
   * the test.
   */
  function createInvitedProbeStore(script: InvitedHostScript = {}): {
    store: HostRuntimeStore;
    storage: ReturnType<typeof createMemoryHostRuntimeStorage>;
    invites: string[];
    connectionIds: string[];
  } {
    const invites: string[] = [];
    const connectionIds: string[] = [];
    const storage = createMemoryHostRuntimeStorage(
      script.saved ? { "@paseo:daemon-registry": JSON.stringify(script.saved) } : {},
    );
    const enrollment = enrollmentFixture();
    const store = new HostRuntimeStore({
      deviceKeys: enrollment.deviceKeys,
      storage,
      deps: {
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async (probe) => {
          const { host, connection, invite, signal, acceptServerId } = probe;
          if (invite) await script.dial?.(signal);
          // As DaemonClient does: the host names itself before anything is signed.
          if (acceptServerId?.("srv_invite_probe") === false) {
            throw new DaemonConnectionError("Daemon not accepted", "DAEMON_IDENTITY_MISMATCH");
          }
          if (invite) {
            if (script.password && host.password !== script.password) {
              throw new DaemonAuthenticationError("password_required");
            }
            invites.push(invite);
            connectionIds.push(connection.id);
          }
          return enrollment.answerProbe(probe, {
            client: makeConnectedProbeClient(0),
            serverId: "srv_invite_probe",
            hostname: "tailnet-host",
          });
        },
        getClientId: async () => "cid_invite_probe",
      },
    });
    invitedStores.push(store);
    return { store, storage, invites, connectionIds };
  }

  it("redeems an invited direct link from a pasted link or a scanned QR code through the direct probe", async () => {
    const { store, storage, invites, connectionIds } = createInvitedProbeStore();
    const link = "tcp://100.87.114.102:33367?invite=paseo_inv_test";
    // The second time round the host is saved, and the scanned link asks first.
    answerHostConfirmations(store, true);

    await expect(store.beginLinkPairing().submit(link)).resolves.toMatchObject({
      status: "connected",
      serverId: "srv_invite_probe",
    });
    await expect(store.beginLinkPairing().submitExternal(link)).resolves.toMatchObject({
      status: "connected",
      serverId: "srv_invite_probe",
    });

    expect(connectionIds).toEqual(["direct:100.87.114.102:33367", "direct:100.87.114.102:33367"]);
    expect(invites).toEqual(["paseo_inv_test", "paseo_inv_test"]);
    expect(store.getHosts()[0]?.connections).toEqual([
      expect.objectContaining({
        type: "directTcp",
        endpoint: "100.87.114.102:33367",
        useTls: false,
      }),
    ]);
    expect(await storage.getItem("@paseo:daemon-registry")).not.toContain("paseo_inv_test");

    // A direct address with no invite is the Direct connection form's job, not a pairing link.
    await expect(
      store.beginLinkPairing().submit("tcp://100.87.114.102:33367"),
    ).resolves.toMatchObject({ status: "failed" });
    expect(invites).toHaveLength(2);
  });

  it("keeps the saved hosts when an invited direct link is opened before they load", async () => {
    const { store, storage } = createInvitedProbeStore();
    await storage.setItem(
      "@paseo:daemon-registry",
      JSON.stringify([makeHost({ serverId: "srv_saved" })]),
    );

    await expect(
      store.beginLinkPairing().submitExternal("tcp://100.87.114.102:33367?invite=paseo_inv_test"),
    ).resolves.toMatchObject({ status: "connected" });

    expect(store.getHosts().map((host) => host.serverId)).toEqual([
      "srv_saved",
      "srv_invite_probe",
    ]);
  });

  describe("an invited direct link and a saved host", () => {
    const invitedLink = "tcp://100.87.114.102:33367?invite=paseo_inv_test";
    const relay: HostConnection = {
      id: "relay:relay.paseo.sh:443",
      type: "relay",
      relayEndpoint: "relay.paseo.sh:443",
      daemonPublicKeyB64: "pk_test",
    };
    /** The invited host, saved through another route. */
    const savedOverRelay = makeHost({
      serverId: "srv_invite_probe",
      label: "MacBook Pro",
      password: "saved-secret",
      connections: [relay],
      preferredConnectionId: relay.id,
    });
    const replaceLoginQuestion = {
      id: expect.any(Number),
      kind: "replaceLogin",
      serverId: "srv_invite_probe",
      savedLabel: "MacBook Pro",
      directEndpoint: "100.87.114.102:33367",
    };

    it("does not ask about an opened link for a host that is not saved", async () => {
      const { store, invites } = createInvitedProbeStore({
        saved: [makeHost({ serverId: "srv_other" })],
      });
      const requests = answerHostConfirmations(store, false);

      await expect(store.beginLinkPairing().submitExternal(invitedLink)).resolves.toMatchObject({
        status: "connected",
      });

      expect(requests).toEqual([]);
      expect(invites).toEqual(["paseo_inv_test"]);
    });

    it("asks before an opened link replaces the saved login, and Cancel redeems nothing", async () => {
      const { store, invites } = createInvitedProbeStore({ saved: [savedOverRelay] });
      const requests = answerHostConfirmations(store, false);

      await expect(store.beginLinkPairing().submitExternal(invitedLink)).resolves.toEqual({
        status: "cancelled",
      });

      expect(requests).toEqual([replaceLoginQuestion]);
      expect(invites).toEqual([]);
      expect(store.getHosts()).toEqual([savedOverRelay]);
    });

    it("redeems the opened link once confirmed", async () => {
      const { store, invites } = createInvitedProbeStore({ saved: [savedOverRelay] });
      answerHostConfirmations(store, true);

      await expect(store.beginLinkPairing().submitExternal(invitedLink)).resolves.toMatchObject({
        status: "connected",
        serverId: "srv_invite_probe",
      });

      expect(invites).toEqual(["paseo_inv_test"]);
      expect(store.getHosts()[0]?.connections).toEqual([
        relay,
        expect.objectContaining({ type: "directTcp", endpoint: "100.87.114.102:33367" }),
      ]);
      expect(store.getHosts()[0]?.password).toBe("saved-secret");
    });

    it("does not ask about a pasted link", async () => {
      const { store, invites } = createInvitedProbeStore({ saved: [savedOverRelay] });
      const requests = answerHostConfirmations(store, false);

      await expect(store.beginLinkPairing().submit(invitedLink)).resolves.toMatchObject({
        status: "connected",
      });

      expect(requests).toEqual([]);
      expect(invites).toEqual(["paseo_inv_test"]);
    });

    it("still asks when an opened link that never reached the host is sent from the form", async () => {
      let reachable = false;
      const { store, invites } = createInvitedProbeStore({
        saved: [savedOverRelay],
        dial: async () => {
          if (!reachable) throw new Error("Connection timed out");
        },
      });
      const requests = answerHostConfirmations(store, false);
      const pairing = store.beginLinkPairing();
      await expect(pairing.submitExternal(invitedLink)).resolves.toMatchObject({
        status: "failed",
      });

      reachable = true;
      await expect(pairing.submit(invitedLink)).resolves.toEqual({ status: "cancelled" });

      expect(requests).toEqual([replaceLoginQuestion]);
      expect(invites).toEqual([]);
    });

    it("does not ask again when the approved link is retried with a password", async () => {
      const { store, invites } = createInvitedProbeStore({
        saved: [savedOverRelay],
        password: "host-secret",
      });
      const requests = answerHostConfirmations(store, true);
      const pairing = store.beginLinkPairing();
      await expect(pairing.submitExternal(invitedLink)).resolves.toMatchObject({
        status: "password_required",
      });

      await expect(pairing.submit(invitedLink, "host-secret")).resolves.toMatchObject({
        status: "connected",
      });

      expect(requests).toEqual([replaceLoginQuestion]);
      expect(invites).toEqual(["paseo_inv_test"]);
    });

    it("reports cancelled when aborted before the host names itself", async () => {
      const dialing = createDeferred<void>();
      const { store, invites } = createInvitedProbeStore({
        saved: [savedOverRelay],
        dial: (signal) => dialUntilAborted(signal, dialing.resolve),
      });
      const requests = answerHostConfirmations(store, true);
      const attempt = new AbortController();
      const outcome = store.beginLinkPairing().submitExternal(invitedLink, attempt.signal);
      await dialing.promise;

      attempt.abort();

      await expect(outcome).resolves.toEqual({ status: "cancelled" });
      expect(requests).toEqual([]);
      expect(invites).toEqual([]);
    });

    it("withdraws the question and reports cancelled when aborted while asking", async () => {
      const { store, invites } = createInvitedProbeStore({ saved: [savedOverRelay] });
      const asked = nextHostConfirmationChange(store);
      const attempt = new AbortController();
      const outcome = store.beginLinkPairing().submitExternal(invitedLink, attempt.signal);
      await asked;

      attempt.abort();

      await expect(outcome).resolves.toEqual({ status: "cancelled" });
      expect(store.getPendingHostConfirmation()).toBeNull();
      expect(invites).toEqual([]);
    });
  });

  it("redeems invited opened links before reporting connected and propagates rejections", async () => {
    const storage = createMemoryHostRuntimeStorage();
    const capturedProbes: Array<{ serverId: string; invite: string | undefined }> = [];
    let nextProbeError: Error | null = null;
    const enrollment = enrollmentFixture();
    const store = new HostRuntimeStore({
      deviceKeys: enrollment.deviceKeys,
      storage,
      deps: {
        createClient: () => new FakeDaemonClient() as unknown as DaemonClient,
        connectToDaemon: async (probe) => {
          const { host, invite } = probe;
          capturedProbes.push({ serverId: host.serverId, invite });
          if (nextProbeError) throw nextProbeError;
          return enrollment.answerProbe(probe, {
            client: makeConnectedProbeClient(0),
            serverId: host.serverId,
            hostname: "invited-deep-host",
          });
        },
        getClientId: async () => "cid_opened_invite",
      },
    });
    answerHostConfirmations(store, true);

    const invitedOfferUrl = encodeOfferUrl({
      ...makeOffer({ serverId: "srv_deep_invite" }),
      invite: "inv_deep_offer_123",
    });
    await expect(store.beginLinkPairing().submitExternal(invitedOfferUrl)).resolves.toMatchObject({
      status: "connected",
      serverId: "srv_deep_invite",
    });
    expect(capturedProbes).toContainEqual({
      serverId: "srv_deep_invite",
      invite: "inv_deep_offer_123",
    });

    const invitedConnectUrl =
      "https://app.paseo.sh/#connect=" +
      encodeURIComponent(
        "relay://relay.paseo.sh:443/srv_deep_connect?key=pk_connect&ssl=true&invite=inv_deep_connect_456",
      );
    await expect(store.beginLinkPairing().submitExternal(invitedConnectUrl)).resolves.toMatchObject(
      {
        status: "connected",
        serverId: "srv_deep_connect",
      },
    );
    expect(capturedProbes).toContainEqual({
      serverId: "srv_deep_connect",
      invite: "inv_deep_connect_456",
    });

    nextProbeError = new DaemonHelloRejectedError({
      reason: "invalid_invite",
      accepts: ["invite"],
      message: "Invalid invite",
    });
    const rejectedUrl = encodeOfferUrl({
      ...makeOffer({ serverId: "srv_deep_rejected" }),
      invite: "inv_bad_999",
    });
    await expect(store.beginLinkPairing().submitExternal(rejectedUrl)).resolves.toMatchObject({
      status: "refused",
      rejection: { reason: "invalid_invite", message: "Invalid invite" },
    });
    expect(store.getHosts().some((host) => host.serverId === "srv_deep_rejected")).toBe(false);

    store.dispose();
    store.syncHosts([]);
  });

  it("omits deviceKeyStore from runtime clients for owner local IPC socket and pipe", async () => {
    const { createMemoryDeviceKeyStore } = await import("@getpaseo/client");
    const keyStore = createMemoryDeviceKeyStore();
    const getDeviceKeyStore = vi.fn(() => keyStore);
    const throwingKeyStore = vi.fn(() => {
      throw new Error("AsyncStorage unavailable");
    });
    const host = makeHost({ serverId: "srv_owner_ipc", label: "Owner" });
    const unavailableOrigin = () => {
      throw new Error("No origin host in this test");
    };
    const socketConfig = buildRuntimeClientConfig({
      host,
      connection: { id: "socket:/tmp/owner.sock", type: "directSocket", path: "/tmp/owner.sock" },
      clientId: "cid_owner_ipc",
      runtimeGeneration: 1,
      getConnectedOrigin: unavailableOrigin,
      getDeviceKeyStore: throwingKeyStore,
    });
    const pipeConfig = buildRuntimeClientConfig({
      host,
      connection: {
        id: "pipe:\\\\.\\pipe\\paseo-owner-123",
        type: "directPipe",
        path: "\\\\.\\pipe\\paseo-owner-123",
      },
      clientId: "cid_owner_ipc",
      runtimeGeneration: 1,
      getConnectedOrigin: unavailableOrigin,
      getDeviceKeyStore: throwingKeyStore,
    });
    const tcpConfig = buildRuntimeClientConfig({
      host,
      connection: { id: "direct:lan:6767", type: "directTcp", endpoint: "lan:6767" },
      clientId: "cid_owner_ipc",
      runtimeGeneration: 1,
      getConnectedOrigin: unavailableOrigin,
      getDeviceKeyStore,
    });

    expect(socketConfig.deviceKeyStore).toBeUndefined();
    expect(pipeConfig.deviceKeyStore).toBeUndefined();
    expect(throwingKeyStore).not.toHaveBeenCalled();
    expect(tcpConfig.deviceKeyStore).toBe(keyStore);
    expect(getDeviceKeyStore).toHaveBeenCalledTimes(1);
  });

  it("leaves the saved password out of invite pairing and keeps it saved", async () => {
    const savedRelay: HostConnection = {
      id: "relay:relay.paseo.sh:443",
      type: "relay",
      relayEndpoint: "relay.paseo.sh:443",
      useTls: false,
      daemonPublicKeyB64: "pk_test_offer",
    };
    const storage = createMemoryHostRuntimeStorage({
      "@paseo:daemon-registry": JSON.stringify([
        makeHost({
          serverId: "srv_offer",
          label: "Saved Host",
          password: "stale-saved-password",
          connections: [savedRelay],
          preferredConnectionId: savedRelay.id,
        }),
      ]),
      "@paseo:e2e": "1",
    });
    const probeAttempts: Array<{ password: string | undefined; invite: string | undefined }> = [];
    const enrollment = enrollmentFixture();
    const deps: HostRuntimeControllerDeps = {
      createClient: () => makeConnectedProbeClient(0) as unknown as DaemonClient,
      connectToDaemon: async (probe) => {
        const { host, invite } = probe;
        probeAttempts.push({ password: host.password, invite });
        if (host.password === "stale-saved-password" && !invite) {
          throw new DaemonHelloRejectedError({
            reason: "incorrect_password",
            accepts: ["invite"],
            message: "Incorrect password",
          });
        }
        return enrollment.answerProbe(probe, {
          client: makeConnectedProbeClient(0),
          serverId: host.serverId || "srv_offer",
          hostname: "Saved Host",
        });
      },
      getClientId: async () => "cid_stale_pw_invite",
    };
    const { deviceKeys } = enrollment;
    const store = new HostRuntimeStore({ storage, deps, deviceKeys });

    store.boot();
    await onceHostSnapshotMatches(
      store,
      "srv_offer",
      (snapshot) => snapshot?.helloRejection?.reason === "incorrect_password",
    );

    const invitedUrl = encodeOfferUrl({
      ...makeOffer({ serverId: "srv_offer", daemonPublicKeyB64: "pk_test_offer" }),
      invite: "inv_fresh_owner_device",
    });
    await expect(store.beginLinkPairing().submit(invitedUrl)).resolves.toMatchObject({
      status: "connected",
      serverId: "srv_offer",
    });

    expect(probeAttempts).toContainEqual({
      password: undefined,
      invite: "inv_fresh_owner_device",
    });
    expect(probeAttempts).not.toContainEqual({
      password: "stale-saved-password",
      invite: "inv_fresh_owner_device",
    });

    await waitForHostOnline(store, "srv_offer");
    expect(store.getHosts()[0]?.password).toBe("stale-saved-password");
    const persisted = JSON.parse((await storage.getItem("@paseo:daemon-registry")) ?? "[]");
    expect(persisted[0]?.password).toBe("stale-saved-password");
    store.dispose();
    store.syncHosts([]);
  });

  it.each([
    { daemon: "redeems the invitation", redeemedInvite: true, revoked: ["cred_saved"] },
    { daemon: "admits without redeeming it", redeemedInvite: false, revoked: [] },
  ])(
    "pairing an online host by invitation, a daemon that $daemon leaves $revoked revoked",
    async ({ redeemedInvite, revoked }) => {
      const offer = makeOffer({ serverId: "srv_offer", daemonPublicKeyB64: "pk_online" });
      const relay = relayConnectionFromOffer(offer);
      const saved = makeConnectedProbeClient(0);
      saved.currentCredentialId = "cred_saved";
      const invited = makeConnectedProbeClient(0);
      invited.currentCredentialId = "cred_invited";
      const enrollment = enrollmentFixture();
      const store = new HostRuntimeStore({
        deviceKeys: enrollment.deviceKeys,
        storage: createMemoryHostRuntimeStorage({
          "@paseo:daemon-registry": JSON.stringify([
            makeHost({
              serverId: "srv_offer",
              label: "Saved Host",
              connections: [relay],
              preferredConnectionId: relay.id,
            }),
          ]),
          "@paseo:e2e": "1",
        }),
        deps: {
          createClient: () => saved as unknown as DaemonClient,
          connectToDaemon: async (probe) => {
            const found = {
              client: probe.invite ? invited : saved,
              serverId: "srv_offer",
              hostname: "Saved Host",
            };
            // A daemon that admits without redeeming leaves the invitation unused.
            return redeemedInvite
              ? enrollment.answerProbe(probe, found)
              : { ...found, client: found.client as unknown as DaemonClient };
          },
          getClientId: async () => "cid_online_invite",
        },
      });
      invitedStores.push(store);
      store.boot();
      await waitForHostOnline(store, "srv_offer");

      await store
        .beginLinkPairing()
        .submit(encodeOfferUrl({ ...offer, invite: "inv_online_host" }));
      await vi.waitFor(() => expect(store.getClient("srv_offer")).toBe(invited));
      // The replaced client closes after any revocation it was due.
      await vi.waitFor(() => expect(saved.getConnectionState().status).toBe("disconnected"));

      expect(saved.revokedCredentials).toEqual(revoked);
    },
  );

  it("pairing a new host by invitation connects with the client that redeemed it", async () => {
    let connectAttempts = 0;
    const invitedClient = makeConnectedProbeClient(0);
    const enrollment = enrollmentFixture();
    const store = new HostRuntimeStore({
      deviceKeys: enrollment.deviceKeys,
      storage: createMemoryHostRuntimeStorage({ "@paseo:e2e": "1" }),
      deps: {
        createClient: () => makeConnectedProbeClient(0) as unknown as DaemonClient,
        connectToDaemon: async (probe) => {
          const { host } = probe;
          connectAttempts += 1;
          return enrollment.answerProbe(probe, {
            client: invitedClient,
            serverId: host.serverId || "srv_new_invited",
            hostname: "New Host",
          });
        },
        getClientId: async () => "cid_new_invited",
      },
    });
    answerHostConfirmations(store, true);
    store.boot();

    const invitedUrl = encodeOfferUrl({
      ...makeOffer({ serverId: "srv_new_invited", daemonPublicKeyB64: "pk_new_invited" }),
      invite: "inv_new_host",
    });
    await store.beginLinkPairing().submit(invitedUrl);
    await waitForHostOnline(store, "srv_new_invited");

    expect(store.getClient("srv_new_invited")).toBe(invitedClient);
    expect(connectAttempts).toBe(1);

    store.dispose();
    store.syncHosts([]);
  });

  it("pairing a saved host over a new relay keeps that client and probes the other route once", async () => {
    const savedDirect: HostConnection = {
      id: "direct:lan:6767",
      type: "directTcp",
      endpoint: "lan:6767",
    };
    const offer = makeOffer({ serverId: "srv_offer", daemonPublicKeyB64: "pk_new_relay" });
    const newRelay = relayConnectionFromOffer(offer);
    const storage = createMemoryHostRuntimeStorage({
      "@paseo:daemon-registry": JSON.stringify([
        makeHost({
          serverId: "srv_offer",
          label: "Saved Host",
          connections: [savedDirect],
          preferredConnectionId: savedDirect.id,
        }),
      ]),
      "@paseo:e2e": "1",
    });
    type ConnectResult = Awaited<ReturnType<HostRuntimeControllerDeps["connectToDaemon"]>>;
    const attemptsByRoute = new Map<string, number>();
    const probeDeferreds = new Map<
      string,
      Array<ReturnType<typeof createDeferred<ConnectResult>>>
    >();
    const directProbeStarted = createDeferred<void>();
    let paired = false;
    const invitedClient = makeConnectedProbeClient(0);
    const enrollment = enrollmentFixture();
    const store = new HostRuntimeStore({
      deviceKeys: enrollment.deviceKeys,
      storage,
      deps: {
        createClient: () => makeConnectedProbeClient(0) as unknown as DaemonClient,
        connectToDaemon: async (probe) => {
          const { host, connection, invite } = probe;
          if (invite) {
            paired = true;
            return enrollment.answerProbe(probe, {
              client: invitedClient,
              serverId: host.serverId || "srv_offer",
              hostname: "Saved Host",
            });
          }
          if (!paired) {
            throw new Error("LAN unreachable before pairing");
          }
          attemptsByRoute.set(connection.id, (attemptsByRoute.get(connection.id) ?? 0) + 1);
          if (connection.id === savedDirect.id) directProbeStarted.resolve();
          const deferred = createDeferred<ConnectResult>();
          const queue = probeDeferreds.get(connection.id) ?? [];
          queue.push(deferred);
          probeDeferreds.set(connection.id, queue);
          return deferred.promise;
        },
        getClientId: async () => "cid_saved_host_new_relay",
      },
    });
    try {
      answerHostConfirmations(store, true);

      const invitedUrl = encodeOfferUrl({
        ...offer,
        invite: "inv_first_relay",
      });
      await store.beginLinkPairing().submit(invitedUrl);
      await directProbeStarted.promise;

      for (const deferred of probeDeferreds.get(savedDirect.id) ?? []) {
        deferred.reject(new Error("LAN unreachable"));
      }
      await waitForHostOnline(store, "srv_offer");
      await store.runProbeCycleNow("srv_offer");

      expect(store.getSnapshot("srv_offer")?.activeConnectionId).toBe(newRelay.id);
      expect(store.getClient("srv_offer")).toBe(invitedClient);
      expect(Object.fromEntries(attemptsByRoute)).toEqual({ [savedDirect.id]: 1 });
    } finally {
      store.dispose();
      store.syncHosts([]);
    }
  });

  it("finishes pairing without waiting for the probes of the host's other routes", async () => {
    const savedRelay: HostConnection = {
      id: "relay:relay.paseo.sh:443",
      type: "relay",
      relayEndpoint: "relay.paseo.sh:443",
      useTls: false,
      daemonPublicKeyB64: "pk_test_offer",
    };
    const storage = createMemoryHostRuntimeStorage({
      "@paseo:daemon-registry": JSON.stringify([
        makeHost({
          serverId: "srv_offer",
          label: "Saved Host",
          connections: [savedRelay],
          preferredConnectionId: savedRelay.id,
        }),
      ]),
      "@paseo:e2e": "1",
    });
    let enrolled = false;
    const enrollment = enrollmentFixture();
    const store = new HostRuntimeStore({
      deviceKeys: enrollment.deviceKeys,
      storage,
      deps: {
        createClient: () => makeConnectedProbeClient(0) as unknown as DaemonClient,
        connectToDaemon: async (probe) => {
          const { host, invite } = probe;
          if (enrolled) return new Promise<never>(() => undefined);
          if (!invite) {
            throw new DaemonHelloRejectedError({
              reason: "auth_required",
              accepts: ["invite"],
              message: "Daemon requires authentication",
            });
          }
          enrolled = true;
          return enrollment.answerProbe(probe, {
            client: makeConnectedProbeClient(0),
            serverId: host.serverId || "srv_offer",
            hostname: "Saved Host",
          });
        },
        getClientId: async () => "cid_pairing_not_blocked",
      },
    });
    store.boot();
    await onceHostSnapshotMatches(
      store,
      "srv_offer",
      (snapshot) => snapshot?.helloRejection?.reason === "auth_required",
    );

    const invitedUrl = encodeOfferUrl({
      ...makeOffer({ serverId: "srv_offer", daemonPublicKeyB64: "pk_test_offer" }),
      invite: "inv_slow_routes",
    });
    await expect(store.beginLinkPairing().submit(invitedUrl)).resolves.toMatchObject({
      status: "connected",
    });

    store.dispose();
    store.syncHosts([]);
  });

  it("tries a route again after an invitation enrolls the device that it refused", async () => {
    const savedRelay: HostConnection = {
      id: "relay:relay.paseo.sh:443",
      type: "relay",
      relayEndpoint: "relay.paseo.sh:443",
      useTls: false,
      daemonPublicKeyB64: "pk_test_offer",
    };
    const storage = createMemoryHostRuntimeStorage({
      "@paseo:daemon-registry": JSON.stringify([
        makeHost({
          serverId: "srv_offer",
          label: "Saved Host",
          connections: [savedRelay],
          preferredConnectionId: savedRelay.id,
        }),
      ]),
      "@paseo:e2e": "1",
    });
    let enrolled = false;
    const enrollment = enrollmentFixture();
    const store = new HostRuntimeStore({
      deviceKeys: enrollment.deviceKeys,
      storage,
      deps: {
        createClient: () => makeConnectedProbeClient(0) as unknown as DaemonClient,
        connectToDaemon: async (probe) => {
          const { host, invite } = probe;
          if (!enrolled && !invite) {
            throw new DaemonHelloRejectedError({
              reason: "auth_required",
              accepts: ["invite"],
              message: "Daemon requires authentication",
            });
          }
          enrolled = true;
          return enrollment.answerProbe(probe, {
            client: makeConnectedProbeClient(0),
            serverId: host.serverId || "srv_offer",
            hostname: "Saved Host",
          });
        },
        getClientId: async () => "cid_refused_then_invited",
      },
    });

    store.boot();
    await onceHostSnapshotMatches(
      store,
      "srv_offer",
      (snapshot) => snapshot?.helloRejection?.reason === "auth_required",
    );

    const invitedUrl = encodeOfferUrl({
      ...makeOffer({ serverId: "srv_offer", daemonPublicKeyB64: "pk_test_offer" }),
      invite: "inv_after_refusal",
    });
    await store.beginLinkPairing().submit(invitedUrl);

    await waitForHostOnline(store, "srv_offer");

    store.dispose();
    store.syncHosts([]);
  });

  it("ignores a late auth_required refusal from an in-flight pre-enrollment probe after invite pairing", async () => {
    useHostRuntimeClock();
    const savedRelay: HostConnection = {
      id: "relay:relay.paseo.sh:443",
      type: "relay",
      relayEndpoint: "relay.paseo.sh:443",
      useTls: false,
      daemonPublicKeyB64: "pk_test_offer",
    };
    const storage = createMemoryHostRuntimeStorage({
      "@paseo:daemon-registry": JSON.stringify([
        makeHost({
          serverId: "srv_offer",
          label: "Saved Host",
          connections: [savedRelay],
          preferredConnectionId: savedRelay.id,
        }),
      ]),
      "@paseo:e2e": "1",
    });

    type ConnectResult = Awaited<ReturnType<HostRuntimeControllerDeps["connectToDaemon"]>>;
    const preEnrollmentStarted = createDeferred<void>();
    const preEnrollmentProbe = createDeferred<ConnectResult>();
    const enrolledClient = makeConnectedProbeClient(0);

    const enrollment = enrollmentFixture();
    const store = new HostRuntimeStore({
      deviceKeys: enrollment.deviceKeys,
      storage,
      deps: {
        createClient: () => makeConnectedProbeClient(0) as unknown as DaemonClient,
        connectToDaemon: async (probe) => {
          const { host, invite } = probe;
          if (invite) {
            return enrollment.answerProbe(probe, {
              client: enrolledClient,
              serverId: host.serverId || "srv_offer",
              hostname: "Saved Host",
            });
          }
          preEnrollmentStarted.resolve();
          return preEnrollmentProbe.promise;
        },
        getClientId: async () => "cid_late_refusal_race",
      },
    });
    try {
      store.boot();
      await preEnrollmentStarted.promise;

      const invitedUrl = encodeOfferUrl({
        ...makeOffer({ serverId: "srv_offer", daemonPublicKeyB64: "pk_test_offer" }),
        invite: "inv_while_probe_pending",
      });
      await expect(store.beginLinkPairing().submit(invitedUrl)).resolves.toMatchObject({
        status: "connected",
        serverId: "srv_offer",
      });

      preEnrollmentProbe.reject(
        new DaemonHelloRejectedError({
          reason: "auth_required",
          accepts: ["invite"],
          message: "Daemon requires authentication",
        }),
      );
      await preEnrollmentProbe.promise.catch(() => undefined);

      // A refused route is no longer sampled, so a fresh latency means the refusal was ignored.
      enrolledClient.heartbeatReportsRtt(42);
      await vi.advanceTimersByTimeAsync(60_000);

      const snapshot = store.getSnapshot("srv_offer");
      expect(snapshot?.probeByConnectionId.get(savedRelay.id)).toEqual({
        status: "available",
        latencyMs: 42,
      });
      expect(snapshot?.connectionStatus).toBe("online");
      expect(snapshot?.helloRejection).toBeNull();
    } finally {
      store.dispose();
      store.syncHosts([]);
    }
  });

  it("starts device keypair migration concurrently with reading the stored host registry", async () => {
    const registryRead = createDeferred<string | null>();
    const baseStorage = createMemoryHostRuntimeStorage({
      "@paseo:e2e": "1",
    });
    const storage: HostRuntimeStorage = {
      ...baseStorage,
      getItem: (key) =>
        key === "@paseo:daemon-registry" ? registryRead.promise : baseStorage.getItem(key),
    };
    const migrationStarted = createDeferred<void>();
    const deviceKeys = {
      ...createAppDeviceKeyStore({ storage: inMemoryDeviceKeyStorage().storage }),
      migrateSharedKeypair: vi.fn(async (getSavedServerIds: () => Promise<readonly string[]>) => {
        migrationStarted.resolve();
        await getSavedServerIds();
      }),
    };

    const store = new HostRuntimeStore({
      storage,
      deviceKeys,
      deps: {
        createClient: () => makeConnectedProbeClient(0) as unknown as DaemonClient,
        connectToDaemon: async () => {
          throw new Error("Unexpected connection probe");
        },
        getClientId: async () => "cid_parallel_boot",
      },
    });

    try {
      let registryResolved = false;
      const bootPromise = store.boot();
      // Migration must start before the host registry read resolves.
      await migrationStarted.promise;
      expect(registryResolved).toBe(false);

      registryResolved = true;
      registryRead.resolve(JSON.stringify([]));
      await bootPromise;
      expect(store.getHostRegistryStatus()).toBe("ready");
    } finally {
      registryRead.resolve(null);
      store.dispose();
      store.syncHosts([]);
    }
  });
});
