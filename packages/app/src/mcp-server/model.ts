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
    features?: { mcpServer?: boolean; mcpServerOAuth?: boolean } | null;
    /** What this device may do on the host. Absent from hosts that grant everything. */
    permissions?: readonly DaemonPermission[] | null;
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
}

export type McpServerLoad<T> =
  | { kind: "loading" }
  | { kind: "ready"; value: T }
  | { kind: "error"; message: string };

/** Access, which only a device that can manage access is allowed to read. */
export type McpServerAccessLoad = McpServerLoad<McpServerAccess> | { kind: "forbidden" };

/** Cached MCP Server state retained while a host reconnects. */
export interface McpServerOnlineState {
  /** Whether the host lets apps sign in. Hosts from before sign-in only take tokens. */
  signIn: boolean;
  status: McpServerLoad<McpServerStatus>;
  /** Fails on its own when this device may not manage access; status still shows. */
  access: McpServerAccessLoad;
  /** The sign-in this device asks the owner about now, or null. */
  prompt: McpServerApproval | null;
}

export type McpServerState =
  | {
      host: "offline";
      /** Last known state from before disconnect, kept read-only while offline. */
      last?: McpServerOnlineState;
    }
  | { host: "unsupported" }
  | ({ host: "online" } & McpServerOnlineState);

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
      prompt: promptFor(access),
    });
  };

  const observe = (observed: McpServerClient, mayRead: boolean): (() => void) => {
    const current = () => client === observed;
    const status = observed.observeMcpServerStatus();
    const access = mayRead ? observed.observeMcpServerAccess() : null;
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
        if (current()) update({ access: { kind: "ready", value: toAccess(snapshot) } });
      },
      update: (message) => {
        if (current() && message.type === "mcp_server.access.changed") {
          update({ access: { kind: "ready", value: toAccess(message.payload) } });
        }
      },
      error: (error) => {
        if (current()) update({ access: { kind: "error", message: errorMessage(error) } });
      },
    });
    return () => {
      for (const observation of access ? [status, access] : [status]) {
        void observation
          .release()
          .catch((error: unknown) =>
            console.error("MCP Server subscription cleanup failed", error),
          );
      }
    };
  };

  const cachedSnapshot = (): McpServerOnlineState | undefined => {
    let candidate: McpServerOnlineState | undefined;
    if (state.host === "online") {
      candidate = state;
    } else if (state.host === "offline") {
      candidate = state.last;
    }
    if (!candidate) return undefined;
    if (candidate.status.kind === "ready" || candidate.access.kind === "ready") {
      return {
        signIn: candidate.signIn,
        status: candidate.status,
        access: candidate.access,
        prompt: candidate.prompt,
      };
    }
    return undefined;
  };

  const sync = () => {
    const candidate = host.getClient();
    // The runtime keeps a client across reconnects but clears server info until the handshake.
    const next = candidate?.getLastServerInfoMessage() ? candidate : null;
    if (next === client) return;
    stopObserving?.();
    stopObserving = null;
    client = next;
    const previous = cachedSnapshot();
    if (!next) {
      publish(previous ? { host: "offline", last: previous } : OFFLINE);
      return;
    }
    // COMPAT(mcpServer): added in v0.21.4, remove gate after 2027-06-14.
    const features = next.getLastServerInfoMessage()?.features;
    if (features?.mcpServer !== true) {
      publish(UNSUPPORTED);
      return;
    }
    const mayRead = mayReadAccess(next);
    const initialStatus: McpServerLoad<McpServerStatus> =
      previous?.status.kind === "ready" ? previous.status : { kind: "loading" };
    let initialAccess: McpServerAccessLoad = { kind: "forbidden" };
    if (mayRead) {
      initialAccess = previous?.access.kind === "ready" ? previous.access : { kind: "loading" };
    }
    publish({
      host: "online",
      // COMPAT(mcpServerOAuth): added in v0.21.4, remove gate after 2027-06-14.
      signIn: features.mcpServerOAuth === true,
      status: initialStatus,
      access: initialAccess,
      prompt: mayRead ? promptFor(initialAccess) : null,
    });
    try {
      stopObserving = observe(next, mayRead);
    } catch (error) {
      // The client refuses to observe when its connection dropped after the handshake. The host
      // runtime then reports the change, and the next sync starts over.
      const failed = { kind: "error" as const, message: errorMessage(error) };
      update({
        status: initialStatus.kind === "ready" ? initialStatus : failed,
        access:
          initialAccess.kind === "ready" || initialAccess.kind === "forbidden"
            ? initialAccess
            : failed,
      });
    }
  };

  const start = () => {
    stopHost = host.subscribe(sync);
    sync();
  };

  const stop = () => {
    stopHost?.();
    stopHost = null;
    stopObserving?.();
    stopObserving = null;
    client = null;
    const previous = cachedSnapshot();
    state = previous ? { host: "offline", last: previous } : OFFLINE;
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
