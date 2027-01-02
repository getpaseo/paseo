import { describe, expect, it } from "vitest";
import type { DaemonClient, FetchAgentsEntry } from "@getpaseo/client/internal/daemon-client";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import {
  selectAgentTimelineState,
  selectAgentTurnPresentation,
  useSessionStore,
  type WorkspaceDescriptor,
} from "@/stores/session-store";
import { normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import type { DirectoryReplicaMutation } from "@/runtime/replica-cache";
import { useDraftStore } from "@/stores/draft-store";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { AgentDirectoryReplica } from "./agent-replica";

function payload(title: string): AgentSnapshotPayload {
  return {
    id: "agent",
    provider: "codex",
    cwd: "/repo",
    model: null,
    createdAt: "2026-07-17T00:00:00.000Z",
    updatedAt: "2026-07-17T00:01:00.000Z",
    lastUserMessageAt: null,
    status: "idle",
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
    title,
    labels: {},
  };
}

function entry(agent: AgentSnapshotPayload): FetchAgentsEntry {
  return {
    agent,
    project: {
      projectKey: "/repo",
      projectName: "repo",
      checkout: {
        cwd: "/repo",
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

class CountingWorkspaces extends Map<string, WorkspaceDescriptor> {
  reads = 0;

  override *entries(): MapIterator<[string, WorkspaceDescriptor]> {
    for (const row of super.entries()) {
      this.reads++;
      yield row;
    }
  }

  override [Symbol.iterator]() {
    return this.entries();
  }

  override *values(): MapIterator<WorkspaceDescriptor> {
    for (const [, workspace] of this) yield workspace;
  }

  override *keys(): MapIterator<string> {
    for (const [id] of this) yield id;
  }

  override forEach(
    callback: (value: WorkspaceDescriptor, key: string, map: this) => void,
    thisArg?: unknown,
  ) {
    for (const [id, workspace] of this) callback.call(thisArg, workspace, id, this);
  }
}

function seedCountingWorkspaces(serverId: string): CountingWorkspaces {
  const workspaces = new CountingWorkspaces();
  for (const id of ["matching", "later"]) {
    workspaces.set(id, {
      id,
      name: id,
      workspaceDirectory: "/repo",
      workspaceKind: "worktree",
      projectId: "project",
      projectDisplayName: "project",
      projectRootPath: "/repo",
      projectKind: "git",
      createdAt: null,
      lastUserMessageAt: null,
      status: "done",
      statusEnteredAt: null,
      archivingAt: null,
      diffStat: null,
      scripts: [],
    });
  }
  // setWorkspaces copies entries into a plain Map, so seed the counting fixture directly.
  useSessionStore.setState(({ sessions }) => ({
    sessions: { ...sessions, [serverId]: { ...sessions[serverId]!, workspaces } },
  }));
  return workspaces;
}

describe("AgentDirectoryReplica", () => {
  it.each([
    { scenario: "explicit ID", modern: false, explicit: "given", expected: "given", reads: 0 },
    { scenario: "known ID", modern: false, previous: "known", expected: "known", reads: 0 },
    { scenario: "modern daemon", modern: true, expected: undefined, reads: 0 },
    { scenario: "legacy first match", modern: false, expected: "matching", reads: 1 },
  ])(
    "reads $reads workspace entries for $scenario",
    ({ scenario, modern, explicit, previous, expected, reads }) => {
      const serverId = `agent-replica-workspace-fallback-${scenario}`;
      const store = useSessionStore.getState();
      store.initializeSession(serverId, null);
      try {
        store.updateSessionServerInfo(serverId, {
          serverId,
          hostname: null,
          version: "test",
          features: { workspaceMultiplicity: modern },
        });
        const workspaces = seedCountingWorkspaces(serverId);
        const replica = new AgentDirectoryReplica(serverId, () => undefined);
        if (previous) {
          replica.applyDelta({
            kind: "upsert",
            ...entry({ ...payload("Initial"), workspaceId: previous }),
          });
          workspaces.reads = 0;
        }
        replica.applyDelta({
          kind: "upsert",
          ...entry({ ...payload("Update"), workspaceId: explicit }),
        });
        expect(workspaces.reads).toBe(reads);
        expect(replica.snapshot().get("agent")?.workspaceId).toBe(expected);
      } finally {
        store.clearSession(serverId);
      }
    },
  );

  it.each(["delta", "snapshot"] as const)(
    "preserves history and unsent drafts when the active directory removes an agent by %s",
    (removal) => {
      const serverId = `agent-replica-history-${removal}`;
      const store = useSessionStore.getState();
      store.initializeSession(serverId, null);
      const replica = new AgentDirectoryReplica(serverId, () => undefined);
      const draftKey = buildDraftStoreKey({ serverId, agentId: "agent" });
      const draft = {
        text: "Keep this unsent draft",
        attachments: [
          {
            kind: "workspace_file" as const,
            path: "README.md",
            selection: { kind: "whole_file" as const },
          },
        ],
      };
      useDraftStore.getState().saveDraftInput({ draftKey, draft });
      const archived = { ...payload("archived"), archivedAt: "2026-09-11T00:00:00.000Z" };
      replica.submitTimelineAgent(replica.captureTimeline("agent"), archived);
      store.applyAgentTimelineResponseState(serverId, "agent", {
        items: [
          {
            kind: "assistant_message",
            id: "reply",
            text: "server history",
            timestamp: new Date(),
            timelineCursor: { epoch: "e", seq: 1, anchorSeq: 1 },
          },
        ],
        head: [],
        range: { epoch: "e", startSeq: 1, endSeq: 1 },
        older: "none",
        newer: false,
        synchronized: true,
        acknowledgedClientMessageIds: [],
      });
      if (removal === "delta") replica.applyDelta({ kind: "remove", agentId: "agent" });
      else replica.commitSnapshot([], []);
      expect(selectAgentTimelineState(store.getSession(serverId), "agent")).toMatchObject({
        status: "synced",
        items: [{ text: "server history" }],
      });
      expect(useDraftStore.getState().getDraftInput(draftKey)).toEqual(draft);
      replica.remove("agent");
      expect(useDraftStore.getState().getDraftInput(draftKey)).toBeUndefined();
      expect(selectAgentTimelineState(store.getSession(serverId), "agent")).toMatchObject({
        status: "cold",
      });
      store.clearSession(serverId);
    },
  );

  it.each([
    { placement: "a project", project: entry(payload("fetched")).project },
    { placement: "no project", project: null },
  ])(
    "keeps an active agent fetched by id with $placement in the active directory",
    ({ project }) => {
      const serverId = `agent-replica-fetched-${project ? "project" : "no-project"}`;
      useSessionStore.getState().initializeSession(serverId, null);
      const replica = new AgentDirectoryReplica(serverId, () => undefined);

      // A current daemon names the agent's workspace, with or without a project.
      replica.acceptFetched({ agent: { ...payload("fetched"), workspaceId: "ws" }, project });

      const session = useSessionStore.getState().sessions[serverId]!;
      expect(session.agents.get("agent")?.projectPlacement).toEqual(project);
      expect(session.agentDetails.has("agent")).toBe(false);
    },
  );

  it("keeps an archived agent fetched by id out of the active directory", () => {
    const serverId = "agent-replica-fetched-archived";
    useSessionStore.getState().initializeSession(serverId, null);
    const replica = new AgentDirectoryReplica(serverId, () => undefined);

    replica.acceptFetched({
      agent: { ...payload("archived"), archivedAt: "2026-09-11T00:00:00.000Z" },
      project: null,
    });

    const session = useSessionStore.getState().sessions[serverId]!;
    expect(session.agents.has("agent")).toBe(false);
    expect(session.agentDetails.get("agent")?.archivedAt).toEqual(expect.any(Date));
  });

  it("does not let a late cache read replace newer live turn state", () => {
    const serverId = "agent-replica-late-cache";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null as unknown as DaemonClient);
    const replica = new AgentDirectoryReplica(serverId, () => undefined);
    replica.commitSnapshot([entry(payload("live"))], []);
    replica.applyTurnLiveness("agent", {
      type: "stream_open",
      turn: { turnId: "turn-live", startedAt: null },
    });

    replica.commitCached(new Map([["agent", normalizeAgentSnapshot(payload("cached"), serverId)]]));

    expect(selectAgentTurnPresentation(store.getSession(serverId), "agent").turnId).toBe(
      "turn-live",
    );
    store.clearSession(serverId);
  });

  it("accepts the requested agent from the authoritative timeline after a cache miss", () => {
    const serverId = "agent-replica-cache-miss";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null as unknown as DaemonClient);
    const replica = new AgentDirectoryReplica(serverId, () => undefined);

    expect(replica.submitTimelineAgent(replica.captureTimeline("agent"), payload("network"))).toBe(
      true,
    );
    expect(useSessionStore.getState().sessions[serverId]?.agents.get("agent")?.title).toBe(
      "network",
    );
    store.clearSession(serverId);
  });

  it("persists stream-only turn transitions through the agent owner", () => {
    const serverId = "agent-replica-stream-turn";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null as unknown as DaemonClient);
    const commits: DirectoryReplicaMutation[][] = [];
    const replica = new AgentDirectoryReplica(serverId, (mutations) =>
      commits.push([...mutations]),
    );
    replica.commitSnapshot([entry(payload("agent"))], []);
    commits.length = 0;

    replica.applyTurnLiveness("agent", {
      type: "stream_open",
      turn: { turnId: "turn-1", startedAt: new Date("2026-08-31T12:00:00.000Z") },
    });

    expect(commits).toEqual([
      [
        expect.objectContaining({
          kind: "agent",
          type: "upsert",
          id: "agent",
          value: expect.objectContaining({
            status: "idle",
            turn: {
              phase: "open",
              cancellationRequestId: null,
              turnId: "turn-1",
              startedAt: new Date("2026-08-31T12:00:00.000Z"),
            },
          }),
        }),
      ],
    ]);
    expect(selectAgentTurnPresentation(store.getSession(serverId), "agent").isActive).toBe(true);
    store.clearSession(serverId);
  });

  it("preserves cancellation state when the same active turn is snapshotted", () => {
    const serverId = "agent-replica-cancellation-snapshot";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null as unknown as DaemonClient);
    const replica = new AgentDirectoryReplica(serverId, () => undefined);
    replica.commitSnapshot(
      [
        entry({
          ...payload("running"),
          activeTurn: { turnId: "turn-1", startedAt: null },
        }),
      ],
      [],
    );
    replica.applyTurnLiveness("agent", { type: "cancellation_started", requestId: 7 });

    replica.applyDelta({
      kind: "upsert",
      agent: {
        ...payload("same running turn"),
        activeTurn: { turnId: "turn-1", startedAt: null },
      },
      project: entry(payload("project")).project,
    });

    expect(useSessionStore.getState().sessions[serverId]?.agents.get("agent")?.turn).toMatchObject({
      phase: "open",
      turnId: "turn-1",
      cancellationRequestId: 7,
    });

    replica.commitSnapshot(
      [
        entry({
          ...payload("same turn from refresh"),
          activeTurn: { turnId: "turn-1", startedAt: null },
        }),
      ],
      [],
    );
    expect(useSessionStore.getState().sessions[serverId]?.agents.get("agent")?.turn).toMatchObject({
      phase: "open",
      turnId: "turn-1",
      cancellationRequestId: 7,
    });
    store.clearSession(serverId);
  });

  it("follows turn liveness even when protocol status disagrees", () => {
    const serverId = "agent-replica-mismatched-status";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null as unknown as DaemonClient);
    const replica = new AgentDirectoryReplica(serverId, () => undefined);
    replica.commitSnapshot(
      [
        entry({
          ...payload("open despite idle"),
          activeTurn: { turnId: "turn-1", startedAt: null },
        }),
      ],
      [],
    );

    expect(useSessionStore.getState().sessions[serverId]?.agents.get("agent")).toMatchObject({
      status: "idle",
      turn: { phase: "open", turnId: "turn-1" },
    });

    replica.applyDelta({
      kind: "upsert",
      agent: { ...payload("idle turn despite running"), status: "running", activeTurn: null },
      project: entry(payload("project")).project,
    });
    replica.applyDelta({
      kind: "upsert",
      agent: { ...payload("status-only update"), status: "idle", activeTurn: null },
      project: entry(payload("project")).project,
    });

    expect(useSessionStore.getState().sessions[serverId]?.agents.get("agent")).toMatchObject({
      status: "idle",
      turn: { phase: "idle" },
    });
    store.clearSession(serverId);
  });

  it("ignores a lagging running snapshot for a turn already closed by stream_close", () => {
    const serverId = "agent-replica-stale-running-snapshot";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null as unknown as DaemonClient);
    const replica = new AgentDirectoryReplica(serverId, () => undefined);
    replica.commitSnapshot(
      [
        entry({
          ...payload("running"),
          status: "running",
          activeTurn: { turnId: "turn-1", startedAt: "2026-07-17T00:01:00.000Z" },
        }),
      ],
      [],
    );

    replica.applyTurnLiveness("agent", { type: "stream_close", turnId: "turn-1" });
    expect(selectAgentTurnPresentation(store.getSession(serverId), "agent").isActive).toBe(false);

    // An empty directory catch-up re-projects the unchanged idle agent as activeTurn: null;
    // it must preserve the closed turn marker so a lagging running delta still cannot re-open it.
    replica.commitChanges([], [], []);

    replica.applyDelta({
      kind: "upsert",
      agent: {
        ...payload("stale usage update"),
        status: "running",
        activeTurn: { turnId: "turn-1", startedAt: "2026-07-17T00:01:00.000Z" },
      },
      project: entry(payload("project")).project,
    });
    expect(selectAgentTurnPresentation(store.getSession(serverId), "agent").isActive).toBe(false);

    replica.applyDelta({
      kind: "upsert",
      agent: { ...payload("idle"), status: "idle", activeTurn: null },
      project: entry(payload("project")).project,
    });
    expect(selectAgentTurnPresentation(store.getSession(serverId), "agent").isActive).toBe(false);
    expect(store.getSession(serverId)?.agents.get("agent")?.turn).toMatchObject({
      phase: "idle",
      cancellationRequestId: null,
    });
    store.clearSession(serverId);
  });

  it("preserves an unchanged running agent's turn identity during catch-up", () => {
    const serverId = "agent-replica-catch-up";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null as unknown as DaemonClient);
    const replica = new AgentDirectoryReplica(serverId, () => undefined);
    replica.commitSnapshot(
      [
        entry({
          ...payload("running"),
          status: "running",
          activeTurn: { turnId: "turn-1", startedAt: "2026-07-17T00:01:00.000Z" },
        }),
      ],
      [],
    );

    replica.commitChanges([], [], []);

    expect(useSessionStore.getState().sessions[serverId]?.agents.get("agent")?.turn).toEqual({
      phase: "open",
      turnId: "turn-1",
      startedAt: new Date("2026-07-17T00:01:00.000Z"),
      cancellationRequestId: null,
    });
    store.clearSession(serverId);
  });

  it("keeps membership authoritative across remove, stale timeline, and re-add", () => {
    const serverId = "agent-replica";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null as unknown as DaemonClient);
    const replica = new AgentDirectoryReplica(serverId, () => undefined);
    replica.commitSnapshot([entry(payload("directory"))], []);
    const directoryPlacement = useSessionStore
      .getState()
      .sessions[serverId]?.agents.get("agent")?.projectPlacement;
    expect(directoryPlacement).toBeDefined();
    const staleToken = replica.captureTimeline("agent");

    replica.remove("agent");
    expect(replica.submitTimelineAgent(staleToken, payload("stale"))).toBe(false);
    expect(useSessionStore.getState().sessions[serverId]?.agents.has("agent")).toBe(false);

    replica.applyDelta({
      kind: "upsert",
      agent: payload("re-added"),
      project: entry(payload("x")).project,
    });
    expect(replica.submitTimelineAgent(staleToken, payload("still stale"))).toBe(false);
    const currentToken = replica.captureTimeline("agent");
    expect(replica.submitTimelineAgent(currentToken, payload("current"))).toBe(true);
    expect(useSessionStore.getState().sessions[serverId]?.agents.get("agent")?.title).toBe(
      "current",
    );
    expect(
      useSessionStore.getState().sessions[serverId]?.agents.get("agent")?.projectPlacement,
    ).toEqual(directoryPlacement);
    store.clearSession(serverId);
  });

  it("keeps a timeline-hydrated agent when a sequenced catch-up carries no entries", () => {
    const serverId = "agent-replica-timeline-membership";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null as unknown as DaemonClient);
    const replica = new AgentDirectoryReplica(serverId, () => undefined);

    // A conversation opened from history arrives over its timeline, without the
    // project placement the directory carries, and is a member from then on.
    replica.submitTimelineAgent(replica.captureTimeline("agent"), payload("timeline only"));
    expect(useSessionStore.getState().sessions[serverId]?.agents.has("agent")).toBe(true);

    replica.commitChanges([], [], []);

    expect(useSessionStore.getState().sessions[serverId]?.agents.has("agent")).toBe(true);
    store.clearSession(serverId);
  });
  it("changes pending permissions only when an update changes the agent's permissions", () => {
    const serverId = "agent-replica-pending-permissions";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null as unknown as DaemonClient);
    const replica = new AgentDirectoryReplica(serverId, () => undefined);
    const pendingPermissions = () =>
      useSessionStore.getState().sessions[serverId]?.pendingPermissions;
    const request = {
      id: "permission-1",
      provider: "codex" as const,
      name: "shell",
      kind: "tool" as const,
      input: { command: "ls" },
    };
    const project = entry(payload("agent")).project;
    replica.commitSnapshot([entry({ ...payload("agent"), pendingPermissions: [request] })], []);
    const before = pendingPermissions();

    replica.applyDelta({
      kind: "upsert",
      agent: {
        ...payload("agent"),
        pendingPermissions: [{ ...request, input: { command: "ls" } }],
        updatedAt: "2026-07-17T00:02:00.000Z",
        lastUsage: { inputTokens: 10, outputTokens: 20 },
      },
      project,
    });
    const afterUsage = pendingPermissions();
    replica.applyDelta({
      kind: "upsert",
      agent: { ...payload("agent"), updatedAt: "2026-07-17T00:03:00.000Z" },
      project,
    });
    const afterResolve = pendingPermissions();

    expect(afterUsage).toBe(before);
    expect([...(afterUsage?.values() ?? [])]).toEqual([
      { key: "agent:permission-1", agentId: "agent", request },
    ]);
    expect(afterResolve?.size).toBe(0);
    store.clearSession(serverId);
  });

  it("keeps unchanged agent fields when an update changes only the status", () => {
    const serverId = "agent-replica-unchanged-fields";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null as unknown as DaemonClient);
    const replica = new AgentDirectoryReplica(serverId, () => undefined);
    const agentInStore = () => useSessionStore.getState().sessions[serverId]?.agents.get("agent");
    replica.commitSnapshot([entry(payload("agent"))], []);
    const before = agentInStore();

    replica.applyDelta({
      kind: "upsert",
      agent: { ...payload("agent"), status: "running", updatedAt: "2026-07-17T00:02:00.000Z" },
      project: entry(payload("agent")).project,
    });
    const afterDelta = agentInStore();
    replica.commitSnapshot(
      [entry({ ...payload("agent"), status: "idle", updatedAt: "2026-07-17T00:03:00.000Z" })],
      [],
    );
    const afterSnapshot = agentInStore();

    expect(afterDelta?.status).toBe("running");
    expect(afterSnapshot?.status).toBe("idle");
    for (const agent of [afterDelta, afterSnapshot]) {
      expect(agent?.capabilities).toBe(before?.capabilities);
      expect(agent?.availableModes).toBe(before?.availableModes);
      expect(agent?.labels).toBe(before?.labels);
      expect(agent?.projectPlacement).toBe(before?.projectPlacement);
    }
    store.clearSession(serverId);
  });

  it("projects effective overlays over observed state without flashing Archived or persisting overlays", () => {
    const serverId = "agent-replica-observed-effective";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null as unknown as DaemonClient);
    const commits: DirectoryReplicaMutation[][] = [];
    const observedChanges: string[][] = [];
    const replica = new AgentDirectoryReplica(
      serverId,
      (mutations) => commits.push([...mutations]),
      (agentIds) => observedChanges.push([...agentIds]),
    );
    replica.commitSnapshot([entry(payload("agent"))], []);
    const activeSnapshot = replica.snapshot().get("agent")!;
    commits.length = 0;
    observedChanges.length = 0;

    // 1. Apply optimistic "archived" overlay: effective becomes archived, observed stays active, 0 persists.
    const optimisticDate = new Date("2026-10-01T00:00:00.000Z");
    replica.setArchiveOverlay("agent", {
      desired: "archived",
      archivedAt: optimisticDate,
      optimisticProjection: true,
    });
    expect(store.getSession(serverId)?.agents.get("agent")?.archivedAt).toEqual(optimisticDate);
    expect(replica.snapshot().get("agent")?.archivedAt).toBeNull();
    expect(commits).toEqual([]);

    // Stale live active upsert only updates observed; effective stays archived.
    replica.applyDelta({
      kind: "upsert",
      agent: { ...payload("stale active"), updatedAt: "2026-07-17T00:02:00.000Z" },
      project: entry(payload("agent")).project,
    });
    expect(store.getSession(serverId)?.agents.get("agent")?.archivedAt).toEqual(optimisticDate);
    expect(store.getSession(serverId)?.agents.get("agent")?.title).toBe("stale active");
    expect(replica.snapshot().get("agent")?.archivedAt).toBeNull();
    expect(observedChanges).toContainEqual(["agent"]);

    // 2. Toggle to optimistic "active" overlay (reopen) with fallbackAgent; stale remove or archived upsert cannot collapse/flash.
    replica.setArchiveOverlay("agent", {
      desired: "active",
      fallbackAgent: activeSnapshot,
      optimisticProjection: true,
    });
    expect(store.getSession(serverId)?.agents.get("agent")?.archivedAt).toBeNull();

    // Daemon emits archived upsert then remove while reopen is in flight.
    replica.applyDelta({
      kind: "upsert",
      agent: {
        ...payload("archived on daemon"),
        archivedAt: "2026-10-01T00:00:01.000Z",
        updatedAt: "2026-07-17T00:03:00.000Z",
      },
      project: entry(payload("agent")).project,
    });
    replica.applyDelta({ kind: "remove", agentId: "agent" });
    replica.commitSnapshot([], []);

    // Effective remains active in session.agents (zero Archived flash, zero tab collapse), while observed is absent.
    expect(store.getSession(serverId)?.agents.get("agent")?.archivedAt).toBeNull();
    expect(store.getSession(serverId)?.agentDetails.has("agent")).toBe(false);
    expect(replica.snapshot().has("agent")).toBe(false);
    expect(replica.getObservedArchiveState("agent")).toBe("archived");

    // Once confirmed active and overlay clears, observed and effective both hold the active agent.
    replica.commitObservedActive("agent", activeSnapshot);
    replica.setArchiveOverlay("agent", null);
    expect(replica.snapshot().get("agent")?.archivedAt).toBeNull();
    expect(store.getSession(serverId)?.agents.get("agent")?.archivedAt).toBeNull();
    store.clearSession(serverId);
  });

  it("commitChanges incrementally updates only touched agents and emits only changed ids", () => {
    const serverId = "agent-replica-incremental-changes";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null as unknown as DaemonClient);
    const commits: DirectoryReplicaMutation[][] = [];
    const observedChanges: string[][] = [];
    const replica = new AgentDirectoryReplica(
      serverId,
      (mutations) => commits.push([...mutations]),
      (agentIds) => observedChanges.push([...agentIds]),
    );

    const a1 = { ...payload("one"), id: "a1", updatedAt: "2026-07-17T00:01:00.000Z" };
    const a2 = { ...payload("two"), id: "a2", updatedAt: "2026-07-17T00:01:00.000Z" };
    const a3 = { ...payload("three"), id: "a3", updatedAt: "2026-07-17T00:01:00.000Z" };
    replica.commitSnapshot([entry(a1), entry(a2), entry(a3)], []);
    const initialStoreAgents = store.getSession(serverId)!.agents;
    const initialA1 = initialStoreAgents.get("a1");
    const initialA2 = initialStoreAgents.get("a2");
    commits.length = 0;
    observedChanges.length = 0;

    // 1. Empty batch: no observed notifications and same store Map reference.
    const afterEmpty = replica.commitChanges([], [], []);
    expect(afterEmpty).toBe(initialStoreAgents);
    expect(observedChanges).toEqual([]);
    expect(commits).toEqual([]);

    // 2. Single update + no-op update + removal + add:
    const a1Updated = { ...a1, title: "one-updated", updatedAt: "2026-07-17T00:02:00.000Z" };
    const a2Same = { ...a2 };
    const a4 = { ...payload("four"), id: "a4", updatedAt: "2026-07-17T00:02:00.000Z" };
    const effective = replica.commitChanges(
      [entry(a1Updated), entry(a2Same), entry(a4)],
      [{ id: "a3" }],
      [],
    );

    expect(effective.get("a1")?.title).toBe("one-updated");
    expect(effective.get("a2")).toBe(initialA2);
    expect(effective.get("a1")?.capabilities).toBe(initialA1?.capabilities);
    expect(effective.has("a3")).toBe(false);
    expect(effective.get("a4")?.title).toBe("four");
    expect(observedChanges).toEqual([["a1", "a4", "a3"]]);
    expect(commits).toHaveLength(1);
    expect(commits[0]?.map((m) => [m.type, m.id])).toEqual([
      ["upsert", "a1"],
      ["upsert", "a2"],
      ["upsert", "a4"],
      ["delete", "a3"],
    ]);

    // 3. Stale upsert delta and project:undefined delta preserve existing state & placement.
    observedChanges.length = 0;
    const staleA1 = { ...a1, title: "stale-one", updatedAt: "2026-07-17T00:00:30.000Z" };
    const projectlessA4 = { ...a4, title: "four-delta", updatedAt: "2026-07-17T00:03:00.000Z" };
    const afterDeltas = replica.commitChanges(
      [],
      [],
      [
        { kind: "upsert", agent: staleA1, project: null },
        { kind: "upsert", agent: projectlessA4, project: undefined },
      ],
    );
    expect(afterDeltas.get("a1")?.title).toBe("one-updated");
    expect(afterDeltas.get("a1")?.projectPlacement).toEqual(initialA1?.projectPlacement);
    expect(afterDeltas.get("a4")?.title).toBe("four-delta");
    expect(afterDeltas.get("a4")?.projectPlacement).toEqual(entry(a4).project);
    expect(observedChanges).toEqual([["a4"]]);

    // 4. Removing a nonexistent agent does not emit to onObservedChange, but still persists delete tombstone.
    observedChanges.length = 0;
    commits.length = 0;
    replica.commitChanges([], [{ id: "missing" }], []);
    expect(observedChanges).toEqual([]);
    expect(commits).toEqual([[{ kind: "agent", type: "delete", id: "missing" }]]);

    // 5. Removing an agent with an active archive overlay preserves its optimistic projection.
    const a2Snapshot = replica.snapshot().get("a2")!;
    replica.setArchiveOverlay("a2", {
      desired: "active",
      fallbackAgent: a2Snapshot,
      optimisticProjection: true,
    });
    const afterOverlayRemove = replica.commitChanges([], [{ id: "a2" }], []);
    expect(replica.snapshot().has("a2")).toBe(false);
    expect(afterOverlayRemove.get("a2")?.archivedAt).toBeNull();

    store.clearSession(serverId);
  });

  it("commitChanges keeps a timeline-hydrated agent in the store when committing changes", () => {
    const serverId = "agent-replica-incremental-readd";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null as unknown as DaemonClient);
    const observedChanges: string[][] = [];
    const replica = new AgentDirectoryReplica(
      serverId,
      () => undefined,
      (agentIds) => observedChanges.push([...agentIds]),
    );
    const a1 = { ...payload("one"), id: "a1", updatedAt: "2026-07-17T00:01:00.000Z" };
    replica.commitSnapshot([entry(a1)], []);
    observedChanges.length = 0;

    // Remove and re-add in the same commitChanges batch.
    const a1Readded = { ...a1, title: "one-readded", updatedAt: "2026-07-17T00:02:00.000Z" };
    const effective = replica.commitChanges(
      [],
      [{ id: "a1" }],
      [{ kind: "upsert", agent: a1Readded, project: entry(a1).project }],
    );
    expect(effective.get("a1")?.title).toBe("one-readded");
    expect(observedChanges).toEqual([["a1"]]);
    store.clearSession(serverId);
  });
});
