/**
 * @vitest-environment jsdom
 */
import { act } from "@testing-library/react";
import React, { useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { workspaceRef } from "@/workspace/ref";
import { WorkspaceScreenModelProvider } from "@/workspace/context";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import {
  WorkspacePaneContent,
  type WorkspacePaneContentProps,
} from "@/screens/workspace/workspace-pane-content";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import {
  usePaneContext,
  usePaneFocus,
  usePaneTarget,
  type PaneContextValue,
} from "@/panels/pane-context";
import { definePanel, registerPanel } from "@/panels/panel-registry";

interface ProbeSnapshot {
  paneContextValue: PaneContextValue;
  target: WorkspaceTabTarget;
  focus: ReturnType<typeof usePaneFocus>;
}

const snapshots: ProbeSnapshot[] = [];
const mountCount = vi.fn();
const unmountCount = vi.fn();

function ProbePanel() {
  const paneContextValue = usePaneContext();
  const target = usePaneTarget();
  const focus = usePaneFocus();
  snapshots.push({ paneContextValue, target, focus });

  useEffect(() => {
    mountCount();
    return () => {
      unmountCount();
    };
  }, []);

  return null;
}

// The workspace screen registers the real panels; this probe stands in for each kind the tests open.
for (const kind of ["agent", "draft"] as const) {
  registerPanel(
    definePanel(kind, {
      component: ProbePanel,
      useDescriptor: () => {
        throw new Error("The probe panel has no descriptor");
      },
    }),
  );
}

const agentTab: WorkspaceTabDescriptor = {
  key: "agent_agent-a",
  tabId: "agent_agent-a",
  kind: "agent",
  target: { kind: "agent", agentId: "agent-a" },
};

const model = createTestWorkspaceScreenModel(workspaceRef("server-a", "workspace-a"));

function paneContent(props: Partial<WorkspacePaneContentProps> = {}) {
  return (
    <WorkspaceScreenModelProvider model={model}>
      <WorkspacePaneContent
        tab={agentTab}
        panelRevision={0}
        paneId="pane-a"
        host="main"
        isPaneFocused
        isWorkspaceFocused
        {...props}
      />
    </WorkspaceScreenModelProvider>
  );
}

describe("WorkspacePaneContent", () => {
  let root: Root | null = null;
  let container: HTMLElement | null = null;

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
    }
    root = null;
    container?.remove();
    container = null;
    snapshots.length = 0;
    mountCount.mockClear();
    unmountCount.mockClear();
  });

  it("updates focus without remounting panel content or replacing pane identity", () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root?.render(paneContent({ isPaneFocused: false }));
    });
    act(() => {
      root?.render(paneContent());
    });

    expect(mountCount).toHaveBeenCalledTimes(1);
    expect(unmountCount).not.toHaveBeenCalled();
    expect(snapshots).toHaveLength(2);
    expect(snapshots[1]?.paneContextValue).toBe(snapshots[0]?.paneContextValue);
    expect(snapshots[0]?.focus).toEqual({
      isWorkspaceFocused: true,
      isPaneFocused: false,
      isInteractive: false,
      focusPane: expect.any(Function),
    });
    expect(snapshots[1]?.focus).toEqual({
      isWorkspaceFocused: true,
      isPaneFocused: true,
      isInteractive: true,
      focusPane: expect.any(Function),
    });
  });

  it("exposes the pane host to its content", () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root?.render(paneContent({ host: "explorer" }));
    });

    expect(snapshots[0]?.paneContextValue.host).toBe("explorer");
  });

  it("keeps pane content mounted when a draft tab is retargeted in place", () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    const draftTab: WorkspaceTabDescriptor = {
      key: "draft-a",
      tabId: "draft-a",
      kind: "draft",
      target: { kind: "draft", draftId: "draft-a" },
    };
    const retargeted: WorkspaceTabDescriptor = {
      key: "draft-a",
      tabId: "draft-a",
      kind: "agent",
      target: { kind: "agent", agentId: "agent-a" },
    };

    act(() => {
      root?.render(paneContent({ tab: draftTab }));
    });
    act(() => {
      root?.render(paneContent({ tab: retargeted }));
    });

    expect(mountCount).toHaveBeenCalledTimes(1);
    expect(unmountCount).not.toHaveBeenCalled();
    expect(snapshots).toHaveLength(2);
    expect(snapshots[1]?.paneContextValue.tabId).toBe("draft-a");
    expect(snapshots[1]?.paneContextValue).toBe(snapshots[0]?.paneContextValue);
    expect(snapshots[1]?.target).toEqual({
      kind: "agent",
      agentId: "agent-a",
    });
  });
});
