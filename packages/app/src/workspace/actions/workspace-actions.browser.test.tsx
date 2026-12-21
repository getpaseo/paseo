import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCoreRegistries, type CoreRegistries } from "@/core-actions";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ToastProvider } from "@/contexts/toast-context";
import { ensurePanelsRegistered } from "@/panels/register-panels";
import {
  useWorkspaceSwitchControllerForTest,
  WorkspaceSwitchProvider,
} from "@/mobile-panels/switch-cover";
import type { WorkspaceSwitchController } from "@/mobile-panels/workspace-switch";
import { deriveWorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import {
  collectAllPanes,
  collectAllTabs,
  FOCUSED_PANE_PLACEMENT,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import { WorkspaceActions, type WorkspaceActionsProps } from "@/workspace/actions";
import { WorkspaceProvider, WorkspaceScreenModelProvider } from "@/workspace/context";
import { workspaceRef } from "@/workspace/ref";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const WORKSPACE = workspaceRef("srv-actions", "ws-actions");
const SPLIT_RIGHT = "paseo/workspace.pane.split.right";
const SHOW_SETUP = "paseo/workspace.setup.show";
const NEXT_TAB = "paseo/workspace.tab.next";

const opened: string[] = [];
const openSetupTab = () => {
  opened.push("setup");
};
const queryClient = new QueryClient();
const noop = () => {};
const SWITCH_OVERRIDES = { prepare: () => noop, navigate: noop };
let root: Root | null = null;
let container: HTMLDivElement | null = null;

function readFocusedPane() {
  const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[WORKSPACE.key];
  if (!layout) throw new Error("layout is not seeded");
  return deriveWorkspacePaneState({
    layout,
    tabs: collectAllTabs(layout.root),
    paneId: layout.focusedPaneId,
  });
}

function paneCount(): number {
  const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[WORKSPACE.key];
  return layout ? collectAllPanes(layout.root).length : 0;
}

function mount(core: CoreRegistries, props: Partial<WorkspaceActionsProps> = {}) {
  const model = createTestWorkspaceScreenModel(WORKSPACE);
  function Tree(treeProps: Partial<WorkspaceActionsProps>) {
    return (
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <CoreRegistriesProvider registries={core}>
            <WorkspaceProvider workspace={WORKSPACE}>
              <WorkspaceScreenModelProvider model={model}>
                <WorkspaceActions
                  enabled
                  focusedPane={readFocusedPane()}
                  isGitCheckout
                  showWorkspaceSetup={false}
                  openSetupTab={openSetupTab}
                  {...treeProps}
                />
              </WorkspaceScreenModelProvider>
            </WorkspaceProvider>
          </CoreRegistriesProvider>
        </ToastProvider>
      </QueryClientProvider>
    );
  }
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root?.render(<Tree {...props} />));
  return {
    model,
    rerender: (next: Partial<WorkspaceActionsProps>) => act(() => root?.render(<Tree {...next} />)),
  };
}

beforeEach(() => {
  opened.length = 0;
  ensurePanelsRegistered();
  useWorkspaceLayoutStore.setState({
    layoutByWorkspace: {},
    sheetsByWorkspace: {},
    explorerSidebarPaneIdByWorkspace: {},
    focusRestorationByWorkspace: {},
  });
  for (const path of ["a.ts", "b.ts"]) {
    useWorkspaceLayoutStore.getState().openTab({
      workspaceKey: WORKSPACE.key,
      target: { kind: "file", path },
      intent: "new",
      placement: FOCUSED_PANE_PLACEMENT,
    });
  }
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe("WorkspaceActions", () => {
  it("runs an action's command while enabled, and leaves it unhandled once disabled", () => {
    const core = createCoreRegistries();
    const registry = core.actions;
    const view = mount(core);
    expect(registry.canDispatch(SPLIT_RIGHT)).toBe(true);
    expect(paneCount()).toBe(1);

    act(() => {
      registry.dispatch(SPLIT_RIGHT);
    });
    expect(paneCount()).toBe(2);

    view.rerender({ enabled: false });
    expect(registry.canDispatch(SPLIT_RIGHT)).toBe(false);
    expect(registry.dispatch(SPLIT_RIGHT)).toBe(false);
    expect(paneCount()).toBe(2);
  });

  it("offers Show setup only while the workspace has a setup to show", () => {
    const core = createCoreRegistries();
    const registry = core.actions;
    const view = mount(core);
    expect(registry.canDispatch(SHOW_SETUP)).toBe(false);

    view.rerender({ showWorkspaceSetup: true });
    expect(registry.canDispatch(SHOW_SETUP)).toBe(true);
    act(() => {
      registry.dispatch(SHOW_SETUP);
    });
    expect(opened).toEqual(["setup"]);
  });

  it("dispatches against the focused pane of the latest render", () => {
    const core = createCoreRegistries();
    const view = mount(core);
    const [first, second] = readFocusedPane().tabs.map((tab) => tab.descriptor.tabId);
    expect(readFocusedPane().activeTabId).toBe(second);

    act(() => view.model.commands.tabs.reveal(first));
    view.rerender({ focusedPane: readFocusedPane() });
    act(() => {
      core.actions.dispatch(NEXT_TAB);
    });

    // Next from the first tab is the second. A handler holding the render-one pane (second active)
    // would wrap to the first.
    expect(readFocusedPane().activeTabId).toBe(second);
  });

  it("binds after the reveal when mounted behind a switch cover", () => {
    const core = createCoreRegistries();
    let controller: WorkspaceSwitchController | null = null;
    function Probe() {
      controller = useWorkspaceSwitchControllerForTest();
      return null;
    }
    const model = createTestWorkspaceScreenModel(WORKSPACE);
    const render = (mounted: boolean) =>
      act(() =>
        root?.render(
          <QueryClientProvider client={queryClient}>
            <ToastProvider>
              <CoreRegistriesProvider registries={core}>
                <WorkspaceProvider workspace={WORKSPACE}>
                  <WorkspaceScreenModelProvider model={model}>
                    <WorkspaceSwitchProvider overrides={SWITCH_OVERRIDES} bindNavigation={false}>
                      <Probe />
                      {mounted ? (
                        <WorkspaceActions
                          enabled
                          focusedPane={readFocusedPane()}
                          isGitCheckout
                          showWorkspaceSetup={false}
                          openSetupTab={openSetupTab}
                        />
                      ) : null}
                    </WorkspaceSwitchProvider>
                  </WorkspaceScreenModelProvider>
                </WorkspaceProvider>
              </CoreRegistriesProvider>
            </ToastProvider>
          </QueryClientProvider>,
        ),
      );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    render(false);
    act(() => {
      controller?.begin(WORKSPACE, noop);
    });

    render(true);
    expect(core.actions.canDispatch(SPLIT_RIGHT)).toBe(false);

    act(() => controller?.cancel());
    expect(core.actions.canDispatch(SPLIT_RIGHT)).toBe(true);
  });
});
