import type {
  DaemonPermission,
  McpServerApproval,
  McpServerConfigureAuthPatch,
  McpServerCredential,
  McpServerStatus,
  SessionOutboundMessage,
  TunnelProviderInfo,
} from "@getpaseo/protocol/messages";

/** A daemon subscription as the client hands it out: a snapshot, then change messages. */
export interface McpServerObservation<Snapshot> {
  subscribe(observer: {
    snapshot(snapshot: Snapshot): void;
    update(message: SessionOutboundMessage): void;
    error?(error: unknown): void;
  }): () => void;
  release(): Promise<void>;
}

export interface McpServerConfigPatch {
  enabled?: boolean;
  tunnelProviderId?: string | null;
  publicUrl?: string | null;
  auth?: McpServerConfigureAuthPatch;
}

/** What the daemon sends for access. `approvals` is absent from daemons without sign-in. */
interface McpServerAccessWire {
  credentials: McpServerCredential[];
  approvals?: McpServerApproval[];
}

/** The part of the daemon client MCP Server settings use. */
export interface McpServerClient {
  getLastServerInfoMessage(): {
    serverId?: string;
    features?: { mcpServer?: boolean; mcpServerOAuth?: boolean } | null;
    /** What this device may do on the host. Absent from hosts that grant everything. */
    permissions?: readonly DaemonPermission[] | null;
    /** Signed-in account on the host, when the host uses accounts. */
    currentAccount?: { id: string } | null;
    /** Admitted device credential on this connection, when present. */
    currentCredentialId?: string | null;
  } | null;
  observeMcpServerStatus(): McpServerObservation<{ status: McpServerStatus }>;
  observeMcpServerAccess(): McpServerObservation<McpServerAccessWire>;
  configureMcpServer(patch: McpServerConfigPatch): Promise<McpServerStatus>;
  listTunnelProviders(): Promise<{ providers: TunnelProviderInfo[] }>;
  createMcpServerToken(input: {
    label: string;
    permissions: DaemonPermission[];
  }): Promise<{ credential: McpServerCredential; token: string }>;
  revokeMcpServerCredential(credentialId: string): Promise<boolean>;
  decideMcpServerApproval(
    input:
      | { approvalId: string; decision: "approve"; permissions: DaemonPermission[] }
      | { approvalId: string; decision: "deny" },
  ): Promise<void>;
  createMcpServerApprovalCode(
    permissions: DaemonPermission[],
  ): Promise<{ code: string; expiresAt: string }>;
}

/** The tokens and sign-ins that can reach the server, and the sign-ins waiting for the owner. */
export interface McpServerAccess {
  credentials: McpServerCredential[];
  approvals: McpServerApproval[];
}

/** Where the model finds the host's client. The client changes as the host reconnects. */
export interface McpServerHost {
  getClient(): McpServerClient | null;
  subscribe(listener: () => void): () => void;
  /** False once the host is removed from the runtime, clearing any retained snapshot. */
  hasHost?(): boolean;
  /** Monotonic connection epoch, so same-client reconnects re-observe cleanly. */
  getConnectionEpoch?(): number;
}

export type McpServerLoad<T> =
  | { kind: "loading" }
  | { kind: "ready"; value: T }
  | { kind: "error"; message: string };

/** Access, which only a device that can manage access is allowed to read. */
export type McpServerAccessLoad = McpServerLoad<McpServerAccess> | { kind: "forbidden" };

export interface McpServerRetained {
  /** Whether the host lets apps sign in. Hosts from before sign-in only take tokens. */
  signIn: boolean;
  status: McpServerLoad<McpServerStatus>;
  /** Fails on its own when this device may not manage access; status still shows. */
  access: McpServerAccessLoad;
}

export type McpServerState =
  | { host: "offline"; retained?: McpServerRetained }
  | { host: "unsupported" }
  | ({
      host: "online";
      /** The sign-in this device asks the owner about now, or null. */
      prompt: McpServerApproval | null;
    } & McpServerRetained);

export class McpServerUnavailableError extends Error {
  constructor() {
    super("The host is not connected.");
    this.name = "McpServerUnavailableError";
  }
}

/**
 * Whether this device may read who can reach the server. A host that lists no permissions grants
 * everything. A device without `access.manage` would only be refused, so it never asks.
 */
function mayReadAccess(client: McpServerClient): boolean {
  const permissions = client.getLastServerInfoMessage()?.permissions;
  return !permissions || permissions.includes("access.manage");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toAccess(wire: McpServerAccessWire): McpServerAccess {
  // COMPAT(mcpServerOAuth): added in v0.21.4, remove fallback after 2027-06-14.
  return { credentials: wire.credentials, approvals: wire.approvals ?? [] };
}

function sessionIdentity(
  info: NonNullable<ReturnType<McpServerClient["getLastServerInfoMessage"]>>,
): string {
  return JSON.stringify([
    info.serverId ?? null,
    info.currentAccount?.id ?? null,
    info.currentCredentialId ?? null,
  ]);
}

function retainedFrom(state: McpServerState): McpServerRetained | undefined {
  if (state.host === "offline") return state.retained;
  if (state.host === "online" && state.status.kind === "ready") {
    return { signIn: state.signIn, status: state.status, access: state.access };
  }
  return undefined;
}

function initialAccess(mayRead: boolean, kept: McpServerRetained | undefined): McpServerAccessLoad {
  if (!mayRead) return { kind: "forbidden" };
  if (kept?.access.kind === "ready") return kept.access;
  return { kind: "loading" };
}

function releaseObservation(observation: McpServerObservation<unknown>): void {
  void observation
    .release()
    .catch((error: unknown) => console.error("MCP Server subscription cleanup failed", error));
}

const OFFLINE: McpServerState = { host: "offline" };
const UNSUPPORTED: McpServerState = { host: "unsupported" };

/**
 * One host's MCP Server: its status, auth modes, the tokens and sign-ins that can reach it, and the
 * sign-ins waiting for approval. Settings and the approval prompt share one model per host, so the
 * host sends each change once. The model observes the host only while something is subscribed.
 */
export function createMcpServerModel(host: McpServerHost) {
  let state: McpServerState = OFFLINE;
  let client: McpServerClient | null = null;
  let connectedEpoch: number | null = null;
  let lastIdentity: string | null = null;
  let accessFresh = false;
  let stopObserving: (() => void) | null = null;
  let stopHost: (() => void) | null = null;
  // Sign-ins the owner closed the prompt for. They stay waiting and listed in settings.
  const dismissed = new Set<string>();
  // A sign-in the owner reopened from settings goes ahead of older ones.
  let reviewing: string | null = null;
  const listeners = new Set<() => void>();

  const publish = (next: McpServerState) => {
    state = next;
    for (const listener of listeners) listener();
  };

  const resetSession = () => {
    stopObserving?.();
    stopObserving = null;
    client = null;
    connectedEpoch = null;
    lastIdentity = null;
    accessFresh = false;
    dismissed.clear();
    reviewing = null;
  };

  const promptFor = (access: McpServerAccessLoad): McpServerApproval | null => {
    if (access.kind !== "ready") return null;
    const waiting = new Set(access.value.approvals.map((approval) => approval.id));
    for (const id of dismissed) if (!waiting.has(id)) dismissed.delete(id);
    if (reviewing && !waiting.has(reviewing)) reviewing = null;
    const open = access.value.approvals.filter((approval) => !dismissed.has(approval.id));
    return open.find((approval) => approval.id === reviewing) ?? open[0] ?? null;
  };

  const update = (change: {
    status?: McpServerLoad<McpServerStatus>;
    access?: McpServerAccessLoad;
  }) => {
    if (state.host !== "online") return;
    const access = change.access ?? state.access;
    publish({
      host: "online",
      signIn: state.signIn,
      status: change.status ?? state.status,
      access,
      prompt: accessFresh ? promptFor(access) : null,
    });
  };

  const observe = (
    observed: McpServerClient,
    epoch: number | null,
    mayRead: boolean,
  ): (() => void) => {
    const current = () => client === observed && connectedEpoch === epoch;
    const status = observed.observeMcpServerStatus();
    let access: McpServerObservation<McpServerAccessWire> | null = null;
    if (mayRead) {
      try {
        access = observed.observeMcpServerAccess();
      } catch (error) {
        releaseObservation(status);
        throw error;
      }
    }
    status.subscribe({
      snapshot: (snapshot) => {
        if (current()) update({ status: { kind: "ready", value: snapshot.status } });
      },
      update: (message) => {
        if (current() && message.type === "mcp_server.status.changed") {
          update({ status: { kind: "ready", value: message.payload.status } });
        }
      },
      error: (error) => {
        if (current()) update({ status: { kind: "error", message: errorMessage(error) } });
      },
    });
    access?.subscribe({
      snapshot: (snapshot) => {
        if (!current()) return;
        accessFresh = true;
        update({ access: { kind: "ready", value: toAccess(snapshot) } });
      },
      update: (message) => {
        if (!current() || message.type !== "mcp_server.access.changed") return;
        accessFresh = true;
        update({ access: { kind: "ready", value: toAccess(message.payload) } });
      },
      error: (error) => {
        if (!current()) return;
        accessFresh = false;
        update({ access: { kind: "error", message: errorMessage(error) } });
      },
    });
    return () => {
      for (const observation of access ? [status, access] : [status]) {
        releaseObservation(observation);
      }
    };
  };

  const connectClient = (
    next: McpServerClient,
    serverInfo: NonNullable<ReturnType<McpServerClient["getLastServerInfoMessage"]>>,
    nextEpoch: number | null,
    previousRetained: McpServerRetained | undefined,
  ) => {
    // COMPAT(mcpServer): added in v0.21.4, remove gate after 2027-06-14.
    const features = serverInfo.features;
    if (features?.mcpServer !== true) {
      lastIdentity = null;
      dismissed.clear();
      reviewing = null;
      publish(UNSUPPORTED);
      return;
    }
    const nextIdentity = sessionIdentity(serverInfo);
    const sameSession = lastIdentity !== null && lastIdentity === nextIdentity;
    lastIdentity = nextIdentity;
    if (!sameSession) {
      dismissed.clear();
      reviewing = null;
    }
    const kept = sameSession ? previousRetained : undefined;
    const mayRead = mayReadAccess(next);
    // COMPAT(mcpServerOAuth): added in v0.21.4, remove gate after 2027-06-14.
    const signIn = features.mcpServerOAuth === true;
    publish({
      host: "online",
      signIn,
      status: kept ? kept.status : { kind: "loading" },
      access: initialAccess(mayRead, kept),
      // Hold prompt at null until a fresh access snapshot arrives on this connection.
      prompt: null,
    });
    try {
      stopObserving = observe(next, nextEpoch, mayRead);
    } catch (error) {
      // The client refuses to observe when its connection dropped after the handshake. Clear
      // client/epoch so stale data is never locked in as live and the next sync retries cleanly.
      stopObserving = null;
      client = null;
      connectedEpoch = null;
      accessFresh = false;
      const failed = { kind: "error" as const, message: errorMessage(error) };
      publish({
        host: "online",
        signIn,
        status: failed,
        access: mayRead ? failed : { kind: "forbidden" },
        prompt: null,
      });
    }
  };

  const sync = () => {
    if (host.hasHost && !host.hasHost()) {
      resetSession();
      if (state !== OFFLINE) publish(OFFLINE);
      return;
    }
    const candidate = host.getClient();
    // The runtime keeps a client across reconnects but clears server info until the handshake.
    const serverInfo = candidate?.getLastServerInfoMessage() ?? null;
    const next = candidate && serverInfo ? candidate : null;
    const nextEpoch = next ? (host.getConnectionEpoch?.() ?? null) : null;
    if (
      next === client &&
      nextEpoch === connectedEpoch &&
      (next !== null || state.host === "offline")
    ) {
      return;
    }
    const previousRetained = retainedFrom(state);
    stopObserving?.();
    stopObserving = null;
    client = next;
    connectedEpoch = nextEpoch;
    accessFresh = false;
    if (!next || !serverInfo) {
      publish(previousRetained ? { host: "offline", retained: previousRetained } : OFFLINE);
      return;
    }
    connectClient(next, serverInfo, nextEpoch, previousRetained);
  };

  const start = () => {
    stopHost = host.subscribe(sync);
    sync();
  };

  const stop = () => {
    stopHost?.();
    stopHost = null;
    resetSession();
    state = OFFLINE;
  };

  const requireClient = (): McpServerClient => {
    if (!client || state.host !== "online") throw new McpServerUnavailableError();
    return client;
  };

  return {
    getSnapshot: (): McpServerState => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      if (!stopHost) start();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) stop();
      };
    },
    async configure(patch: McpServerConfigPatch): Promise<void> {
      const status = await requireClient().configureMcpServer(patch);
      update({ status: { kind: "ready", value: status } });
    },
    async listTunnelProviders(): Promise<TunnelProviderInfo[]> {
      return (await requireClient().listTunnelProviders()).providers;
    },
    createToken(input: { label: string; permissions: readonly DaemonPermission[] }) {
      return requireClient().createMcpServerToken({
        label: input.label,
        permissions: [...input.permissions],
      });
    },
    async revoke(credentialId: string): Promise<void> {
      await requireClient().revokeMcpServerCredential(credentialId);
    },
    approve(approvalId: string, permissions: readonly DaemonPermission[]): Promise<void> {
      return requireClient().decideMcpServerApproval({
        approvalId,
        decision: "approve",
        permissions: [...permissions],
      });
    },
    deny(approvalId: string): Promise<void> {
      return requireClient().decideMcpServerApproval({ approvalId, decision: "deny" });
    },
    createApprovalCode(permissions: readonly DaemonPermission[]) {
      return requireClient().createMcpServerApprovalCode([...permissions]);
    },
    /** Stops prompting for a sign-in without deciding it. Settings still lists it. */
    dismissPrompt(approvalId: string): void {
      dismissed.add(approvalId);
      if (reviewing === approvalId) reviewing = null;
      update({});
    },
    /** Prompts again for a sign-in the owner closed earlier. */
    reviewApproval(approvalId: string): void {
      dismissed.delete(approvalId);
      reviewing = approvalId;
      update({});
    },
  };
}

export type McpServerModel = ReturnType<typeof createMcpServerModel>;
