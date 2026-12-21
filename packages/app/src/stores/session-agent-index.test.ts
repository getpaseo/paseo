import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentAddress } from "@getpaseo/protocol/addresses";
import {
  PARENT_AGENT_ID_LABEL,
  PARENT_SERVER_ID_LABEL,
  getParentAddressFromLabels,
} from "@getpaseo/protocol/agent-labels";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { selectSubagentsForParent } from "@/subagents/select";
import {
  createWorkspaceAgentVisibilitySelector,
  deriveWorkspaceAgentVisibility,
} from "@/workspace-tabs/agent-visibility";
import {
  listChangedAgents,
  selectSubagentBucket,
  selectWorkspaceBucket,
} from "./session-agent-index";
import { IterationCountingMap } from "@/test/iteration-counting-map";

const HOST = "host-a";
const OTHER_HOST = "host-b";
const CREATED_AT = new Date("2026-03-08T10:00:00.000Z");

function makeAgent(input: Partial<Agent> & Pick<Agent, "id">, parent?: string): Agent {
  return {
    serverId: HOST,
    provider: "codex",
    status: "idle",
    turn: { phase: "idle", cancellationRequestId: null },
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    lastUserMessageAt: null,
    lastActivityAt: CREATED_AT,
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
    title: null,
    cwd: "/repo",
    workspaceId: "ws-1",
    model: null,
    parentAgentId: parent ?? null,
    labels: parent ? { [PARENT_AGENT_ID_LABEL]: parent } : {},
    requiresAttention: false,
    attentionReason: null,
    attentionTimestamp: null,
    archivedAt: null,
    ...input,
  };
}

function session(serverId = HOST) {
  const current = useSessionStore.getState().sessions[serverId];
  if (!current) throw new Error(`no session for ${serverId}`);
  return current;
}

function replaceAgents(agents: Agent[], serverId = HOST): void {
  useSessionStore.getState().setAgents(serverId, new Map(agents.map((agent) => [agent.id, agent])));
}

function upsert(agent: Agent): void {
  useSessionStore.getState().setAgents(HOST, (agents) => new Map(agents).set(agent.id, agent));
}

function remove(agentId: string): void {
  useSessionStore.getState().setAgents(HOST, (agents) => {
    const next = new Map(agents);
    next.delete(agentId);
    return next;
  });
}

/** Every parent address these tests give an agent, so former parents are checked too. */
const PARENT_ADDRESSES = [HOST, OTHER_HOST].flatMap((serverId) =>
  ["parent", "other", "child", "kept", "moved", "dropped", "new", "agent"].map((agentId) => ({
    serverId,
    agentId,
  })),
);

/** The index must say exactly what a scan of `agents` says, with no empty or stale buckets. */
function expectIndexMatchesAgents(serverId = HOST): void {
  const { agents, agentIndex } = session(serverId);
  const byWorkspace = new Map<string, Set<Agent>>();
  for (const agent of agents.values()) {
    const workspaceId = agent.workspaceId?.trim() ?? "";
    byWorkspace.set(workspaceId, (byWorkspace.get(workspaceId) ?? new Set()).add(agent));
  }
  const workspaces = [...agentIndex.byWorkspaceId].map(
    ([key, bucket]) => [key, new Set(bucket.values())] as const,
  );
  expect(new Map(workspaces)).toEqual(byWorkspace);
  for (const address of PARENT_ADDRESSES) {
    const bucket = selectSubagentBucket(agentIndex, address);
    const scanned = scanChildren(agents, serverId, address);
    expect(bucket && new Set(bucket.values())).toEqual(scanned.size > 0 ? scanned : undefined);
  }
}

function scanChildren(
  agents: ReadonlyMap<string, Agent>,
  serverId: string,
  parent: AgentAddress,
): Set<Agent> {
  const children = new Set<Agent>();
  for (const agent of agents.values()) {
    const address = getParentAddressFromLabels(agent.labels, serverId);
    if (address?.serverId === parent.serverId && address.agentId === parent.agentId) {
      children.add(agent);
    }
  }
  return children;
}

const workspaceAgentIds = (workspaceId: string) => [
  ...(selectWorkspaceBucket(session().agentIndex, workspaceId)?.keys() ?? []),
];
const subagentIds = (parentAgentId: string, parentServerId = HOST) => [
  ...(selectSubagentBucket(session().agentIndex, {
    serverId: parentServerId,
    agentId: parentAgentId,
  })?.keys() ?? []),
];

beforeEach(() => {
  useSessionStore.getState().initializeSession(HOST, null as unknown as DaemonClient);
});

afterEach(() => {
  useSessionStore.getState().clearSession(HOST);
  useSessionStore.getState().clearSession(OTHER_HOST);
});

describe("session agent index", () => {
  it("follows an agent through every way the store can change it", () => {
    replaceAgents([makeAgent({ id: "parent" }), makeAgent({ id: "other" })]);
    expectIndexMatchesAgents();

    upsert(makeAgent({ id: "child" }, "parent"));
    expect(workspaceAgentIds("ws-1")).toEqual(["parent", "other", "child"]);
    expect(subagentIds("parent")).toEqual(["child"]);
    expectIndexMatchesAgents();

    upsert(makeAgent({ id: "child", status: "running" }, "parent"));
    expect(selectWorkspaceBucket(session().agentIndex, "ws-1")?.get("child")?.status).toBe(
      "running",
    );
    expectIndexMatchesAgents();

    upsert(makeAgent({ id: "child", workspaceId: "ws-2" }, "parent"));
    expect(workspaceAgentIds("ws-1")).toEqual(["parent", "other"]);
    expect(workspaceAgentIds("ws-2")).toEqual(["child"]);
    expectIndexMatchesAgents();

    upsert(makeAgent({ id: "child", workspaceId: "ws-2" }, "other"));
    expect(subagentIds("parent")).toEqual([]);
    expect(subagentIds("other")).toEqual(["child"]);
    expectIndexMatchesAgents();

    upsert(
      makeAgent({
        id: "child",
        labels: { [PARENT_AGENT_ID_LABEL]: "other", [PARENT_SERVER_ID_LABEL]: OTHER_HOST },
      }),
    );
    expect(subagentIds("other")).toEqual([]);
    expect(subagentIds("other", OTHER_HOST)).toEqual(["child"]);
    expectIndexMatchesAgents();

    upsert(makeAgent({ id: "child" }));
    expect(subagentIds("other", OTHER_HOST)).toEqual([]);
    expectIndexMatchesAgents();

    remove("child");
    expect(workspaceAgentIds("ws-2")).toEqual([]);
    expectIndexMatchesAgents();
  });

  it("matches a snapshot replacement that adds, moves and drops agents at once", () => {
    replaceAgents([
      makeAgent({ id: "kept" }),
      makeAgent({ id: "moved" }, "kept"),
      makeAgent({ id: "dropped", workspaceId: "ws-2" }, "kept"),
    ]);

    replaceAgents([
      makeAgent({ id: "kept" }),
      makeAgent({ id: "moved", workspaceId: "ws-3" }),
      makeAgent({ id: "new", workspaceId: undefined }, "moved"),
    ]);
    expectIndexMatchesAgents();

    replaceAgents([]);
    expectIndexMatchesAgents();
  });

  it("keeps up with optimistic overlays on a listed agent", () => {
    replaceAgents([makeAgent({ id: "agent" })]);

    useSessionStore
      .getState()
      .setAgentOverlay(HOST, "agent", (agent) => ({ ...agent, title: "Renamed" }));
    expect(selectWorkspaceBucket(session().agentIndex, "ws-1")?.get("agent")?.title).toBe(
      "Renamed",
    );
    expectIndexMatchesAgents();

    useSessionStore.getState().setAgentOverlay(HOST, "agent", null);
    expectIndexMatchesAgents();
  });

  it("forgets a cleared host", () => {
    replaceAgents([makeAgent({ id: "child" }, "parent")]);

    useSessionStore.getState().clearSession(HOST);
    useSessionStore.getState().initializeSession(HOST, null as unknown as DaemonClient);

    expect(workspaceAgentIds("ws-1")).toEqual([]);
    expect(subagentIds("parent")).toEqual([]);
  });

  it("leaves the buckets of untouched workspaces and parents identical", () => {
    replaceAgents([
      makeAgent({ id: "parent" }),
      makeAgent({ id: "child" }, "parent"),
      makeAgent({ id: "elsewhere", workspaceId: "ws-2" }),
    ]);
    const before = session().agentIndex;

    upsert(makeAgent({ id: "elsewhere", workspaceId: "ws-2", status: "running" }));
    const after = session().agentIndex;

    expect(after.byWorkspaceId.get("ws-1")).toBe(before.byWorkspaceId.get("ws-1"));
    expect(after.subagentsByParent).toBe(before.subagentsByParent);
    expect(after.ownership).toBe(before.ownership);
  });
});

describe("indexed selectors on a large account", () => {
  const WORKSPACES = 60;
  const PER_WORKSPACE = 50;

  function largeAccount(serverId: string): Agent[] {
    const agents: Agent[] = [];
    for (let workspace = 0; workspace < WORKSPACES; workspace += 1) {
      for (let index = 0; index < PER_WORKSPACE; index += 1) {
        // Every fifth agent is a subagent of one shared agent on the first host.
        const parent = index % 5 === 4 ? "agent-0-0" : undefined;
        agents.push(
          makeAgent({
            id: `agent-${workspace}-${index}`,
            serverId,
            workspaceId: `ws-${workspace}`,
            createdAt: new Date(CREATED_AT.getTime() + workspace * PER_WORKSPACE + index),
            archivedAt: index % 7 === 6 ? CREATED_AT : null,
            background: index % 11 === 10,
            labels: parent
              ? { [PARENT_AGENT_ID_LABEL]: parent, [PARENT_SERVER_ID_LABEL]: HOST }
              : {},
            parentAgentId: parent && serverId === HOST ? parent : null,
          }),
        );
      }
    }
    return agents;
  }

  beforeEach(() => {
    useSessionStore.getState().initializeSession(OTHER_HOST, null as unknown as DaemonClient);
    replaceAgents(largeAccount(HOST));
    replaceAgents(largeAccount(OTHER_HOST), OTHER_HOST);
  });

  /** Counts the fields read from here on of the agents `skip` does not name. */
  function watchReads(skip: (agent: Agent) => boolean): () => number {
    let reads = 0;
    const agents = [...session().agents.values(), ...session(OTHER_HOST).agents.values()];
    for (const agent of agents.filter((candidate) => !skip(candidate))) {
      for (const [field, value] of Object.entries(agent)) {
        const get = () => {
          reads += 1;
          return value;
        };
        Object.defineProperty(agent, field, { get, enumerable: true });
      }
    }
    return () => reads;
  }

  const isSharedParent = (agent: Agent) => agent.serverId === HOST && agent.id === "agent-0-0";

  it("derives a workspace's visibility without reading other workspaces' agents", () => {
    // The shared parent decides whether a subagent counts as a root, so it is read.
    const reads = watchReads((agent) => agent.workspaceId === "ws-7" || isSharedParent(agent));

    deriveWorkspaceAgentVisibility({ session: session(), workspaceId: "ws-7" });

    expect(reads()).toBe(0);
  });

  it("selects a parent's subagents without reading unrelated agents", () => {
    const reads = watchReads(
      (agent) => agent.labels[PARENT_AGENT_ID_LABEL] !== undefined || isSharedParent(agent),
    );

    selectSubagentsForParent(
      useSessionStore.getState(),
      { serverId: HOST, parentAgentId: "agent-0-0" },
      new Set(),
    );

    expect(reads()).toBe(0);
  });

  it("lists what changed without walking the host's agents", () => {
    const changed = { ...makeAgent({ id: "agent-7-0", workspaceId: "ws-7" }), status: "running" };
    const agents = new IterationCountingMap(session().agents).set(changed.id, changed as Agent);
    const before = session();
    useSessionStore.getState().setAgents(HOST, agents);
    const iterationsOfTheWrite = agents.iterations;

    expect(listChangedAgents(session(), before).map((change) => change.agent)).toEqual([changed]);
    expect(agents.iterations).toBe(iterationsOfTheWrite);
  });

  it("selects the visibility a full scan would", () => {
    const visibility = deriveWorkspaceAgentVisibility({
      session: session(),
      workspaceId: "ws-7",
    });
    const all = [...session().agents.values()];
    const own = all.filter((agent) => agent.workspaceId === "ws-7" && !agent.archivedAt);

    expect(visibility.activeAgentIds).toEqual(new Set(own.map((agent) => agent.id)));
    expect([...visibility.autoOpenAgentIds]).toEqual(
      own
        // Its parent is in another workspace for every subagent here, so each counts as a root.
        .filter((agent) => !agent.background)
        .map((agent) => agent.id),
    );
    expect(all.filter((agent) => visibility.foreignAgentIds.has(agent.id))).toEqual(
      all.filter((agent) => agent.workspaceId !== "ws-7"),
    );
  });

  it("selects the subagents of one parent across hosts", () => {
    const rows = selectSubagentsForParent(
      useSessionStore.getState(),
      { serverId: HOST, parentAgentId: "agent-0-0" },
      new Set(),
    );
    const scanned = [HOST, OTHER_HOST].flatMap(scanForSubagentsOfFirstAgent);
    const selected = rows.map((row) => (row.kind === "paseo" ? row.address : null));
    expect(selected.map((address) => `${address?.serverId}:${address?.agentId}`).sort()).toEqual(
      scanned.sort(),
    );
  });

  function scanForSubagentsOfFirstAgent(serverId: string): string[] {
    const found: string[] = [];
    for (const agent of session(serverId).agents.values()) {
      const parent = getParentAddressFromLabels(agent.labels, serverId);
      if (parent?.agentId === "agent-0-0" && !agent.archivedAt && !agent.background) {
        found.push(`${serverId}:${agent.id}`);
      }
    }
    return found;
  }

  it("keeps a workspace's visibility until something it depends on changes", () => {
    const select = createWorkspaceAgentVisibilitySelector({
      serverId: HOST,
      workspaceId: "ws-7",
    });
    const before = select(useSessionStore.getState());
    const elsewhere = session().agents.get("agent-8-0");
    if (!elsewhere) throw new Error("missing fixture agent");

    upsert({ ...elsewhere, status: "running" });
    expect(select(useSessionStore.getState())).toBe(before);

    upsert({ ...elsewhere, workspaceId: "ws-7" });
    const after = select(useSessionStore.getState());
    expect(after.activeAgentIds.has("agent-8-0")).toBe(true);
    expect(after.foreignAgentIds.has("agent-8-0")).toBe(false);
  });
});
