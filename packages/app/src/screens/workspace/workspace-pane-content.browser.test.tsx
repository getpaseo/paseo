import { act } from "@testing-library/react";
import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { definePanel, registerPanel } from "@/panels/panel-registry";
import { workspaceRef } from "@/workspace/ref";
import {
  buildWorkspacePaneContentModel,
  WorkspacePaneContent,
} from "@/screens/workspace/workspace-pane-content";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let panelFails = false;
let panelMounts = 0;

function TestPanel() {
  React.useEffect(() => {
    panelMounts += 1;
  }, []);
  if (panelFails) throw new Error("Panel exploded");
  return <Text>Panel content</Text>;
}

// The workspace screen registers the real panels; this one stands in for each kind the tests open.
for (const kind of ["agent", "draft"] as const) {
  registerPanel(
    definePanel(kind, {
      component: TestPanel,
      useDescriptor: () => {
        throw new Error("The test panel has no descriptor");
      },
    }),
  );
}

const draftTab: WorkspaceTabDescriptor = {
  key: "tab-a",
  tabId: "tab-a",
  kind: "draft",
  target: { kind: "draft", draftId: "draft-a" },
};
const agentTab: WorkspaceTabDescriptor = {
  key: "tab-a",
  tabId: "tab-a",
  kind: "agent",
  target: { kind: "agent", agentId: "agent-a" },
};

function buildContent(tab: WorkspaceTabDescriptor) {
  return buildWorkspacePaneContentModel({
    tab,
    workspace: workspaceRef("server-a", "workspace-a"),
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

function byTestId(container: HTMLElement, testID: string): HTMLElement | null {
  return container.querySelector(`[data-testid="${testID}"]`);
}

// Every host (explorer, split pane, compact center, sheet) mounts panels through
// WorkspacePaneContent, so its boundary keeps a panel's render error from reaching the root screen.
describe("WorkspacePaneContent when the panel throws while rendering", () => {
  let root: Root;
  let container: HTMLDivElement;

  function show(tab: WorkspaceTabDescriptor) {
    act(() =>
      root.render(
        <>
          <Text>Sibling</Text>
          <WorkspacePaneContent content={buildContent(tab)} isPaneFocused isWorkspaceFocused />
        </>,
      ),
    );
  }

  beforeEach(() => {
    panelFails = false;
    panelMounts = 0;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("shows the error in place of the panel and retries on demand", () => {
    panelFails = true;
    show(agentTab);

    expect(container.textContent).toContain("Sibling");
    expect(byTestId(container, "panel-render-error")?.textContent).toContain("Panel exploded");

    panelFails = false;
    act(() => byTestId(container, "panel-render-error-retry")?.click());

    expect(byTestId(container, "panel-render-error")).toBeNull();
    expect(container.textContent).toContain("Panel content");
    expect(container.textContent).toContain("Sibling");
  });

  it("clears the error when the tab is retargeted", () => {
    panelFails = true;
    show(draftTab);
    expect(byTestId(container, "panel-render-error")).not.toBeNull();

    panelFails = false;
    show(agentTab);

    expect(byTestId(container, "panel-render-error")).toBeNull();
    expect(container.textContent).toContain("Panel content");
  });

  it("keeps a healthy panel mounted when its tab is retargeted in place", () => {
    show(draftTab);
    show(agentTab);

    expect(container.textContent).toContain("Panel content");
    expect(panelMounts).toBe(1);
  });
});
