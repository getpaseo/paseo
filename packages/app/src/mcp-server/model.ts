import type {
  DaemonPermission,
  McpServerAccess,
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
  listenHost?: string;
  port?: number;
  tunnelProviderId?: string | null;
  publicUrl?: string | null;
  auth?: McpServerConfigureAuthPatch;
}

/** The part of the daemon client MCP Server settings use. */
export interface McpServerClient {
  getLastServerInfoMessage(): { features?: { mcpServer?: boolean } | null } | null;
  observeMcpServerStatus(): McpServerObservation<{ status: McpServerStatus }>;
  observeMcpServerAccess(): McpServerObservation<McpServerAccess>;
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

/** Where the model finds the host's client. The client changes as the host reconnects. */
export interface McpServerHost {
  getClient(): McpServerClient | null;
  subscribe(listener: () => void): () => void;
}

export type McpServerLoad<T> =
  | { kind: "loading" }
  | { kind: "ready"; value: T }
  | { kind: "error"; message: string };

export type McpServerState =
  | { host: "offline" }
  | { host: "unsupported" }
  | {
      host: "online";
      status: McpServerLoad<McpServerStatus>;
      /** Fails on its own when this device may not manage access; status still shows. */
      access: McpServerLoad<McpServerAccess>;
      /** The sign-in this device asks the owner about now, or null. */
      prompt: McpServerApproval | null;
    };

export class McpServerUnavailableError extends Error {
  constructor() {
    super("The host is not connected.");
    this.name = "McpServerUnavailableError";
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const OFFLINE: McpServerState = { host: "offline" };
const UNSUPPORTED: McpServerState = { host: "unsupported" };

/**
 * One host's MCP Server: its status, auth mode, the apps and tokens that can reach it, and the
 * sign-ins waiting for approval. Settings and the approval prompt share one model per host, so the
 * host sends each change once. The model observes the host only while something is subscribed.
 */
export function createMcpServerModel(host: McpServerHost) {
  let state: McpServerState = OFFLINE;
  let client: McpServerClient | null = null;
  let stopObserving: (() => void) | null = null;
  let stopHost: (() => void) | null = null;
  // Sign-ins the owner closed the prompt for. They stay pending and listed in settings.
  const dismissed = new Set<string>();
  // A sign-in the owner reopened from settings goes ahead of older ones.
  let reviewing: string | null = null;
  const listeners = new Set<() => void>();

  const publish = (next: McpServerState) => {
    state = next;
    for (const listener of listeners) listener();
  };

  const promptFor = (access: McpServerLoad<McpServerAccess>): McpServerApproval | null => {
    if (access.kind !== "ready") return null;
    const pending = new Set(access.value.approvals.map((approval) => approval.id));
    for (const id of dismissed) if (!pending.has(id)) dismissed.delete(id);
    if (reviewing && !pending.has(reviewing)) reviewing = null;
    const open = access.value.approvals.filter((approval) => !dismissed.has(approval.id));
    return open.find((approval) => approval.id === reviewing) ?? open[0] ?? null;
  };

  const update = (change: {
    status?: McpServerLoad<McpServerStatus>;
    access?: McpServerLoad<McpServerAccess>;
  }) => {
    if (state.host !== "online") return;
    const access = change.access ?? state.access;
    publish({
      host: "online",
      status: change.status ?? state.status,
      access,
      prompt: promptFor(access),
    });
  };

  const observe = (observed: McpServerClient): (() => void) => {
    const current = () => client === observed;
    const status = observed.observeMcpServerStatus();
    const access = observed.observeMcpServerAccess();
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
    access.subscribe({
      snapshot: ({ credentials, approvals }) => {
        if (current()) update({ access: { kind: "ready", value: { credentials, approvals } } });
      },
      update: (message) => {
        if (current() && message.type === "mcp_server.access.changed") {
          const { credentials, approvals } = message.payload;
          update({ access: { kind: "ready", value: { credentials, approvals } } });
        }
      },
      error: (error) => {
        if (current()) update({ access: { kind: "error", message: errorMessage(error) } });
      },
    });
    return () => {
      for (const observation of [status, access]) {
        void observation
          .release()
          .catch((error: unknown) =>
            console.error("MCP Server subscription cleanup failed", error),
          );
      }
    };
  };

  const sync = () => {
    const candidate = host.getClient();
    // The runtime keeps a client across reconnects but clears server info until the handshake.
    const next = candidate?.getLastServerInfoMessage() ? candidate : null;
    if (next === client) return;
    stopObserving?.();
    stopObserving = null;
    client = next;
    if (!next) {
      publish(OFFLINE);
      return;
    }
    // COMPAT(mcpServer): added in v0.19.1, remove gate after 2027-06-01.
    if (next.getLastServerInfoMessage()?.features?.mcpServer !== true) {
      publish(UNSUPPORTED);
      return;
    }
    publish({
      host: "online",
      status: { kind: "loading" },
      access: { kind: "loading" },
      prompt: null,
    });
    try {
      stopObserving = observe(next);
    } catch (error) {
      // The client refuses to observe when its connection dropped after the handshake. The host
      // runtime then reports the change, and the next sync starts over.
      const failed = { kind: "error" as const, message: errorMessage(error) };
      update({ status: failed, access: failed });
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
