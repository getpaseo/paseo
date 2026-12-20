import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { createCoreRegistries } from "@/core-actions";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import type { SwitchDestination } from "@/mobile-panels/switch-cover";
import { createSwitchFixture } from "@/mobile-panels/testing";
import {
  createPostUnarchiveRevealHolds,
  usePostUnarchiveRevealHold,
} from "@/screens/workspace/post-unarchive-reveal-holds";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { seedSessionWorkspaces } from "@/test/seed-session";
import { coverWorkspace, WorkspaceGate, type WorkspaceGateState } from "@/screens/workspace/gate";
import type { WorkspaceRouteState } from "@/screens/workspace/workspace-route-state";
import { WorkspaceProvider } from "@/workspace/context";
import { workspaceRef } from "@/workspace/ref";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const WORKSPACE = workspaceRef("srv-gate", "ws-gate");
const NEXT_WORKSPACE = workspaceRef("srv-gate", "ws-next");
const NEXT_DESCRIPTOR: WorkspaceDescriptor = {
  id: NEXT_WORKSPACE.workspaceId,
  name: "Next workspace",
  projectId: "project-next",
  projectDisplayName: "Next project",
  projectRootPath: "/repo/next",
  workspaceDirectory: "/repo/next",
  projectKind: "git",
  workspaceKind: "worktree",
  createdAt: null,
  lastUserMessageAt: null,
  status: "done",
  statusEnteredAt: null,
  archivingAt: null,
  diffStat: null,
  scripts: [],
};
const noop = () => {};
const queryClient = new QueryClient();
const core = createCoreRegistries();

const switching = createSwitchFixture();

let root: Root | null = null;
let container: HTMLDivElement | null = null;

/** The gate as `useWorkspaceGate` describes it for a route, on a focused screen. */
function gateState(routeState: WorkspaceRouteState, isHoldingHandoff = false): WorkspaceGateState {
  return {
    ...coverWorkspace({ routeState, isHoldingHandoff }),
    revealHolds: createPostUnarchiveRevealHolds(),
    isPaneRouteFocused: !isHoldingHandoff,
    paneFocusSuspended: isHoldingHandoff,
    visibleAgentIds: [],
    actions: {
      onRetryHost: noop,
      onManageHost: noop,
      onDismissMissingWorkspace: noop,
      onUnarchiveWorkspace: noop,
      onRetryRecoveryInspection: noop,
    },
  };
}

/** Workspace content with something that must be laid out before it can be revealed. */
function Content() {
  usePostUnarchiveRevealHold(true);
  return <div data-testid="workspace-content" />;
}

function render(
  gate: WorkspaceGateState,
  input: { workspace?: typeof WORKSPACE; switchDestination?: SwitchDestination } = {},
) {
  const { workspace = WORKSPACE, switchDestination = null } = input;
  if (!root) {
    container = document.createElement("div");
    Object.assign(container.style, { display: "flex", width: "400px", height: "400px" });
    document.body.append(container);
    root = createRoot(container);
  }
  act(() =>
    root?.render(
      <QueryClientProvider client={queryClient}>
        <CoreRegistriesProvider registries={core}>
          <switching.Provider>
            <WorkspaceProvider workspace={workspace}>
              <WorkspaceGate gate={gate} isFocused switchDestination={switchDestination}>
                <Content />
              </WorkspaceGate>
            </WorkspaceProvider>
          </switching.Provider>
        </CoreRegistriesProvider>
      </QueryClientProvider>,
    ),
  );
}

function query(testId: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
}

function unmount() {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
}

afterEach(() => {
  unmount();
  useSessionStore.getState().clearSession(NEXT_WORKSPACE.serverId);
});

const READY: WorkspaceRouteState = { kind: "ready" };
const LOADING: WorkspaceRouteState = { kind: "loading", hostName: "Laptop", waitingFor: "cache" };
/** What the route shows through a post-unarchive handoff. */
const UNARCHIVING: WorkspaceRouteState = {
  kind: "archived",
  hostName: "Laptop",
  recovery: {
    kind: "recoverable",
    phase: "unarchiving",
    error: null,
    recovery: {
      kind: "recoverable",
      workspaceId: WORKSPACE.workspaceId,
      workspaceName: "Gate",
      action: "unarchive",
      branch: null,
    },
  },
};

/** A switch cover's destination that counts how often it was told the screen is laid out. */
function switchDestinationProbe(id: number) {
  const probe = {
    id,
    laidOutCount: 0,
    laidOut: () => {
      probe.laidOutCount += 1;
    },
    present: noop,
    relinquish: noop,
  };
  return probe;
}

describe("WorkspaceGate", () => {
  it("shows the workspace once the route is ready, holding nothing back", () => {
    const gate = gateState(READY);
    render(gate);
    expect(query("workspace-content")).not.toBeNull();
    expect(query("workspace-loading")).toBeNull();
    expect(gate.revealHolds.isHeld()).toBe(false);
  });

  it("shows the gate instead of the workspace while the route cannot be used", () => {
    render(gateState(LOADING));
    expect(query("workspace-loading")).not.toBeNull();
    expect(query("workspace-content")).toBeNull();
  });

  it("names the destination over its own cover while a switch leaves a gated workspace", async () => {
    useSessionStore.getState().initializeSession(NEXT_WORKSPACE.serverId, null, 1);
    seedSessionWorkspaces(
      NEXT_WORKSPACE.serverId,
      new Map([[NEXT_WORKSPACE.workspaceId, NEXT_DESCRIPTOR]]),
    );
    render(gateState(LOADING));
    expect(query("composer-dock-header")!.textContent).not.toContain("Next workspace");

    switching.begin(NEXT_WORKSPACE);
    await expect.poll(() => query("composer-dock-header")!.textContent).toContain("Next workspace");
    const mask = query("workspace-switch-mask")!;
    await expect.poll(() => getComputedStyle(mask).opacity).toBe("1");

    const header = query("composer-dock-header")!.getBoundingClientRect();
    expect(header.height).toBeGreaterThan(0);
    expect(mask.getBoundingClientRect().top).toBeGreaterThanOrEqual(header.bottom);

    switching.cancel();
    await expect
      .poll(() => query("composer-dock-header")!.textContent)
      .not.toContain("Next workspace");
  });

  it("answers a switch for a rebound workspace with that workspace's own layout", async () => {
    const first = switchDestinationProbe(1);
    render(gateState(READY), { switchDestination: first });
    await expect.poll(() => first.laidOutCount).toBeGreaterThan(0);

    const second = switchDestinationProbe(2);
    render(gateState(READY), {
      workspace: NEXT_WORKSPACE,
      switchDestination: second,
    });
    // Not from the layout the previous workspace left behind.
    expect(second.laidOutCount).toBe(0);
    await expect.poll(() => second.laidOutCount).toBeGreaterThan(0);
  });

  it("leaves nothing of a covered workspace behind when rebound", async () => {
    const next = NEXT_WORKSPACE;
    render(gateState(READY), { workspace: next });
    const mountedForNext = container?.innerHTML;
    unmount();

    render(gateState(LOADING));
    const destination = switchDestinationProbe(1);
    render(gateState(READY), { workspace: next, switchDestination: destination });

    expect(container?.innerHTML).toBe(mountedForNext);
    await expect.poll(() => destination.laidOutCount).toBeGreaterThan(0);
  });

  it("mounts the workspace hidden under the gate through a handoff, and lets it hold the reveal", () => {
    const held = gateState(UNARCHIVING, true);
    render(held);
    const content = query("workspace-content");
    if (!content) throw new Error("content is not mounted behind the gate");
    expect(getComputedStyle(content).visibility).toBe("hidden");
    expect(query("workspace-recovery-action")).not.toBeNull();
    expect(held.revealHolds.isHeld()).toBe(true);

    render({ ...gateState(READY), revealHolds: held.revealHolds });
    // The same node is revealed, not mounted again.
    expect(query("workspace-content")).toBe(content);
    expect(getComputedStyle(content).visibility).toBe("visible");
    expect(query("workspace-recovery-action")).toBeNull();
    expect(held.revealHolds.isHeld()).toBe(false);
  });
});
