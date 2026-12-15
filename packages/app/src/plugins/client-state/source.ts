import { i18n } from "@/i18n/i18next";
import type { PluginClientSnapshot, PluginClientStateSource } from "@getpaseo/plugin/client/host";
import type { PluginProviderSubagentSnapshot, PluginTerminalSnapshot } from "@getpaseo/plugin";
import { useCreateFlowStore } from "@/stores/create-flow-store";
import { useSessionStore, type SessionState } from "@/stores/session-store";
import { normalizeWorkspaceOpaqueId } from "@/utils/workspace-identity";
import { connectedPluginHosts } from "./connected-hosts";
import { pluginProviderSubagents } from "./provider-subagents";
import { pluginTerminals } from "./terminals";
import { entityRefs } from "./refs";
import {
  createPluginAgentSnapshot,
  createPluginProjectSnapshot,
  createPluginWorkspaceSnapshot,
} from "./snapshots";

export interface PluginConnectedHostsSource {
  subscribe(listener: () => void): () => void;
  getSnapshot(): readonly string[];
}

/** Data observed on every connected host while a plugin reads it. */
export interface PluginObservedSource<Snapshot> {
  subscribe(listener: () => void): () => void;
  getSnapshot(): readonly Snapshot[];
  getErrors?(): ReadonlyMap<string, Error>;
}

/** Holds one subscription to an observed source while any reader demands it. */
function createDemand(source: PluginObservedSource<unknown>) {
  const subscribers = new Set<() => void>();
  let release: (() => void) | null = null;
  return {
    add(listener: () => void) {
      subscribers.add(listener);
      release ??= source.subscribe(() => {
        for (const subscriber of subscribers) subscriber();
      });
    },
    remove(listener: () => void) {
      subscribers.delete(listener);
      if (subscribers.size > 0 || !release) return;
      release();
      release = null;
    },
  };
}

const emptyTerminals: readonly PluginTerminalSnapshot[] = Object.freeze([]);
const emptyProviderSubagents: readonly PluginProviderSubagentSnapshot[] = Object.freeze([]);
const listeners = new Set<() => void>();
let releaseStores: (() => void) | null = null;

// Every plugin host shares one subscription to each app store.
function subscribeStores(listener: () => void): () => void {
  if (!releaseStores) {
    const notify = () => {
      for (const subscriber of listeners) subscriber();
    };
    i18n.on("languageChanged", notify);
    const releaseSession = useSessionStore.subscribe((state) => {
      for (const hostId of hostProjections.keys()) {
        if (!state.sessions[hostId]) hostProjections.delete(hostId);
      }
      notify();
    });
    const releaseCreate = useCreateFlowStore.subscribe(notify);
    releaseStores = () => {
      i18n.off("languageChanged", notify);
      releaseSession();
      releaseCreate();
    };
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && releaseStores) {
      releaseStores();
      releaseStores = null;
      hostProjections.clear();
    }
  };
}

interface HostProjection {
  language: string;
  workspaces: SessionState["workspaces"];
  agents: SessionState["agents"];
  projects: SessionState["projects"];
  activity: SessionState["workspaceAgentActivity"];
  pending: ReturnType<typeof useCreateFlowStore.getState>["pendingByDraftId"];
  snapshot: Pick<PluginClientSnapshot, "workspaces" | "agents" | "projects">;
  workspaceById: Map<string, PluginClientSnapshot["workspaces"][number]>;
  agentById: Map<string, PluginClientSnapshot["agents"][number]>;
  projectById: Map<string, PluginClientSnapshot["projects"][number]>;
}
const hostProjections = new Map<string, HostProjection>();

function projectHost(hostId: string): HostProjection | null {
  const session = useSessionStore.getState().sessions[hostId];
  if (!session) {
    hostProjections.delete(hostId);
    return null;
  }
  const pending = useCreateFlowStore.getState().pendingByDraftId;
  const previous = hostProjections.get(hostId);
  const unchanged =
    previous &&
    previous.language === i18n.language &&
    previous.workspaces === session.workspaces &&
    previous.agents === session.agents &&
    previous.projects === session.projects &&
    previous.activity === session.workspaceAgentActivity &&
    previous.pending === pending;
  if (unchanged) return previous;
  const workspaces = Array.from(session.workspaces.values(), (workspace) => {
    const activity = session.workspaceAgentActivity.get(workspace.id);
    const root = activity ? session.agents.get(activity.agentId) : undefined;
    return createPluginWorkspaceSnapshot(workspace, hostId, {
      pendingCreateAttempts: pending,
      workspaceAgentActivity: session.workspaceAgentActivity,
      parentAgent: root ? createPluginAgentSnapshot(root, workspace.id).parentAgent : null,
    });
  });
  const agents: PluginClientSnapshot["agents"][number][] = [];
  for (const agent of session.agents.values()) {
    const workspaceId = normalizeWorkspaceOpaqueId(agent.workspaceId);
    if (!workspaceId || agent.archivedAt) continue;
    agents.push(createPluginAgentSnapshot(agent, workspaceId));
  }
  const projects = Array.from(session.projects.values(), (project) =>
    createPluginProjectSnapshot(project, hostId),
  );
  const projection: HostProjection = {
    language: i18n.language,
    workspaces: session.workspaces,
    agents: session.agents,
    projects: session.projects,
    activity: session.workspaceAgentActivity,
    pending,
    snapshot: {
      workspaces: Object.freeze(workspaces),
      agents: Object.freeze(agents),
      projects: Object.freeze(projects),
    },
    workspaceById: new Map(workspaces.map((workspace) => [workspace.id, workspace])),
    agentById: new Map(agents.map((agent) => [agent.id, agent])),
    projectById: new Map(projects.map((project) => [project.ref.id, project])),
  };
  hostProjections.set(hostId, projection);
  return projection;
}

function sameSequence<T>(left: readonly T[], right: readonly T[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/** A host scope only resolves legacy string ids. Ref lookups and collections span hosts. */
export function createPluginClientStateSource(
  serverId?: string,
  options: {
    hosts?: PluginConnectedHostsSource;
    terminals?: PluginObservedSource<PluginTerminalSnapshot>;
    providerSubagents?: PluginObservedSource<PluginProviderSubagentSnapshot>;
  } = {},
): PluginClientStateSource {
  const terminals = options.terminals ?? pluginTerminals;
  const providerSubagents = options.providerSubagents ?? pluginProviderSubagents;
  const hosts = options.hosts ?? connectedPluginHosts;
  const subscribers = new Set<() => void>();
  const terminalDemand = createDemand(terminals);
  const providerSubagentDemand = createDemand(providerSubagents);
  let release: (() => void) | null = null;
  let previousProjections: readonly HostProjection[] = [];
  let previousTerminals = emptyTerminals;
  let previousTerminalErrors: ReadonlyMap<string, Error> | undefined;
  let previousProviderSubagents = emptyProviderSubagents;
  let previousProviderSubagentErrors: ReadonlyMap<string, Error> | undefined;
  const emptySnapshot: PluginClientSnapshot = {
    workspaces: [],
    agents: [],
    projects: [],
    terminals: emptyTerminals,
    providerSubagents: emptyProviderSubagents,
  };
  let snapshot = emptySnapshot;
  function getSnapshot(): PluginClientSnapshot {
    const ids = hosts.getSnapshot();
    const projections: HostProjection[] = [];
    for (const id of ids) {
      const projection = projectHost(id);
      if (projection) projections.push(projection);
    }
    const terminalSnapshots = terminals.getSnapshot();
    const terminalErrors = terminals.getErrors?.();
    const providerSubagentSnapshots = providerSubagents.getSnapshot();
    const providerSubagentErrors = providerSubagents.getErrors?.();
    if (
      sameSequence(previousProjections, projections) &&
      previousTerminals === terminalSnapshots &&
      previousTerminalErrors === terminalErrors &&
      previousProviderSubagents === providerSubagentSnapshots &&
      previousProviderSubagentErrors === providerSubagentErrors
    )
      return snapshot;
    previousProjections = projections;
    previousTerminals = terminalSnapshots;
    previousTerminalErrors = terminalErrors;
    previousProviderSubagents = providerSubagentSnapshots;
    previousProviderSubagentErrors = providerSubagentErrors;
    snapshot = Object.freeze({
      workspaces: Object.freeze(projections.flatMap((host) => host.snapshot.workspaces)),
      agents: Object.freeze(projections.flatMap((host) => host.snapshot.agents)),
      projects: Object.freeze(projections.flatMap((host) => host.snapshot.projects)),
      terminals: terminalSnapshots,
      terminalErrors,
      providerSubagents: providerSubagentSnapshots,
      providerSubagentErrors,
    });
    return snapshot;
  }
  return {
    subscribe(listener, demand) {
      subscribers.add(listener);
      if (demand?.terminals) terminalDemand.add(listener);
      if (demand?.providerSubagents) providerSubagentDemand.add(listener);
      if (!release) {
        const notify = () => {
          for (const subscriber of subscribers) subscriber();
        };
        const releaseStore = subscribeStores(notify);
        const releaseHosts = hosts.subscribe(notify);
        release = () => {
          releaseStore();
          releaseHosts();
        };
      }
      return () => {
        subscribers.delete(listener);
        terminalDemand.remove(listener);
        providerSubagentDemand.remove(listener);
        if (subscribers.size === 0 && release) {
          release();
          release = null;
          previousProjections = [];
          previousTerminals = emptyTerminals;
          previousTerminalErrors = undefined;
          previousProviderSubagents = emptyProviderSubagents;
          previousProviderSubagentErrors = undefined;
          snapshot = emptySnapshot;
        }
      };
    },
    getSnapshot,
    getWorkspace(reference) {
      const ref =
        typeof reference === "string" && serverId
          ? entityRefs.workspace(serverId, reference)
          : reference;
      if (typeof ref === "string") return null;
      return projectHost(ref.hostId)?.workspaceById.get(ref.id) ?? null;
    },
    getAgent(reference) {
      const ref =
        typeof reference === "string" && serverId
          ? entityRefs.agent(serverId, reference)
          : reference;
      if (typeof ref === "string") return null;
      const projected = projectHost(ref.hostId)?.agentById.get(ref.id);
      if (projected) return projected;
      const session = useSessionStore.getState().sessions[ref.hostId];
      const detail = session?.agents.get(ref.id) ?? session?.agentDetails.get(ref.id);
      const workspaceId = normalizeWorkspaceOpaqueId(detail?.workspaceId);
      return detail && workspaceId ? createPluginAgentSnapshot(detail, workspaceId) : null;
    },
    getProject: (ref) => projectHost(ref.hostId)?.projectById.get(ref.id) ?? null,
    getTerminal(ref) {
      const error = terminals.getErrors?.().get(ref.hostId);
      if (error) throw error;
      return terminals.getSnapshot().find((terminal) => terminal.ref === ref) ?? null;
    },
    getProviderSubagent(ref) {
      const error = providerSubagents.getErrors?.().get(ref.hostId);
      if (error) throw error;
      return providerSubagents.getSnapshot().find((subagent) => subagent.ref === ref) ?? null;
    },
  };
}
