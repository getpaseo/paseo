// @vitest-environment jsdom

import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { getOpenAgentTabLabel } from "@getpaseo/protocol/agent-labels";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSessionStore, type Agent } from "@/stores/session-store";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import { useOpenAgentTabLabels } from "./use-open-agent-tab-labels";

const SERVER_ID = "server-open-labels";
const WORKSPACE_ID = "workspace-open-labels";
const SIBLING_ID = "sibling";
const noClosingTabs = new Set<string>();
const TEST_CLIENT_ID = "cid_test";
const AGENT_TIMESTAMP = new Date("2026-03-08T10:00:00.000Z");

const AGENT_DEFAULTS: Agent = {
  serverId: SERVER_ID,
  id: "agent",
  provider: "codex",
  status: "idle",
  turn: { phase: "idle", cancellationRequestId: null },
  createdAt: AGENT_TIMESTAMP,
  updatedAt: AGENT_TIMESTAMP,
  lastUserMessageAt: null,
  lastActivityAt: AGENT_TIMESTAMP,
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
  title: "Agent",
  cwd: "/tmp/project",
  workspaceId: WORKSPACE_ID,
  model: null,
  thinkingOptionId: undefined,
  requiresAttention: false,
  attentionReason: null,
  attentionTimestamp: null,
  archivedAt: null,
  parentAgentId: null,
  labels: {},
  projectPlacement: null,
};

interface AgentLabelWrite {
  agentId: string;
  labels: Record<string, string> | undefined;
}

interface LabelHarnessInitial {
  tabs: WorkspaceTab[];
  closingTabIds: ReadonlySet<string>;
}

function agentTab(agentId: string): WorkspaceTab {
  return {
    tabId: `agent_${agentId}`,
    target: { kind: "agent", agentId },
    createdAt: 1,
  };
}

function makeAgent(id: string, input: { parentAgentId: string | null }): Agent {
  return {
    ...AGENT_DEFAULTS,
    serverId: SERVER_ID,
    id,
    workspaceId: WORKSPACE_ID,
    parentAgentId: input.parentAgentId,
  };
}

function seedAgent(agent: Agent): void {
  useSessionStore
    .getState()
    .setAgents(SERVER_ID, (current) => new Map(current).set(agent.id, agent));
}

function createClient(updateAgent: DaemonClient["updateAgent"]) {
  return { updateAgent };
}

function recordAgentLabelWrite(
  writes: AgentLabelWrite[],
  agentId: string,
  patch: Parameters<DaemonClient["updateAgent"]>[1],
): void {
  writes.push({ agentId, labels: patch.labels });
  if (!patch.labels) return;
  useSessionStore.getState().setAgents(SERVER_ID, (current) => {
    const agent = current.get(agentId);
    if (!agent) return current;
    const next = new Map(current);
    next.set(agentId, { ...agent, labels: { ...agent.labels, ...patch.labels } });
    return next;
  });
}

function setupLabelHarness(initial: LabelHarnessInitial) {
  seedAgent(makeAgent("parent", { parentAgentId: null }));
  seedAgent(makeAgent("child", { parentAgentId: "parent" }));
  seedAgent(makeAgent(SIBLING_ID, { parentAgentId: "parent" }));
  const writes: AgentLabelWrite[] = [];
  const updateAgent = vi.fn<DaemonClient["updateAgent"]>(async (agentId, patch) => {
    recordAgentLabelWrite(writes, agentId, patch);
  });
  const client = createClient(updateAgent);
  const lookup = Promise.withResolvers<string>();
  const getClientId = vi.fn(() => lookup.promise);
  const { rerender } = renderHook(
    (props: LabelHarnessInitial) =>
      useOpenAgentTabLabels({
        client,
        serverId: SERVER_ID,
        workspaceId: WORKSPACE_ID,
        tabs: props.tabs,
        closingTabIds: props.closingTabIds,
        enabled: true,
        isConnected: true,
        getClientId,
      }),
    { initialProps: initial },
  );
  return {
    rerender,
    writes,
    updateAgent,
    resolveLookup: () => lookup.resolve(TEST_CLIENT_ID),
  };
}

beforeEach(() => {
  useSessionStore.getState().initializeSession(SERVER_ID, null);
});

afterEach(() => {
  cleanup();
  useSessionStore.getState().clearSession(SERVER_ID);
});

describe("useOpenAgentTabLabels", () => {
  it("ignores closing tabs until the close is canceled", async () => {
    const childTab = agentTab("child");
    const siblingTab = agentTab(SIBLING_ID);
    const label = getOpenAgentTabLabel(TEST_CLIENT_ID);
    const { rerender, writes, resolveLookup } = setupLabelHarness({
      tabs: [childTab, siblingTab],
      closingTabIds: new Set([childTab.tabId]),
    });
    resolveLookup();
    await waitFor(() =>
      expect(writes).toContainEqual({
        agentId: SIBLING_ID,
        labels: { [label]: "true" },
      }),
    );
    expect(writes).toEqual([{ agentId: SIBLING_ID, labels: { [label]: "true" } }]);
    rerender({ tabs: [childTab, siblingTab], closingTabIds: noClosingTabs });
    await waitFor(() =>
      expect(writes).toEqual([
        { agentId: SIBLING_ID, labels: { [label]: "true" } },
        { agentId: "child", labels: { [label]: "true" } },
      ]),
    );
  });

  it("does not mark a tab that disappears before its client id resolves and marks it when reopened", async () => {
    const childTab = agentTab("child");
    const siblingTab = agentTab(SIBLING_ID);
    const label = getOpenAgentTabLabel(TEST_CLIENT_ID);
    const { rerender, writes, resolveLookup } = setupLabelHarness({
      tabs: [childTab, siblingTab],
      closingTabIds: noClosingTabs,
    });
    rerender({ tabs: [siblingTab], closingTabIds: noClosingTabs });
    resolveLookup();
    await waitFor(() =>
      expect(writes).toContainEqual({
        agentId: SIBLING_ID,
        labels: { [label]: "true" },
      }),
    );
    expect(writes).toEqual([{ agentId: SIBLING_ID, labels: { [label]: "true" } }]);
    rerender({ tabs: [childTab, siblingTab], closingTabIds: noClosingTabs });
    await waitFor(() =>
      expect(writes).toEqual([
        { agentId: SIBLING_ID, labels: { [label]: "true" } },
        { agentId: "child", labels: { [label]: "true" } },
      ]),
    );
  });

  it("marks only open child subagent tabs and ignores root agents", async () => {
    const label = getOpenAgentTabLabel(TEST_CLIENT_ID);
    const writes: AgentLabelWrite[] = [];
    const getClientId = vi.fn(async () => TEST_CLIENT_ID);
    const updateAgent = vi.fn<DaemonClient["updateAgent"]>(async (agentId, patch) => {
      recordAgentLabelWrite(writes, agentId, patch);
    });
    const client = createClient(updateAgent);
    seedAgent(makeAgent("parent", { parentAgentId: null }));
    seedAgent(makeAgent("root", { parentAgentId: null }));
    seedAgent(makeAgent("child", { parentAgentId: "parent" }));
    renderHook(() =>
      useOpenAgentTabLabels({
        client,
        serverId: SERVER_ID,
        workspaceId: WORKSPACE_ID,
        tabs: [agentTab("root"), agentTab("child")],
        closingTabIds: noClosingTabs,
        enabled: true,
        isConnected: true,
        getClientId,
      }),
    );
    await waitFor(() =>
      expect(writes).toEqual([{ agentId: "child", labels: { [label]: "true" } }]),
    );
    expect(updateAgent).toHaveBeenCalledTimes(1);
    expect(updateAgent).not.toHaveBeenCalledWith("root", expect.anything());
  });

  it("does not clear the previous workspace's open subagent labels when workspaceId changes in place on the same server", async () => {
    const label = getOpenAgentTabLabel(TEST_CLIENT_ID);
    const writes: AgentLabelWrite[] = [];
    const getClientId = vi.fn(async () => TEST_CLIENT_ID);
    const updateAgent = vi.fn<DaemonClient["updateAgent"]>(async (agentId, patch) => {
      recordAgentLabelWrite(writes, agentId, patch);
    });
    const client = createClient(updateAgent);
    seedAgent(makeAgent("parent", { parentAgentId: null }));
    seedAgent(makeAgent("child", { parentAgentId: "parent" }));
    seedAgent({
      ...AGENT_DEFAULTS,
      serverId: SERVER_ID,
      id: "other-root",
      workspaceId: "workspace-other",
      parentAgentId: null,
    });

    const { rerender } = renderHook(
      (props: { workspaceId: string; tabs: WorkspaceTab[] }) =>
        useOpenAgentTabLabels({
          client,
          serverId: SERVER_ID,
          workspaceId: props.workspaceId,
          tabs: props.tabs,
          closingTabIds: noClosingTabs,
          enabled: true,
          isConnected: true,
          getClientId,
        }),
      { initialProps: { workspaceId: WORKSPACE_ID, tabs: [agentTab("child")] } },
    );

    await waitFor(() =>
      expect(writes).toEqual([{ agentId: "child", labels: { [label]: "true" } }]),
    );

    // Rebind in place to a different workspace on the same server.
    rerender({ workspaceId: "workspace-other", tabs: [agentTab("other-root")] });
    // Flush microtasks/effects and confirm the previous workspace's subagent tab stays open.
    await waitFor(() => expect(getClientId).toHaveBeenCalledTimes(1));
    expect(writes).toEqual([{ agentId: "child", labels: { [label]: "true" } }]);
  });
});
