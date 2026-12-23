import { describe, expect, it } from "vitest";
import type { Agent } from "@/contexts/session-context";
import {
  deriveAgentScreenViewState,
  type AgentScreenMachineInput,
  type AgentScreenMachineMemory,
  type AgentScreenViewState,
} from "./use-agent-screen-state-machine";

type ReadyState = Extract<AgentScreenViewState, { tag: "ready" }>;
type CatchingUpSyncState = Extract<ReadyState["sync"], { status: "catching_up" }>;

function createAgent(id: string): Agent {
  const now = new Date("2026-02-19T00:00:00.000Z");
  return {
    serverId: "server-1",
    id,
    provider: "claude",
    status: "running",
    turn: { phase: "open", turnId: "turn-1", startedAt: now, cancellationRequestId: null },
    createdAt: now,
    updatedAt: now,
    lastUserMessageAt: now,
    lastActivityAt: now,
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
    runtimeInfo: {
      provider: "claude",
      sessionId: "session-1",
      model: null,
      modeId: null,
    },
    title: "Agent",
    cwd: "/repo",
    model: null,
    parentAgentId: null,
    labels: {},
  };
}

function createAgentWithStatus({ id, status }: { id: string; status: Agent["status"] }): Agent {
  return {
    ...createAgent(id),
    status,
  };
}

function createBaseInput(): AgentScreenMachineInput {
  return {
    agent: null,
    isArchived: false,
    continuity: { kind: "none" },
    missingAgentState: { kind: "idle" },
    isConnected: true,
    isArchivingCurrentAgent: false,
    isHistorySyncing: false,
    needsAuthoritativeSync: false,
    visibilityCatchUpStatus: "ready",
    visibilityCatchUpError: null,
    hasHydratedHistoryBefore: false,
  };
}

function createBaseMemory(
  overrides: Partial<AgentScreenMachineMemory> = {},
): AgentScreenMachineMemory {
  return {
    hasRenderedReady: false,
    lastReadyAgent: null,
    hadInitialSyncFailure: false,
    hasHistory: false,
    ...overrides,
  };
}

function expectReadyState(state: AgentScreenViewState): ReadyState {
  expect(state.tag).toBe("ready");
  if (state.tag !== "ready") {
    throw new Error("expected ready state");
  }
  return state;
}

function expectCatchingUpSync(state: ReadyState): CatchingUpSyncState {
  expect(state.sync.status).toBe("catching_up");
  if (state.sync.status !== "catching_up") {
    throw new Error("expected catching_up sync state");
  }
  return state.sync;
}

function expectSyncErrorSync(state: ReadyState): void {
  expect(state.sync.status).toBe("sync_error");
}

function stateMachineLabel(state: AgentScreenViewState): "loading" | "resolving" | Agent["status"] {
  if (state.tag === "boot") {
    return state.reason;
  }
  if (state.tag === "ready") {
    return state.agent.status;
  }
  return "error";
}

describe("deriveAgentScreenViewState", () => {
  it("returns boot loading before first interactive paint", () => {
    const memory = createBaseMemory();
    const input = createBaseInput();

    const result = deriveAgentScreenViewState({ input, memory });

    expect(result.state.tag).toBe("boot");
    if (result.state.tag !== "boot") {
      throw new Error("expected boot state");
    }
    expect(result.state.reason).toBe("loading");
    expect(result.state.source).toBe("none");
  });

  it("stays ready after first paint even if agent is temporarily missing", () => {
    const memory = createBaseMemory({
      hasRenderedReady: true,
      lastReadyAgent: createAgent("agent-1"),
    });
    const input = createBaseInput();

    const result = deriveAgentScreenViewState({ input, memory });
    const ready = expectReadyState(result.state);

    expect(ready.source).toBe("stale");
    expect(ready.sync.status).toBe("idle");
    expect(ready.agent.id).toBe("agent-1");
  });

  it("shows reconnecting sync status without blocking after first paint", () => {
    const memory = createBaseMemory({
      hasRenderedReady: true,
      lastReadyAgent: createAgent("agent-1"),
    });
    const input: AgentScreenMachineInput = {
      ...createBaseInput(),
      isConnected: false,
    };

    const result = deriveAgentScreenViewState({ input, memory });
    const ready = expectReadyState(result.state);

    expect(ready.sync.status).toBe("reconnecting");
  });

  it("shows overlay catching-up state for first open while loading history", () => {
    const memory = createBaseMemory({
      hasRenderedReady: true,
      lastReadyAgent: createAgent("agent-1"),
    });
    const input: AgentScreenMachineInput = {
      ...createBaseInput(),
      needsAuthoritativeSync: true,
    };

    const result = deriveAgentScreenViewState({ input, memory });
    const ready = expectReadyState(result.state);
    const sync = expectCatchingUpSync(ready);

    expect(sync.ui).toBe("overlay");
  });

  it("shows updating status for already-hydrated agents", () => {
    const memory = createBaseMemory({
      hasRenderedReady: true,
      lastReadyAgent: createAgent("agent-1"),
    });
    const input: AgentScreenMachineInput = {
      ...createBaseInput(),
      needsAuthoritativeSync: true,
      hasHydratedHistoryBefore: true,
    };

    const result = deriveAgentScreenViewState({ input, memory });
    const ready = expectReadyState(result.state);
    const sync = expectCatchingUpSync(ready);

    expect(sync.ui).toBe("status");
  });

  it("keeps hydrated history visible while reconnect revalidation and visibility catch-up overlap", () => {
    const memory = createBaseMemory({
      hasRenderedReady: true,
      lastReadyAgent: createAgent("agent-1"),
    });
    const input: AgentScreenMachineInput = {
      ...createBaseInput(),
      hasHydratedHistoryBefore: true,
      needsAuthoritativeSync: true,
      visibilityCatchUpStatus: "pending",
    };

    const result = deriveAgentScreenViewState({ input, memory });
    const ready = expectReadyState(result.state);
    const sync = expectCatchingUpSync(ready);

    expect(sync.ui).toBe("status");
  });

  it("keeps already-hydrated history visible while a newly visible agent catches up", () => {
    const memory = createBaseMemory({
      hasRenderedReady: true,
      lastReadyAgent: createAgent("agent-1"),
    });
    const input: AgentScreenMachineInput = {
      ...createBaseInput(),
      agent: createAgent("agent-1"),
      hasHydratedHistoryBefore: true,
      visibilityCatchUpStatus: "pending",
    };

    const result = deriveAgentScreenViewState({ input, memory });
    const ready = expectReadyState(result.state);
    const sync = expectCatchingUpSync(ready);

    expect(sync.ui).toBe("status");
  });

  it("keeps hydrated history readable after a visibility catch-up error", () => {
    const memory = createBaseMemory({
      hasRenderedReady: true,
      lastReadyAgent: createAgent("agent-1"),
    });
    const input: AgentScreenMachineInput = {
      ...createBaseInput(),
      agent: createAgent("agent-1"),
      hasHydratedHistoryBefore: true,
      visibilityCatchUpStatus: "error",
    };

    const result = deriveAgentScreenViewState({ input, memory });
    const ready = expectReadyState(result.state);

    expectSyncErrorSync(ready);
  });

  it("keeps the chat up with the owner error when the first timeline load fails", () => {
    const result = deriveAgentScreenViewState({
      input: {
        ...createBaseInput(),
        agent: createAgent("agent-1"),
        visibilityCatchUpStatus: "error",
        visibilityCatchUpError: "already has an active writer",
      },
      memory: createBaseMemory(),
    });

    const ready = expectReadyState(result.state);
    expect(ready.sync).toEqual({
      status: "sync_error",
      isRetrying: false,
      message: "already has an active writer",
    });
    expect(ready.hasHistory).toBe(false);
    expect(result.memory.hadInitialSyncFailure).toBe(true);
  });

  it("shows the owner error full screen when the failed chat has no known agent", () => {
    const result = deriveAgentScreenViewState({
      input: {
        ...createBaseInput(),
        visibilityCatchUpStatus: "error",
        visibilityCatchUpError: "already has an active writer",
      },
      memory: createBaseMemory(),
    });

    expect(result.state).toEqual({ tag: "error", message: "already has an active writer" });
  });

  it("reports a first visit with no connection as history it is still reconnecting for", () => {
    const result = deriveAgentScreenViewState({
      input: {
        ...createBaseInput(),
        agent: createAgent("agent-1"),
        isConnected: false,
        needsAuthoritativeSync: true,
      },
      memory: createBaseMemory(),
    });

    const ready = expectReadyState(result.state);
    expect(ready.sync).toEqual({ status: "reconnecting" });
    expect(ready.hasHistory).toBe(false);
  });

  it.each([
    { name: "history is already on this device", input: { hasHydratedHistoryBefore: true } },
    {
      name: "the chat is being created",
      input: { continuity: { kind: "optimistic-create" as const, agent: createAgent("agent-1") } },
    },
  ])("keeps the chat readable offline when $name", ({ input }) => {
    const result = deriveAgentScreenViewState({
      input: {
        ...createBaseInput(),
        agent: createAgent("agent-1"),
        isConnected: false,
        ...input,
      },
      memory: createBaseMemory(),
    });

    const ready = expectReadyState(result.state);
    expect(ready.sync).toEqual({ status: "reconnecting" });
    expect(ready.hasHistory).toBe(true);
  });

  it("keeps sync errors non-blocking once the screen was ready", () => {
    const memory = createBaseMemory({
      hasRenderedReady: true,
      lastReadyAgent: createAgent("agent-1"),
    });
    const input: AgentScreenMachineInput = {
      ...createBaseInput(),
      needsAuthoritativeSync: true,
      missingAgentState: { kind: "error", message: "network timeout" },
    };

    const result = deriveAgentScreenViewState({ input, memory });
    const ready = expectReadyState(result.state);
    expectSyncErrorSync(ready);
  });

  it("remembers first-load sync failure and keeps catch-up overlay off after error clears", () => {
    const initialMemory = createBaseMemory({
      hasRenderedReady: true,
      lastReadyAgent: createAgent("agent-1"),
    });
    const errorInput: AgentScreenMachineInput = {
      ...createBaseInput(),
      needsAuthoritativeSync: true,
      missingAgentState: { kind: "error", message: "network timeout" },
    };

    const errorResult = deriveAgentScreenViewState({
      input: errorInput,
      memory: initialMemory,
    });
    const errorReady = expectReadyState(errorResult.state);
    expectSyncErrorSync(errorReady);
    expect(errorResult.memory.hadInitialSyncFailure).toBe(true);

    const retryInput: AgentScreenMachineInput = {
      ...createBaseInput(),
      needsAuthoritativeSync: true,
      missingAgentState: { kind: "idle" },
    };
    const retryResult = deriveAgentScreenViewState({
      input: retryInput,
      memory: errorResult.memory,
    });
    const retryReady = expectReadyState(retryResult.state);
    const retrySync = expectCatchingUpSync(retryReady);

    expect(retrySync.ui).toBe("silent");
    expect(retryResult.memory.hadInitialSyncFailure).toBe(true);
  });

  it("keeps ready with sync_error when refresh fails after first paint", () => {
    const memory = createBaseMemory({
      hasRenderedReady: true,
      lastReadyAgent: createAgent("agent-1"),
    });
    const input: AgentScreenMachineInput = {
      ...createBaseInput(),
      missingAgentState: { kind: "error", message: "network timeout" },
    };

    const result = deriveAgentScreenViewState({ input, memory });
    const ready = expectReadyState(result.state);
    expectSyncErrorSync(ready);

    expect(ready.source).toBe("stale");
    expect(ready.agent.id).toBe("agent-1");
  });

  it("marks the sync error as retrying while a user-requested retry is in flight", () => {
    const memory = createBaseMemory({
      hasRenderedReady: true,
      lastReadyAgent: createAgent("agent-1"),
    });
    const input: AgentScreenMachineInput = {
      ...createBaseInput(),
      visibilityCatchUpStatus: "retrying",
    };

    const result = deriveAgentScreenViewState({ input, memory });
    const ready = expectReadyState(result.state);

    expect(ready.sync).toMatchObject({ status: "sync_error", isRetrying: true });
  });

  it("returns blocking error before first paint when refresh fails", () => {
    const memory = createBaseMemory();
    const input: AgentScreenMachineInput = {
      ...createBaseInput(),
      missingAgentState: { kind: "error", message: "network timeout" },
    };

    const result = deriveAgentScreenViewState({ input, memory });

    expect(result.state.tag).toBe("error");
    if (result.state.tag !== "error") {
      throw new Error("expected error state");
    }
    expect(result.state.message).toContain("network timeout");
  });

  it("returns not_found when resolver confirms missing agent", () => {
    const memory = createBaseMemory({
      hasRenderedReady: true,
      lastReadyAgent: createAgent("agent-1"),
    });
    const input: AgentScreenMachineInput = {
      ...createBaseInput(),
      missingAgentState: { kind: "not_found", message: "agent missing" },
    };

    const result = deriveAgentScreenViewState({ input, memory });

    expect(result.state.tag).toBe("not_found");
    if (result.state.tag !== "not_found") {
      throw new Error("expected not_found state");
    }
    expect(result.state.message).toContain("missing");
  });

  it("promotes optimistic source while placeholder is used", () => {
    const memory = createBaseMemory();
    const input: AgentScreenMachineInput = {
      ...createBaseInput(),
      continuity: { kind: "optimistic-create", agent: createAgent("draft-agent") },
    };

    const result = deriveAgentScreenViewState({ input, memory });
    const ready = expectReadyState(result.state);

    expect(ready.source).toBe("optimistic");
    expect(ready.sync.status).toBe("idle");
  });

  it("keeps a chat's history up when the creation that seeded it ends first", () => {
    const agent = createAgent("agent-1");
    const creating = deriveAgentScreenViewState({
      input: { ...createBaseInput(), agent, continuity: { kind: "optimistic-create", agent } },
      memory: createBaseMemory(),
    });
    const created = deriveAgentScreenViewState({
      input: { ...createBaseInput(), agent, needsAuthoritativeSync: true },
      memory: creating.memory,
    });

    expect(expectReadyState(creating.state).hasHistory).toBe(true);
    expect(expectReadyState(created.state).hasHistory).toBe(true);
  });

  it("renders a known agent on first entry while its history loads", () => {
    const memory = createBaseMemory();
    const input: AgentScreenMachineInput = {
      ...createBaseInput(),
      agent: createAgent("agent-1"),
      needsAuthoritativeSync: true,
      isHistorySyncing: true,
      hasHydratedHistoryBefore: false,
    };

    const result = deriveAgentScreenViewState({ input, memory });
    const ready = expectReadyState(result.state);

    expect(ready.source).toBe("authoritative");
    expect(ready.sync).toEqual({ status: "catching_up", ui: "overlay" });
    expect(ready.hasHistory).toBe(false);
  });

  it.each(["error", "retrying"] as const)("shows archived history sync %s", (status) => {
    const result = deriveAgentScreenViewState({
      input: {
        ...createBaseInput(),
        agent: createAgent("agent-1"),
        isArchived: true,
        hasHydratedHistoryBefore: true,
        visibilityCatchUpStatus: status,
      },
      memory: createBaseMemory(),
    });
    expect(expectReadyState(result.state).sync).toEqual({
      status: "sync_error",
      isRetrying: status === "retrying",
      message: null,
    });
  });

  it("renders an archived agent before provider history is initialized", () => {
    const result = deriveAgentScreenViewState({
      input: {
        ...createBaseInput(),
        agent: createAgent("agent-1"),
        isArchived: true,
        needsAuthoritativeSync: true,
      },
      memory: createBaseMemory(),
    });

    const ready = expectReadyState(result.state);
    expect(ready.agent.id).toBe("agent-1");
    expect(ready.sync).toEqual({ status: "idle" });
  });

  it("stays silent over cached content while the freshness check is unanswered", () => {
    const input: AgentScreenMachineInput = {
      ...createBaseInput(),
      agent: createAgentWithStatus({ id: "agent-1", status: "idle" }),
      visibilityCatchUpStatus: "checking",
      hasHydratedHistoryBefore: true,
    };

    const checking = expectReadyState(
      deriveAgentScreenViewState({ input, memory: createBaseMemory() }).state,
    );
    const behind = expectReadyState(
      deriveAgentScreenViewState({
        input: { ...input, visibilityCatchUpStatus: "pending" },
        memory: createBaseMemory(),
      }).state,
    );

    expect(checking.sync).toEqual({ status: "catching_up", ui: "silent" });
    expect(behind.sync).toEqual({ status: "catching_up", ui: "status" });
  });

  it("keeps reconnecting until the daemon answers the check made after a reconnect", () => {
    const ready = expectReadyState(
      deriveAgentScreenViewState({
        input: {
          ...createBaseInput(),
          agent: createAgentWithStatus({ id: "agent-1", status: "idle" }),
          isConnected: true,
          visibilityCatchUpStatus: "reattaching",
          hasHydratedHistoryBefore: true,
        },
        memory: createBaseMemory(),
      }).state,
    );

    expect(ready.sync).toEqual({ status: "reconnecting" });
  });

  it("keeps the blocking overlay while a chat with nothing cached is checked", () => {
    const input: AgentScreenMachineInput = {
      ...createBaseInput(),
      agent: createAgentWithStatus({ id: "agent-1", status: "idle" }),
      visibilityCatchUpStatus: "checking",
      hasHydratedHistoryBefore: false,
    };

    const ready = expectReadyState(
      deriveAgentScreenViewState({ input, memory: createBaseMemory() }).state,
    );

    expect(ready.sync).toEqual({ status: "catching_up", ui: "overlay" });
  });

  it("keeps optimistic create non-blocking while timeline and authoritative history catch up", () => {
    const memory = createBaseMemory();
    const input: AgentScreenMachineInput = {
      ...createBaseInput(),
      agent: createAgentWithStatus({ id: "agent-1", status: "idle" }),
      continuity: { kind: "optimistic-create", agent: createAgent("agent-1") },
      needsAuthoritativeSync: true,
      isHistorySyncing: true,
      visibilityCatchUpStatus: "pending",
      hasHydratedHistoryBefore: false,
    };

    const result = deriveAgentScreenViewState({ input, memory });
    const ready = expectReadyState(result.state);

    expect(ready.source).toBe("optimistic");
    expect(ready.agent.status).toBe("running");
    expect(ready.sync).toEqual({ status: "catching_up", ui: "silent" });
  });

  it("keeps optimistic flow non-blocking while transitioning to authoritative stream", () => {
    const initialMemory = createBaseMemory();
    const optimisticInput: AgentScreenMachineInput = {
      ...createBaseInput(),
      continuity: { kind: "optimistic-create", agent: createAgent("draft-agent") },
    };

    const optimistic = deriveAgentScreenViewState({
      input: optimisticInput,
      memory: initialMemory,
    });
    const optimisticReady = expectReadyState(optimistic.state);
    expect(optimisticReady.source).toBe("optimistic");

    const handoffInput: AgentScreenMachineInput = {
      ...createBaseInput(),
    };
    const handoff = deriveAgentScreenViewState({
      input: handoffInput,
      memory: optimistic.memory,
    });
    const handoffReady = expectReadyState(handoff.state);

    expect(handoffReady.source).toBe("stale");
    expect(handoffReady.agent.id).toBe("draft-agent");
  });

  it("keeps optimistic running status while authoritative agent is still bootstrapping", () => {
    const memory = createBaseMemory();
    const input: AgentScreenMachineInput = {
      ...createBaseInput(),
      agent: createAgentWithStatus({ id: "agent-1", status: "idle" }),
      continuity: { kind: "optimistic-create", agent: createAgent("agent-1") },
    };

    const result = deriveAgentScreenViewState({ input, memory });
    const ready = expectReadyState(result.state);

    expect(ready.source).toBe("optimistic");
    expect(ready.agent.status).toBe("running");
  });

  it("keeps send lifecycle transitions forward-only across optimistic and authoritative handoff", () => {
    let memory = createBaseMemory();
    const transitions: Array<"loading" | "resolving" | Agent["status"]> = [];

    for (const input of [
      createBaseInput(),
      {
        ...createBaseInput(),
        agent: createAgentWithStatus({ id: "agent-1", status: "idle" }),
        continuity: { kind: "optimistic-create", agent: createAgent("agent-1") },
      },
      {
        ...createBaseInput(),
        agent: createAgentWithStatus({ id: "agent-1", status: "running" }),
        continuity: { kind: "optimistic-create", agent: createAgent("agent-1") },
      },
      {
        ...createBaseInput(),
        agent: createAgentWithStatus({ id: "agent-1", status: "idle" }),
      },
    ] satisfies AgentScreenMachineInput[]) {
      const result = deriveAgentScreenViewState({ input, memory });
      memory = result.memory;
      transitions.push(stateMachineLabel(result.state));
    }

    expect(transitions).toEqual(["loading", "running", "running", "idle"]);
    expect(transitions.join(" -> ")).not.toContain("running -> loading");
    expect(transitions.join(" -> ")).not.toContain("loading -> idle");
  });

  it("uses authoritative initializing status instead of optimistic running status", () => {
    const memory = createBaseMemory();
    const input: AgentScreenMachineInput = {
      ...createBaseInput(),
      agent: createAgentWithStatus({ id: "agent-1", status: "initializing" }),
      continuity: { kind: "optimistic-create", agent: createAgent("agent-1") },
    };

    const result = deriveAgentScreenViewState({ input, memory });
    const ready = expectReadyState(result.state);

    expect(ready.source).toBe("authoritative");
    expect(ready.agent.status).toBe("initializing");
  });

  it("hands off to authoritative once agent reaches running", () => {
    const memory = createBaseMemory();
    const input: AgentScreenMachineInput = {
      ...createBaseInput(),
      agent: createAgentWithStatus({ id: "agent-1", status: "running" }),
      continuity: { kind: "optimistic-create", agent: createAgent("agent-1") },
    };

    const result = deriveAgentScreenViewState({ input, memory });
    const ready = expectReadyState(result.state);

    expect(ready.source).toBe("authoritative");
    expect(ready.agent.status).toBe("running");
  });

  it("hands off to authoritative for terminal error states", () => {
    const memory = createBaseMemory();
    const input: AgentScreenMachineInput = {
      ...createBaseInput(),
      agent: createAgentWithStatus({ id: "agent-1", status: "error" }),
      continuity: { kind: "optimistic-create", agent: createAgent("agent-1") },
    };

    const result = deriveAgentScreenViewState({ input, memory });
    const ready = expectReadyState(result.state);

    expect(ready.source).toBe("authoritative");
    expect(ready.agent.status).toBe("error");
  });

  it("hands off to authoritative for terminal closed states", () => {
    const memory = createBaseMemory();
    const input: AgentScreenMachineInput = {
      ...createBaseInput(),
      agent: createAgentWithStatus({ id: "agent-1", status: "closed" }),
      continuity: { kind: "optimistic-create", agent: createAgent("agent-1") },
    };

    const result = deriveAgentScreenViewState({ input, memory });
    const ready = expectReadyState(result.state);

    expect(ready.source).toBe("authoritative");
    expect(ready.agent.status).toBe("closed");
  });

  it("clears initial sync failure memory after history is hydrated", () => {
    const memory = createBaseMemory({
      hasRenderedReady: true,
      lastReadyAgent: createAgent("agent-1"),
      hadInitialSyncFailure: true,
    });
    const input: AgentScreenMachineInput = {
      ...createBaseInput(),
      hasHydratedHistoryBefore: true,
      needsAuthoritativeSync: true,
    };

    const result = deriveAgentScreenViewState({ input, memory });
    const ready = expectReadyState(result.state);
    const sync = expectCatchingUpSync(ready);

    expect(sync.ui).toBe("status");
    expect(result.memory.hadInitialSyncFailure).toBe(false);
  });

  it("stays ready without reverting to boot when an archived agent unarchives", () => {
    const archivedAgent = {
      ...createAgent("agent-1"),
      archivedAt: new Date("2026-02-19T00:01:00.000Z"),
    };
    const archivedResult = deriveAgentScreenViewState({
      input: {
        ...createBaseInput(),
        agent: archivedAgent,
        isArchived: true,
        hasHydratedHistoryBefore: false,
        needsAuthoritativeSync: true,
        isHistorySyncing: true,
        visibilityCatchUpStatus: "pending",
      },
      memory: createBaseMemory(),
    });
    expectReadyState(archivedResult.state);
    expect(archivedResult.memory.hasRenderedReady).toBe(true);

    const unarchivedAgent = {
      ...createAgent("agent-1"),
      archivedAt: null,
    };
    const unarchivedInput = {
      ...createBaseInput(),
      agent: unarchivedAgent,
      isArchived: false,
      hasHydratedHistoryBefore: false,
      needsAuthoritativeSync: true,
      isHistorySyncing: true,
      visibilityCatchUpStatus: "pending" as const,
    };

    // Because this screen already rendered ready while archived, unarchiving stays ready.
    const unarchivedResult = deriveAgentScreenViewState({
      input: unarchivedInput,
      memory: archivedResult.memory,
    });
    const ready = expectReadyState(unarchivedResult.state);
    expect(ready.agent.id).toBe("agent-1");
    expect(ready.source).toBe("authoritative");
    expect(ready.sync).toEqual({ status: "catching_up", ui: "overlay" });
  });

  it("stays idle instead of reconnecting when the host connection was refused", () => {
    const result = deriveAgentScreenViewState({
      input: {
        ...createBaseInput(),
        agent: createAgent("agent-1"),
        isConnected: false,
        isConnectionRefused: true,
        hasHydratedHistoryBefore: true,
      },
      memory: createBaseMemory({
        hasRenderedReady: true,
        lastReadyAgent: createAgent("agent-1"),
      }),
    });

    const ready = expectReadyState(result.state);
    expect(ready.sync).toEqual({ status: "idle" });
  });
});
