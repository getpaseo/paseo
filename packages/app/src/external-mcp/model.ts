import type {
  DaemonPermission,
  ExternalMcpAccess,
  ExternalMcpApproval,
  ExternalMcpCredential,
  ExternalMcpStatus,
  SessionOutboundMessage,
  TunnelProviderInfo,
} from "@getpaseo/protocol/messages";

/** A daemon subscription as the client hands it out: a snapshot, then change messages. */
export interface ExternalMcpObservation<Snapshot> {
  subscribe(observer: {
    snapshot(snapshot: Snapshot): void;
    update(message: SessionOutboundMessage): void;
    error?(error: unknown): void;
  }): () => void;
  release(): Promise<void>;
}

export interface ExternalMcpConfigPatch {
  enabled?: boolean;
  listenHost?: string;
  port?: number;
  tunnelProviderId?: string | null;
  publicUrl?: string | null;
}

/** The part of the daemon client External MCP settings use. */
export interface ExternalMcpClient {
  getLastServerInfoMessage(): { features?: { externalMcp?: boolean } | null } | null;
  observeExternalMcpStatus(): ExternalMcpObservation<{ status: ExternalMcpStatus }>;
  observeExternalMcpAccess(): ExternalMcpObservation<ExternalMcpAccess>;
  configureExternalMcp(patch: ExternalMcpConfigPatch): Promise<ExternalMcpStatus>;
  listTunnelProviders(): Promise<{ providers: TunnelProviderInfo[] }>;
  createExternalMcpToken(input: {
    label: string;
    permissions: DaemonPermission[];
  }): Promise<{ credential: ExternalMcpCredential; token: string }>;
  revokeExternalMcpCredential(credentialId: string): Promise<boolean>;
  decideExternalMcpApproval(
    input:
      | { approvalId: string; decision: "approve"; permissions: DaemonPermission[] }
      | { approvalId: string; decision: "deny" },
  ): Promise<void>;
  createExternalMcpApprovalCode(
    permissions: DaemonPermission[],
  ): Promise<{ code: string; expiresAt: string }>;
}

/** Where the model finds the host's client. The client changes as the host reconnects. */
export interface ExternalMcpHost {
  getClient(): ExternalMcpClient | null;
  subscribe(listener: () => void): () => void;
}

export type ExternalMcpLoad<T> =
  | { kind: "loading" }
  | { kind: "ready"; value: T }
  | { kind: "error"; message: string };

export type ExternalMcpState =
  | { host: "offline" }
  | { host: "unsupported" }
  | {
      host: "online";
      status: ExternalMcpLoad<ExternalMcpStatus>;
      /** Fails on its own when this device may not manage access; status still shows. */
      access: ExternalMcpLoad<ExternalMcpAccess>;
      /** The sign-in this device asks the owner about now, or null. */
      prompt: ExternalMcpApproval | null;
    };

export class ExternalMcpUnavailableError extends Error {
  constructor() {
    super("The host is not connected.");
    this.name = "ExternalMcpUnavailableError";
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const OFFLINE: ExternalMcpState = { host: "offline" };
const UNSUPPORTED: ExternalMcpState = { host: "unsupported" };

/**
 * One host's External MCP: its status, the apps and tokens that can reach it, and the sign-ins
 * waiting for approval. Settings and the approval prompt share one model per host, so the host
 * sends each change once. The model observes the host only while something is subscribed.
 */
export function createExternalMcpModel(host: ExternalMcpHost) {
  let state: ExternalMcpState = OFFLINE;
  let client: ExternalMcpClient | null = null;
  let stopObserving: (() => void) | null = null;
  let stopHost: (() => void) | null = null;
  // Sign-ins the owner closed the prompt for. They stay pending and listed in settings.
  const dismissed = new Set<string>();
  // A sign-in the owner reopened from settings goes ahead of older ones.
  let reviewing: string | null = null;
  const listeners = new Set<() => void>();

  const publish = (next: ExternalMcpState) => {
    state = next;
    for (const listener of listeners) listener();
  };

  const promptFor = (access: ExternalMcpLoad<ExternalMcpAccess>): ExternalMcpApproval | null => {
    if (access.kind !== "ready") return null;
    const pending = new Set(access.value.approvals.map((approval) => approval.id));
    for (const id of dismissed) if (!pending.has(id)) dismissed.delete(id);
    if (reviewing && !pending.has(reviewing)) reviewing = null;
    const open = access.value.approvals.filter((approval) => !dismissed.has(approval.id));
    return open.find((approval) => approval.id === reviewing) ?? open[0] ?? null;
  };

  const update = (change: {
    status?: ExternalMcpLoad<ExternalMcpStatus>;
    access?: ExternalMcpLoad<ExternalMcpAccess>;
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

  const observe = (observed: ExternalMcpClient): (() => void) => {
    const current = () => client === observed;
    const status = observed.observeExternalMcpStatus();
    const access = observed.observeExternalMcpAccess();
    status.subscribe({
      snapshot: (snapshot) => {
        if (current()) update({ status: { kind: "ready", value: snapshot.status } });
      },
      update: (message) => {
        if (current() && message.type === "external_mcp.status.changed") {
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
        if (current() && message.type === "external_mcp.access.changed") {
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
            console.error("External MCP subscription cleanup failed", error),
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
    // COMPAT(externalMcp): added in v0.19.0, remove gate after 2027-06-01.
    if (next.getLastServerInfoMessage()?.features?.externalMcp !== true) {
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

  const requireClient = (): ExternalMcpClient => {
    if (!client || state.host !== "online") throw new ExternalMcpUnavailableError();
    return client;
  };

  return {
    getSnapshot: (): ExternalMcpState => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      if (!stopHost) start();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) stop();
      };
    },
    async configure(patch: ExternalMcpConfigPatch): Promise<void> {
      const status = await requireClient().configureExternalMcp(patch);
      update({ status: { kind: "ready", value: status } });
    },
    async listTunnelProviders(): Promise<TunnelProviderInfo[]> {
      return (await requireClient().listTunnelProviders()).providers;
    },
    createToken(input: { label: string; permissions: readonly DaemonPermission[] }) {
      return requireClient().createExternalMcpToken({
        label: input.label,
        permissions: [...input.permissions],
      });
    },
    async revoke(credentialId: string): Promise<void> {
      await requireClient().revokeExternalMcpCredential(credentialId);
    },
    approve(approvalId: string, permissions: readonly DaemonPermission[]): Promise<void> {
      return requireClient().decideExternalMcpApproval({
        approvalId,
        decision: "approve",
        permissions: [...permissions],
      });
    },
    deny(approvalId: string): Promise<void> {
      return requireClient().decideExternalMcpApproval({ approvalId, decision: "deny" });
    },
    createApprovalCode(permissions: readonly DaemonPermission[]) {
      return requireClient().createExternalMcpApprovalCode([...permissions]);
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

export type ExternalMcpModel = ReturnType<typeof createExternalMcpModel>;
