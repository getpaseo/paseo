/**
 * @vitest-environment jsdom
 */
import { act } from "@testing-library/react";
import React, { useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildWorkspacePaneContentModel,
  WorkspacePaneContent,
} from "@/screens/workspace/workspace-pane-content";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { usePaneContext, usePaneFocus, type PaneContextValue } from "@/panels/pane-context";
import { definePanel, registerPanel } from "@/panels/panel-registry";

interface ProbeSnapshot {
  paneContextValue: PaneContextValue;
  focus: ReturnType<typeof usePaneFocus>;
}

const snapshots: ProbeSnapshot[] = [];
const mountCount = vi.fn();
const unmountCount = vi.fn();
let probeFails = false;

function ProbePanel() {
  if (probeFails) throw new Error("Probe exploded");
  const paneContextValue = usePaneContext();
  const focus = usePaneFocus();
  snapshots.push({ paneContextValue, focus });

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

function buildContent(tab: WorkspaceTabDescriptor = agentTab, host: "main" | "explorer" = "main") {
  return buildWorkspacePaneContentModel({
    tab,
    normalizedServerId: "server-a",
    normalizedWorkspaceId: "workspace-a",
    host,
    onOpenTab: vi.fn(),
    onOpenPreferredTarget: vi.fn(),
    onOpenTargetToSide: vi.fn(),
    onCloseCurrentTab: vi.fn(),
    onRetargetCurrentTab: vi.fn(),
    onSetCurrentTabState: vi.fn(),
    onOpenWorkspaceFile: vi.fn(),
    onOpenImportSheet: vi.fn(),
  });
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
    probeFails = false;
    vi.restoreAllMocks();
    mountCount.mockClear();
    unmountCount.mockClear();
  });

  it("updates focus without remounting panel content or replacing pane identity", () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const content = buildContent();

    act(() => {
      root?.render(
        <WorkspacePaneContent content={content} isPaneFocused={false} isWorkspaceFocused={true} />,
      );
    });
    act(() => {
      root?.render(
        <WorkspacePaneContent content={content} isPaneFocused isWorkspaceFocused={true} />,
      );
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
      root?.render(
        <WorkspacePaneContent
          content={buildContent(agentTab, "explorer")}
          isPaneFocused
          isWorkspaceFocused
        />,
      );
    });

    expect(snapshots[0]?.paneContextValue.host).toBe("explorer");
  });

  it("keeps pane content mounted when a draft tab is retargeted in place", () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    const draftContent = buildContent({
      key: "draft-a",
      tabId: "draft-a",
      kind: "draft",
      target: { kind: "draft", draftId: "draft-a" },
    });
    const agentContent = buildContent({
      key: "draft-a",
      tabId: "draft-a",
      kind: "agent",
      target: { kind: "agent", agentId: "agent-a" },
    });

    act(() => {
      root?.render(
        <WorkspacePaneContent content={draftContent} isPaneFocused isWorkspaceFocused={true} />,
      );
    });
    act(() => {
      root?.render(
        <WorkspacePaneContent content={agentContent} isPaneFocused isWorkspaceFocused={true} />,
      );
    });

    expect(mountCount).toHaveBeenCalledTimes(1);
    expect(unmountCount).not.toHaveBeenCalled();
    expect(snapshots).toHaveLength(2);
    expect(snapshots[1]?.paneContextValue.tabId).toBe("draft-a");
    expect(snapshots[1]?.paneContextValue.target).toEqual({
      kind: "agent",
      agentId: "agent-a",
    });
  });

  // Every host (explorer, split pane, compact center, sheet) mounts panels through this component,
  // so the boundary here is what keeps a panel's render error from reaching the root screen.
  function renderContent(content: ReturnType<typeof buildContent>) {
    act(() => {
      root?.render(
        <div>
          <span>Sibling</span>
          <WorkspacePaneContent content={content} isPaneFocused isWorkspaceFocused />
        </div>,
      );
    });
  }

  function mountRoot() {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  }

  it("shows a render error in place of the panel and retries on demand", () => {
    mountRoot();
    probeFails = true;
    renderContent(buildContent());

    expect(container?.textContent).toContain("Sibling");
    const error = container?.querySelector('[data-testid="panel-render-error"]');
    expect(error?.textContent).toContain("Probe exploded");

    probeFails = false;
    const retry = container?.querySelector<HTMLElement>('[data-testid="panel-render-error-retry"]');
    act(() => retry?.click());

    expect(container?.querySelector('[data-testid="panel-render-error"]')).toBeNull();
    expect(mountCount).toHaveBeenCalledTimes(1);
  });

  it("clears a render error when the tab is retargeted", () => {
    mountRoot();
    probeFails = true;
    renderContent(
      buildContent({
        key: "tab-a",
        tabId: "tab-a",
        kind: "draft",
        target: { kind: "draft", draftId: "draft-a" },
      }),
    );
    expect(container?.querySelector('[data-testid="panel-render-error"]')).not.toBeNull();

    probeFails = false;
    renderContent(
      buildContent({
        key: "tab-a",
        tabId: "tab-a",
        kind: "agent",
        target: { kind: "agent", agentId: "agent-a" },
      }),
    );

    expect(container?.querySelector('[data-testid="panel-render-error"]')).toBeNull();
    expect(mountCount).toHaveBeenCalledTimes(1);
  });
});
