import { act } from "@testing-library/react";
import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  usePaneContext,
  usePanelRevision,
  usePaneTarget,
  type PaneContextValue,
} from "@/panels/pane-context";
import { definePanel, registerPanel } from "@/panels/panel-registry";
import { usePanelState } from "@/panels/use-panel-state";
import {
  collectAllTabs,
  useWorkspaceLayoutStore,
  type WorkspaceLayout,
} from "@/stores/workspace-layout-store";
import { WorkspaceScreenModelProvider } from "@/workspace/context";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";
import { workspaceRef } from "@/workspace/ref";
import {
  useTabPanelRevision,
  WorkspacePaneContent,
  type WorkspacePaneContentProps,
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

const model = createTestWorkspaceScreenModel(workspaceRef("server-a", "workspace-a"));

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
          <WorkspaceScreenModelProvider model={model}>
            <WorkspacePaneContent
              tab={tab}
              panelRevision={0}
              paneId="pane-a"
              host="main"
              isPaneFocused
              isWorkspaceFocused
            />
          </WorkspaceScreenModelProvider>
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

const renders = { identity: 0, target: 0, state: 0, revision: 0 };
let lastPane: PaneContextValue | null = null;
let writeState: (next: { open: boolean }) => void = () => {};

const OpenState = z.object({ open: z.boolean() });

// One probe per hook, so a value that starts travelling with another one shows up as a render.

/** Reads only what stays put for the life of the tab. */
function IdentityProbe() {
  renders.identity += 1;
  lastPane = usePaneContext();
  return null;
}

function TargetProbe() {
  renders.target += 1;
  return <Text testID="target-probe">{JSON.stringify(usePaneTarget())}</Text>;
}

function StateProbe() {
  renders.state += 1;
  const [state, setState] = usePanelState(OpenState, { open: false });
  writeState = setState;
  return <Text testID="state-probe">{JSON.stringify(state)}</Text>;
}

function RevisionProbe() {
  renders.revision += 1;
  return <Text testID="revision-probe">{usePanelRevision()}</Text>;
}

function ProbePanel() {
  return (
    <>
      <IdentityProbe />
      <TargetProbe />
      <StateProbe />
      <RevisionProbe />
    </>
  );
}

registerPanel(
  definePanel("file", {
    component: ProbePanel,
    useDescriptor: () => {
      throw new Error("The probe panel has no descriptor");
    },
  }),
);

const workspaceKey = model.workspace.key;
const fileTarget = { kind: "file", path: "a.ts" } as const;

function findTab(layout: WorkspaceLayout | undefined, tabId: string) {
  return layout ? collectAllTabs(layout.root).find((tab) => tab.tabId === tabId) : undefined;
}

/** Feeds the pane from the layout store, as the split pane and Explorer hosts do. */
function StoredTabPane({
  tabId,
  ...props
}: Pick<WorkspacePaneContentProps, "host" | "paneId" | "focusPaneBeforeOpen"> & {
  tabId: string;
}) {
  const stored = useWorkspaceLayoutStore((state) =>
    findTab(state.layoutByWorkspace[workspaceKey], tabId),
  );
  const panelRevision = useTabPanelRevision(workspaceKey, tabId);
  const tab = React.useMemo<WorkspaceTabDescriptor | null>(
    () =>
      stored
        ? {
            key: tabId,
            tabId,
            kind: stored.target.kind,
            target: stored.target,
            state: stored.state,
          }
        : null,
    [stored, tabId],
  );
  if (!tab) return null;
  return (
    <WorkspacePaneContent
      {...props}
      tab={tab}
      panelRevision={panelRevision}
      isPaneFocused
      isWorkspaceFocused
    />
  );
}

const closePage = vi.fn();
const sheetPage: WorkspaceTabDescriptor = {
  key: "sheet-page",
  tabId: "sheet-page",
  kind: "file",
  target: fileTarget,
  state: { open: true },
};

describe("WorkspacePaneContent pane values", () => {
  let root: Root;
  let container: HTMLDivElement;

  function render(children: React.ReactNode) {
    act(() =>
      root.render(
        <WorkspaceScreenModelProvider model={model}>{children}</WorkspaceScreenModelProvider>,
      ),
    );
  }

  function probed() {
    const read = (testID: string): unknown =>
      JSON.parse(byTestId(container, testID)?.textContent ?? "null");
    return {
      target: read("target-probe"),
      state: read("state-probe"),
      panelRevision: read("revision-probe") as number,
    };
  }

  function openFileTab(): { tabId: string; paneId: string } {
    const tabId = model.commands.tabs.open(fileTarget);
    const paneId =
      useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey]?.focusedPaneId;
    if (!tabId || !paneId) throw new Error("The file tab did not open");
    return { tabId, paneId };
  }

  beforeEach(() => {
    Object.assign(renders, { identity: 0, target: 0, state: 0, revision: 0 });
    lastPane = null;
    closePage.mockClear();
    useWorkspaceLayoutStore.setState({ layoutByWorkspace: {}, panelRevisionByWorkspace: {} });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it.each(["main", "explorer"] as const)(
    "re-renders only the state reader when a %s pane tab writes its state",
    (host) => {
      const { tabId, paneId } = openFileTab();
      render(<StoredTabPane tabId={tabId} paneId={paneId} host={host} focusPaneBeforeOpen />);
      const pane = lastPane;
      expect(probed()).toMatchObject({ target: fileTarget, state: { open: false } });

      act(() => writeState({ open: true }));

      expect(probed()).toMatchObject({ target: fileTarget, state: { open: true } });
      expect(renders).toEqual({ identity: 1, target: 1, state: 2, revision: 1 });
      expect(lastPane).toBe(pane);
      expect(pane).toMatchObject({ tabId, paneId, host });
    },
  );

  it("passes a repeated open of the same target to the revision reader only", () => {
    const { tabId, paneId } = openFileTab();
    render(<StoredTabPane tabId={tabId} paneId={paneId} host="main" />);
    const before = probed();

    act(() => {
      model.commands.tabs.open(fileTarget);
    });

    expect(probed().panelRevision).toBe(before.panelRevision + 1);
    expect(renders).toEqual({ identity: 1, target: 1, state: 1, revision: 2 });
  });

  it("passes a changed target to target readers", () => {
    const { tabId, paneId } = openFileTab();
    render(<StoredTabPane tabId={tabId} paneId={paneId} host="main" />);

    act(() => {
      model.commands.tabs.replace(tabId, { kind: "file", path: "b.ts" });
    });

    expect(probed().target).toEqual({ kind: "file", path: "b.ts" });
    expect(renders).toMatchObject({ identity: 1, target: 2 });
  });

  it("offers opening to the side only from the Explorer pane", () => {
    const { tabId, paneId } = openFileTab();
    render(<StoredTabPane tabId={tabId} paneId={paneId} host="main" />);
    expect(lastPane?.commands.openTargetToSide).toBeUndefined();

    render(<StoredTabPane tabId={tabId} paneId={paneId} host="explorer" />);
    expect(lastPane?.commands.openTargetToSide).toBeDefined();
  });

  it("serves a sheet page the layout store does not hold, and closes it its own way", () => {
    render(
      <WorkspacePaneContent
        tab={sheetPage}
        panelRevision={3}
        paneId={null}
        host="sheet"
        onCloseCurrentTab={closePage}
        isPaneFocused
        isWorkspaceFocused
      />,
    );

    expect(probed()).toEqual({ target: fileTarget, state: { open: true }, panelRevision: 3 });
    expect(lastPane).toMatchObject({ tabId: "sheet-page", paneId: null, host: "sheet" });

    act(() => lastPane?.commands.closeCurrentTab());
    expect(closePage).toHaveBeenCalledTimes(1);
  });
});
