import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { PARENT_AGENT_ID_LABEL, PARENT_SERVER_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import { buildHostAgentDetailRoute } from "@/utils/host-routes";
import { ParentAgentPill } from "./pill";
import { useParentAgentId } from "./use-parent-agent";

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => vi.stubGlobal("React", React));

const CHILD_SERVER_ID = "server-1";
const REMOTE_SERVER_ID = "server-2";
const CHILD_AGENT_ID = "child-1";
const PARENT_AGENT_ID = "parent-1";
const CREATED_AT = new Date("2026-03-08T10:00:00.000Z");

const { navigate } = vi.hoisted(() => ({ navigate: vi.fn() }));

// The parent pill leaves through the app router, which a test does not mount.
vi.mock("expo-router", () => ({
  router: { navigate },
  useRouter: () => ({ navigate }),
}));

function agent(input: {
  serverId: string;
  id: string;
  title: string | null;
  labels?: Record<string, string>;
}): Agent {
  return normalizeAgentSnapshot(
    {
      id: input.id,
      provider: "codex",
      cwd: "/work/app",
      model: null,
      createdAt: CREATED_AT.toISOString(),
      updatedAt: CREATED_AT.toISOString(),
      lastUserMessageAt: null,
      status: "idle",
      activeTurn: null,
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
      title: input.title,
      labels: input.labels ?? {},
    },
    input.serverId,
  );
}

function seed(agents: Agent[]): void {
  const store = useSessionStore.getState();
  for (const entry of agents) {
    if (!store.sessions[entry.serverId]) {
      store.initializeSession(entry.serverId, null);
    }
  }
  for (const serverId of [CHILD_SERVER_ID, REMOTE_SERVER_ID]) {
    const onServer = agents.filter((entry) => entry.serverId === serverId);
    if (onServer.length === 0) continue;
    useSessionStore
      .getState()
      .setAgents(serverId, new Map(onServer.map((entry) => [entry.id, entry])));
  }
}

/**
 * The chat panel's parent entry: the child's own record names the host its parent lives on, and
 * the pill is drawn with that host. A panel that reads only this host's parent ID draws nothing.
 */
function ParentPillForChild({ serverId, agentId }: { serverId: string; agentId: string }) {
  const parentAgentId = useParentAgentId(serverId, agentId);
  const parentServerId = useSessionStore(
    (state) => state.sessions[serverId]?.agents.get(agentId)?.parentAddress?.serverId ?? null,
  );
  if (!parentAgentId) return null;
  return <ParentAgentPill serverId={parentServerId ?? serverId} parentAgentId={parentAgentId} />;
}

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}

const mounted: Mounted[] = [];

function mount(node: React.ReactNode): HTMLDivElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(<CoreRegistriesProvider>{node}</CoreRegistriesProvider>));
  mounted.push({ root, container });
  return container;
}

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  for (const serverId of [CHILD_SERVER_ID, REMOTE_SERVER_ID]) {
    useSessionStore.getState().clearSession(serverId);
  }
  navigate.mockReset();
  vi.restoreAllMocks();
});

function byTestId(testId: string): HTMLElement | null {
  return document.querySelector(`[data-testid="${testId}"]`);
}

function click(element: Element): void {
  act(() => {
    (element as HTMLElement).click();
  });
}

describe("the way back to a subagent's parent", () => {
  it("returns to a parent on another host", () => {
    seed([
      agent({
        serverId: CHILD_SERVER_ID,
        id: CHILD_AGENT_ID,
        title: "Write the release notes",
        labels: {
          [PARENT_AGENT_ID_LABEL]: PARENT_AGENT_ID,
          [PARENT_SERVER_ID_LABEL]: REMOTE_SERVER_ID,
        },
      }),
      agent({ serverId: REMOTE_SERVER_ID, id: PARENT_AGENT_ID, title: "Fix the release build" }),
    ]);
    mount(<ParentPillForChild serverId={CHILD_SERVER_ID} agentId={CHILD_AGENT_ID} />);

    const pill = byTestId("composer-parent-agent-pill");
    expect(pill).not.toBeNull();
    expect(pill?.textContent).toContain("Fix the release build");

    click(pill as HTMLElement);

    expect(navigate).toHaveBeenCalledWith(
      buildHostAgentDetailRoute(REMOTE_SERVER_ID, PARENT_AGENT_ID),
    );
  });

  it("returns to a parent on this host", () => {
    seed([
      agent({
        serverId: CHILD_SERVER_ID,
        id: CHILD_AGENT_ID,
        title: "Write the release notes",
        labels: { [PARENT_AGENT_ID_LABEL]: PARENT_AGENT_ID },
      }),
      agent({ serverId: CHILD_SERVER_ID, id: PARENT_AGENT_ID, title: "Fix the release build" }),
    ]);
    mount(<ParentPillForChild serverId={CHILD_SERVER_ID} agentId={CHILD_AGENT_ID} />);

    const pill = byTestId("composer-parent-agent-pill");
    expect(pill?.textContent).toContain("Fix the release build");

    click(pill as HTMLElement);

    expect(navigate).toHaveBeenCalledWith(
      buildHostAgentDetailRoute(CHILD_SERVER_ID, PARENT_AGENT_ID),
    );
  });

  it("draws no parent entry for a root agent", () => {
    seed([agent({ serverId: CHILD_SERVER_ID, id: CHILD_AGENT_ID, title: "Standalone run" })]);
    mount(<ParentPillForChild serverId={CHILD_SERVER_ID} agentId={CHILD_AGENT_ID} />);

    expect(byTestId("composer-parent-agent-pill")).toBeNull();
  });
});
