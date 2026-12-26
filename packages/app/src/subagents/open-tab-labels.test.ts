import { PARENT_AGENT_ID_LABEL, PARENT_SERVER_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { describe, expect, it } from "vitest";
import type { Agent } from "@/stores/session-store";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import { shallow } from "zustand/shallow";
import { getAgentTabsNeedingOpenLabel, selectOpenTabAgents } from "./open-tab-labels";
import { createOpenAgentTabLabelReconciler } from "./use-open-agent-tab-labels";

const label = "paseo.open-agent-tab.client-1";

function tab(agentId: string, createdAt: number): WorkspaceTab {
  return { tabId: `agent_${agentId}`, target: { kind: "agent", agentId }, createdAt };
}

function agent(input: {
  id: string;
  serverId?: string;
  workspaceId?: string | null;
  parentAgentId?: string | null;
  open?: boolean;
  archived?: boolean;
  labels?: Record<string, string>;
}): Agent {
  return {
    id: input.id,
    serverId: input.serverId ?? "srv",
    workspaceId: input.workspaceId === undefined ? "ws-1" : input.workspaceId,
    parentAgentId: input.parentAgentId ?? null,
    archivedAt: input.archived ? new Date("2026-10-01T00:00:00.000Z") : null,
    labels: {
      ...(input.parentAgentId ? { [PARENT_AGENT_ID_LABEL]: input.parentAgentId } : {}),
      ...(input.open ? { [label]: "true" } : {}),
      ...input.labels,
    },
  } as Agent;
}

describe("getAgentTabsNeedingOpenLabel", () => {
  it("marks only active same-workspace subagent tabs, ignoring cross-workspace, cross-host, archived, and root tabs", () => {
    const agents = new Map([
      ["parent", agent({ id: "parent", workspaceId: "ws-1" })],
      [
        "background-child",
        agent({ id: "background-child", parentAgentId: "parent", workspaceId: "ws-1" }),
      ],
      [
        "focused-child",
        agent({ id: "focused-child", parentAgentId: "parent", workspaceId: "ws-1" }),
      ],
      [
        "cross-ws-child",
        agent({ id: "cross-ws-child", parentAgentId: "parent", workspaceId: "ws-2" }),
      ],
      [
        "cross-host-child",
        agent({
          id: "cross-host-child",
          serverId: "srv",
          parentAgentId: "parent",
          workspaceId: "ws-1",
          labels: { [PARENT_SERVER_ID_LABEL]: "srv-other" },
        }),
      ],
      [
        "archived-child",
        agent({
          id: "archived-child",
          parentAgentId: "parent",
          workspaceId: "ws-1",
          archived: true,
        }),
      ],
      ["root", agent({ id: "root", workspaceId: "ws-1" })],
    ]);

    expect(
      getAgentTabsNeedingOpenLabel({
        tabs: [
          tab("background-child", 1),
          tab("root", 2),
          tab("cross-ws-child", 3),
          tab("cross-host-child", 4),
          tab("archived-child", 5),
          tab("focused-child", 6),
        ],
        getAgent: (agentId) => agents.get(agentId),
        label,
        pendingAgentIds: new Set(),
      }),
    ).toEqual(["background-child", "focused-child"]);
  });

  it("skips tabs already marked or currently being marked", () => {
    const agents = new Map([
      ["parent", agent({ id: "parent", workspaceId: "ws-1" })],
      ["marked", agent({ id: "marked", parentAgentId: "parent", workspaceId: "ws-1", open: true })],
      ["pending", agent({ id: "pending", parentAgentId: "parent", workspaceId: "ws-1" })],
    ]);

    expect(
      getAgentTabsNeedingOpenLabel({
        tabs: [tab("marked", 1), tab("pending", 2)],
        getAgent: (agentId) => agents.get(agentId),
        label,
        pendingAgentIds: new Set(["pending"]),
      }),
    ).toEqual([]);
  });

  it("ignores children whose parent is missing/unloaded or already archived (matches archive-on-close)", () => {
    const agents = new Map([
      ["archived-parent", agent({ id: "archived-parent", workspaceId: "ws-1", archived: true })],
      [
        "child-of-archived",
        agent({ id: "child-of-archived", parentAgentId: "archived-parent", workspaceId: "ws-1" }),
      ],
      [
        "child-of-unloaded",
        agent({ id: "child-of-unloaded", parentAgentId: "missing-parent", workspaceId: "ws-1" }),
      ],
    ]);

    expect(
      getAgentTabsNeedingOpenLabel({
        tabs: [tab("child-of-archived", 1), tab("child-of-unloaded", 2)],
        getAgent: (agentId) => agents.get(agentId),
        label,
        pendingAgentIds: new Set(),
      }),
    ).toEqual([]);
  });
});

describe("createOpenAgentTabLabelReconciler", () => {
  it("holds open/closed label updates while offline and flushes them on reconnect", async () => {
    let connected = false;
    const updates: Array<{ agentId: string; labels: Record<string, string> }> = [];
    const agents = new Map([
      ["parent", agent({ id: "parent", workspaceId: "ws-1" })],
      ["child", agent({ id: "child", parentAgentId: "parent", workspaceId: "ws-1", open: true })],
    ]);

    const reconciler = createOpenAgentTabLabelReconciler({
      label,
      getAgent: (agentId) => agents.get(agentId),
      getClient: () => ({
        updateAgent: async (agentId, patch) => {
          updates.push({ agentId, labels: patch.labels ?? {} });
          const current = agents.get(agentId);
          if (current && patch.labels) {
            agents.set(agentId, {
              ...current,
              labels: { ...current.labels, ...patch.labels },
            });
          }
        },
      }),
      isConnected: () => connected,
    });

    reconciler.setDesired("child", "closed");
    await Promise.resolve();
    await Promise.resolve();

    expect(updates).toEqual([]);
    expect(reconciler.getEntry("child")).toMatchObject({ desired: "closed", phase: "scheduled" });

    connected = true;
    reconciler.flush();
    await reconciler.whenSettled("child");

    expect(updates).toEqual([{ agentId: "child", labels: { [label]: "false" } }]);
    expect(reconciler.getEntry("child")).toBeUndefined();
    reconciler.dispose();
  });
});

describe("selectOpenTabAgents", () => {
  function stateWith(agents: Agent[]) {
    return {
      sessions: {
        srv: { agents: new Map(agents.map((entry) => [entry.id, entry])), agentDetails: new Map() },
      },
    };
  }

  it("stays equal when only an agent without an open tab changes", () => {
    const open = agent({ id: "open" });
    const before = selectOpenTabAgents(stateWith([open, agent({ id: "elsewhere" })]), {
      serverId: "srv",
      agentIds: ["open"],
    });
    const after = selectOpenTabAgents(stateWith([open, agent({ id: "elsewhere" })]), {
      serverId: "srv",
      agentIds: ["open"],
    });

    expect(shallow(before, after)).toBe(true);
  });

  it("changes when an agent with an open tab changes", () => {
    const elsewhere = agent({ id: "elsewhere" });
    const before = selectOpenTabAgents(stateWith([agent({ id: "open" }), elsewhere]), {
      serverId: "srv",
      agentIds: ["open"],
    });
    const after = selectOpenTabAgents(stateWith([agent({ id: "open" }), elsewhere]), {
      serverId: "srv",
      agentIds: ["open"],
    });

    expect(shallow(before, after)).toBe(false);
  });

  it("falls back to agent details and returns null for unknown agents", () => {
    const detail = agent({ id: "detail" });
    const state = {
      sessions: {
        srv: { agents: new Map<string, Agent>(), agentDetails: new Map([["detail", detail]]) },
      },
    };

    expect(
      selectOpenTabAgents(state, { serverId: "srv", agentIds: ["detail", "missing"] }),
    ).toEqual([detail, null]);
  });
});
