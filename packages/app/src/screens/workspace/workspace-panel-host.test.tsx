/**
 * @vitest-environment jsdom
 */
import { act } from "@testing-library/react";
import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text, View } from "react-native";
import { afterEach, describe, expect, it, vi } from "vitest";
import { definePanel, registerPanel } from "@/panels/panel-registry";
import { buildWorkspacePaneContentModel } from "@/screens/workspace/workspace-pane-content";
import { WorkspacePanelHost } from "@/screens/workspace/workspace-panel-host";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";

let panelFails = true;

function FailingPanel() {
  if (panelFails) throw new Error("Changes exploded");
  return <Text>Changes recovered</Text>;
}

function HealthyPanel() {
  return <Text>Draft panel</Text>;
}

// The workspace screen registers the real panels; these stand in for the two kinds the test opens.
registerPanel(
  definePanel("agent", {
    component: FailingPanel,
    useDescriptor: () => {
      throw new Error("The test panel has no descriptor");
    },
  }),
);
registerPanel(
  definePanel("draft", {
    component: HealthyPanel,
    useDescriptor: () => {
      throw new Error("The test panel has no descriptor");
    },
  }),
);

const failingTab: WorkspaceTabDescriptor = {
  key: "agent_agent-a",
  tabId: "agent_agent-a",
  kind: "agent",
  target: { kind: "agent", agentId: "agent-a" },
};
const healthyTab: WorkspaceTabDescriptor = {
  key: "draft_draft-a",
  tabId: "draft_draft-a",
  kind: "draft",
  target: { kind: "draft", draftId: "draft-a" },
};

function buildContent({ tab }: { paneId: string; tab: WorkspaceTabDescriptor }) {
  return buildWorkspacePaneContentModel({
    tab,
    normalizedServerId: "server-a",
    normalizedWorkspaceId: "workspace-a",
    host: "main",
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

function Workspace({ activeTabId }: { activeTabId: string }) {
  return (
    <View>
      <Text>Sidebar</Text>
      <WorkspacePanelHost
        paneId="pane-a"
        tabs={[failingTab, healthyTab]}
        activeTabId={activeTabId}
        normalizedServerId="server-a"
        normalizedWorkspaceId="workspace-a"
        isWorkspaceFocused
        isPaneFocused
        buildPaneContentModel={buildContent}
      />
    </View>
  );
}

function byTestId(container: HTMLElement, testID: string): HTMLElement | null {
  return container.querySelector(`[data-testid="${testID}"]`);
}

describe("WorkspacePanelHost", () => {
  let root: Root | null = null;
  let container: HTMLElement | null = null;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = null;
    container?.remove();
    container = null;
    panelFails = true;
    vi.restoreAllMocks();
  });

  it("keeps a panel's render error inside that panel and retries it", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => root?.render(<Workspace activeTabId={failingTab.tabId} />));
    expect(container.textContent).toContain("Sidebar");
    expect(byTestId(container, "panel-render-error")?.textContent).toContain("Changes exploded");

    act(() => root?.render(<Workspace activeTabId={healthyTab.tabId} />));
    expect(container.textContent).toContain("Draft panel");

    panelFails = false;
    act(() => root?.render(<Workspace activeTabId={failingTab.tabId} />));
    const retry = byTestId(container, "panel-render-error-retry");
    expect(retry).not.toBeNull();
    act(() => retry?.click());
    expect(byTestId(container, "panel-render-error")).toBeNull();
    expect(container.textContent).toContain("Changes recovered");
    expect(container.textContent).toContain("Sidebar");
  });
});
