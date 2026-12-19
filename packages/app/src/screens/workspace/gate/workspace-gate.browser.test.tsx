import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import {
  createPostUnarchiveRevealHolds,
  usePostUnarchiveRevealHold,
} from "@/screens/workspace/post-unarchive-reveal-holds";
import { WorkspaceGate, type WorkspaceGateState } from "@/screens/workspace/gate";
import type { SheetPaneHost } from "@/screens/workspace/sheet-pane";
import { WorkspaceProvider } from "@/workspace/context";
import { workspaceRef } from "@/workspace/ref";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const WORKSPACE = workspaceRef("srv-gate", "ws-gate");
const sheetPaneHost: SheetPaneHost = {
  isWorkspaceFocused: true,
  buildContent: () => {
    throw new Error("no sheet is open");
  },
};
const noop = () => {};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function gateState(patch: Partial<WorkspaceGateState>): WorkspaceGateState {
  return {
    routeState: { kind: "ready" },
    isGated: false,
    isContentMounted: true,
    isHoldingHandoff: false,
    revealHolds: createPostUnarchiveRevealHolds(),
    isPaneRouteFocused: true,
    paneFocusSuspended: false,
    visibleAgentIds: [],
    actions: {
      onRetryHost: noop,
      onManageHost: noop,
      onDismissMissingWorkspace: noop,
      onUnarchiveWorkspace: noop,
      onRetryRecoveryInspection: noop,
    },
    ...patch,
  };
}

/** Workspace content with something that must be laid out before it can be revealed. */
function Content() {
  usePostUnarchiveRevealHold(true);
  return <div data-testid="workspace-content" />;
}

function render(gate: WorkspaceGateState) {
  if (!root) {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  }
  act(() =>
    root?.render(
      <WorkspaceProvider workspace={WORKSPACE}>
        <WorkspaceGate gate={gate} isFocused switchDestination={null} sheetPaneHost={sheetPaneHost}>
          <Content />
        </WorkspaceGate>
      </WorkspaceProvider>,
    ),
  );
}

function query(testId: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

const LOADING = { kind: "loading", hostName: "Laptop", waitingFor: "cache" } as const;

describe("WorkspaceGate", () => {
  it("shows the workspace once the route is ready, holding nothing back", () => {
    const gate = gateState({});
    render(gate);
    expect(query("workspace-content")).not.toBeNull();
    expect(query("workspace-loading")).toBeNull();
    expect(gate.revealHolds.isHeld()).toBe(false);
  });

  it("shows the gate instead of the workspace while the route cannot be used", () => {
    render(gateState({ routeState: LOADING, isGated: true, isContentMounted: false }));
    expect(query("workspace-loading")).not.toBeNull();
    expect(query("workspace-content")).toBeNull();
  });

  it("mounts the workspace hidden under the gate through a handoff, and lets it hold the reveal", () => {
    const gate = gateState({ routeState: LOADING, isGated: true, isHoldingHandoff: true });
    render(gate);
    const content = query("workspace-content");
    if (!content) throw new Error("content is not mounted behind the gate");
    expect(getComputedStyle(content).visibility).toBe("hidden");
    expect(query("workspace-loading")).not.toBeNull();
    expect(gate.revealHolds.isHeld()).toBe(true);

    render({
      ...gate,
      routeState: { kind: "ready" },
      isGated: false,
      isHoldingHandoff: false,
    });
    // The same node is revealed, not mounted again.
    expect(query("workspace-content")).toBe(content);
    expect(getComputedStyle(content).visibility).toBe("visible");
    expect(query("workspace-loading")).toBeNull();
    expect(gate.revealHolds.isHeld()).toBe(false);
  });
});
