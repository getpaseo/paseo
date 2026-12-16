import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SettledPanelContext, createSettledPanelStore } from "@/mobile-panels/settled-panel";
import {
  useWorkspaceSwitchControllerForTest,
  WorkspaceSwitchProvider,
} from "@/mobile-panels/switch-cover";
import type { WorkspaceSwitchController } from "@/mobile-panels/workspace-switch";
import { DEFAULT_PANE_ID, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { workspaceRef, type WorkspaceRef } from "@/workspace/ref";
import { useWorkspaceScreenModels, type WorkspaceScreenModels } from "@/workspace/screen-model";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const WORKSPACE_A = workspaceRef("srv-switch", "ws-a");
const WORKSPACE_B = workspaceRef("srv-switch", "ws-b");
const SWITCH_OVERRIDES = {
  prepare: () => () => {},
  exists: () => true,
  navigate: () => {},
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function resetLayoutStore() {
  useWorkspaceLayoutStore.setState({
    layoutMode: "split-panes",
    layoutByWorkspace: {},
    sheetsByWorkspace: {},
    explorerSidebarPaneIdByWorkspace: {},
    focusRestorationByWorkspace: {},
  });
}

beforeEach(() => {
  resetLayoutStore();
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  resetLayoutStore();
});

function mountDeckHarness(initialActive: WorkspaceRef) {
  const settledStore = createSettledPanelStore({ target: "agent", revision: 0 });
  let controller: WorkspaceSwitchController | null = null;
  let models: WorkspaceScreenModels | null = null;
  let setActiveWorkspace!: (next: WorkspaceRef) => void;
  let revision = 0;

  function Harness() {
    const [active, setActive] = useState<WorkspaceRef>(initialActive);
    setActiveWorkspace = setActive;
    controller = useWorkspaceSwitchControllerForTest();
    models = useWorkspaceScreenModels(active);
    return null;
  }

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <SettledPanelContext.Provider value={settledStore}>
        <WorkspaceSwitchProvider bindNavigation={false} overrides={SWITCH_OVERRIDES}>
          <Harness />
        </WorkspaceSwitchProvider>
      </SettledPanelContext.Provider>,
    );
  });

  function beginOpeningSwitch(target: WorkspaceRef) {
    if (!controller) {
      throw new Error("Expected WorkspaceSwitchController");
    }
    const nextRevision = ++revision;
    act(() => {
      controller?.begin(
        { serverId: target.serverId, workspaceId: target.workspaceId },
        () => nextRevision,
      );
      settledStore.setState({ target: "agent", revision: nextRevision });
    });
    expect(controller.getSnapshot()?.stage).toBe("opening");
    expect(controller.getOpeningDestination(target.serverId, target.workspaceId)).not.toBeNull();
  }

  return {
    getController() {
      if (!controller) {
        throw new Error("Expected WorkspaceSwitchController");
      }
      return controller;
    },
    getModels() {
      if (!models) {
        throw new Error("Expected WorkspaceScreenModels");
      }
      return models;
    },
    setActive(next: WorkspaceRef) {
      act(() => setActiveWorkspace(next));
    },
    beginOpeningSwitch,
  };
}

describe("WorkspaceScreenModel switch-cover relinquish", () => {
  it("relinquishes an opening switch cover on active workspace tab commands and ignores inactive retained workspaces", async () => {
    const harness = mountDeckHarness(WORKSPACE_B);
    const controller = harness.getController();
    const models = harness.getModels();
    const modelA = models.get(WORKSPACE_A);
    const modelB = models.get(WORKSPACE_B);

    const aTab1 = modelA.commands.tabs.open({ kind: "file", path: "a-1.ts" })!;
    const aTab2 = modelA.commands.tabs.open({ kind: "file", path: "a-2.ts" })!;
    const bTab1 = modelB.commands.tabs.open({ kind: "file", path: "b-1.ts" })!;
    const bTab2 = modelB.commands.tabs.open({ kind: "file", path: "b-2.ts" })!;

    // Start an opening switch cover for the active workspace (B).
    harness.beginOpeningSwitch(WORKSPACE_B);

    // Every user-action tab command on the INACTIVE retained workspace (A) leaves B's cover intact.
    act(() => {
      modelA.commands.tabs.selectInPane(DEFAULT_PANE_ID, aTab1);
      modelA.commands.tabs.openNewTab();
      modelA.commands.tabs.reveal(aTab2);
    });
    await act(async () => {
      await modelA.commands.tabs.close(aTab2);
    });
    expect(controller.getSnapshot()?.stage).toBe("opening");
    expect(
      controller.getOpeningDestination(WORKSPACE_B.serverId, WORKSPACE_B.workspaceId),
    ).not.toBeNull();
    expect(controller.getPresentation()).toEqual({ mask: true, indicator: true });

    // 1. selectInPane on the active workspace relinquishes the opening switch cover.
    act(() => {
      modelB.commands.tabs.selectInPane(DEFAULT_PANE_ID, bTab1);
    });
    expect(controller.getSnapshot()).toBeNull();
    expect(controller.getPresentation()).toEqual({ mask: false, indicator: false });

    // 2. openNewTab on the active workspace relinquishes the opening switch cover.
    harness.beginOpeningSwitch(WORKSPACE_B);
    act(() => {
      modelB.commands.tabs.openNewTab();
    });
    expect(controller.getSnapshot()).toBeNull();
    expect(controller.getPresentation()).toEqual({ mask: false, indicator: false });

    // 3. reveal on the active workspace relinquishes the opening switch cover.
    harness.beginOpeningSwitch(WORKSPACE_B);
    act(() => {
      modelB.commands.tabs.reveal(bTab2);
    });
    expect(controller.getSnapshot()).toBeNull();
    expect(controller.getPresentation()).toEqual({ mask: false, indicator: false });

    // 4. close on the active workspace relinquishes the opening switch cover.
    harness.beginOpeningSwitch(WORKSPACE_B);
    await act(async () => {
      await modelB.commands.tabs.close(bTab2);
    });
    expect(controller.getSnapshot()).toBeNull();
    expect(controller.getPresentation()).toEqual({ mask: false, indicator: false });

    // Switching active selection to the previously inactive retained model A enables relinquish on A.
    harness.setActive(WORKSPACE_A);
    expect(models.get(WORKSPACE_A)).toBe(modelA);
    harness.beginOpeningSwitch(WORKSPACE_A);
    act(() => {
      modelA.commands.tabs.reveal(aTab1);
    });
    expect(controller.getSnapshot()).toBeNull();
    expect(controller.getPresentation()).toEqual({ mask: false, indicator: false });
  });
});
