import { createSwitchDriver } from "@/test/workspace-switch";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Dimensions } from "react-native";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import { ToastProvider } from "@/contexts/toast-context";
import { createCoreRegistries } from "@/core-actions";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { MobilePanelsProvider } from "@/mobile-panels/provider";
import { ensurePanelsRegistered } from "@/panels/register-panels";
import { ShellLayoutProvider } from "@/shell-layout/provider";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { usePanelStore } from "@/stores/panel-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { WorkspaceProvider, WorkspaceScreenModelProvider } from "@/workspace/context";
import { workspaceRef } from "@/workspace/ref";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";
import { openExplorerSidebarView } from "@/workspace-tabs/explorer-sidebar";
import { NewTabLauncherProvider, type NewTabLauncher } from "@/workspace-tabs/launcher";
import { useWorkspaceLayoutTabs } from "../workspace-selectors";
import { useWorkspaceExplorerControls, WorkspaceExplorer } from "./index";
import { makeShellIntent } from "./testing";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const WORKSPACE = workspaceRef("srv-explorer", "ws-explorer");

const INTENT = makeShellIntent();

const MODEL = createTestWorkspaceScreenModel(WORKSPACE);
const LAUNCHER: NewTabLauncher = {
  showChanges: false,
  showPullRequest: false,
  showBrowser: false,
  terminalDisabled: false,
  launch: MODEL.commands.create.launch,
};
const queryClient = new QueryClient();
const core = createCoreRegistries();

let root: Root | null = null;
let container: HTMLDivElement | null = null;

/** What the app provides around any screen. */
function AppProviders({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <CoreRegistriesProvider registries={core}>
          <ViewportProvider>
            <ShellLayoutProvider intent={INTENT} reconcileOverlayStore={false}>
              <MobilePanelsProvider>{children}</MobilePanelsProvider>
            </ShellLayoutProvider>
          </ViewportProvider>
        </CoreRegistriesProvider>
      </ToastProvider>
    </QueryClientProvider>
  );
}

/** What the workspace screen and its shell provide around the Explorer. */
function WorkspaceProviders({ children }: { children: ReactNode }) {
  return (
    <WorkspaceProvider workspace={WORKSPACE}>
      <WorkspaceScreenModelProvider model={MODEL}>
        <NewTabLauncherProvider value={LAUNCHER}>{children}</NewTabLauncherProvider>
      </WorkspaceScreenModelProvider>
    </WorkspaceProvider>
  );
}

/** The Explorer on the inputs the shell gives it. */
function ShellExplorer() {
  const layoutTabs = useWorkspaceLayoutTabs(WORKSPACE.key);
  const { dockAction } = useWorkspaceExplorerControls();
  return (
    <WorkspaceExplorer
      isFocused
      isPaneFocused
      paneFocusSuspended={false}
      layoutTabs={layoutTabs}
      headerAction={dockAction}
    />
  );
}

async function mountExplorer() {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <AppProviders>
        <WorkspaceProviders>
          <ShellExplorer />
        </WorkspaceProviders>
      </AppProviders>,
    );
  });
}

function dock(): Element | null {
  return document.querySelector('[data-testid="workspace-explorer-sidebar"]');
}

function filesTab(): Element | null {
  return dock()?.querySelector('[data-testid="workspace-tab-files"]') ?? null;
}

async function resize(width: number) {
  await page.viewport(width, 600);
  await expect.poll(() => Dimensions.get("window").width).toBe(width);
}

beforeEach(async () => {
  ensurePanelsRegistered();
  useWorkspaceLayoutStore.setState({
    layoutByWorkspace: {},
    sheetsByWorkspace: {},
    explorerSidebarPaneIdByWorkspace: {},
    focusRestorationByWorkspace: {},
  });
  await resize(900);
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  usePanelStore.getState().showMobileAgent();
});

describe("WorkspaceExplorer", () => {
  it("renders nothing until the workspace has an Explorer pane, then docks its tabs", async () => {
    await mountExplorer();
    expect(dock()).toBeNull();

    await act(async () => {
      openExplorerSidebarView({ isCompact: false, workspaceKey: WORKSPACE.key, view: "files" });
    });

    await expect.poll(filesTab).not.toBeNull();
  });

  it("closes the compact Explorer from the control in its own header", async () => {
    await resize(390);
    openExplorerSidebarView({ isCompact: true, workspaceKey: WORKSPACE.key, view: "files" });
    await mountExplorer();
    const close = document.querySelector<HTMLElement>('[data-testid="workspace-explorer-toggle"]');
    expect(close).not.toBeNull();

    await act(async () => {
      close?.click();
    });

    expect(usePanelStore.getState().mobilePanel.target).toBe("agent");
  });
});

async function mountDuringSwitch(isCompact: boolean) {
  if (isCompact) await resize(390);
  openExplorerSidebarView({ isCompact, workspaceKey: WORKSPACE.key, view: "files" });
  usePanelStore.getState().showMobileAgent();
  const driver = createSwitchDriver(WORKSPACE);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const render = (children?: ReactNode) =>
    act(async () => {
      root?.render(
        <AppProviders>
          <driver.Provider>
            <WorkspaceProviders>{children}</WorkspaceProviders>
          </driver.Provider>
        </AppProviders>,
      );
    });
  await render();
  await driver.begin();
  await render(<ShellExplorer />);
  return driver;
}

it("mounts the wide dock immediately during a switch", async () => {
  const driver = await mountDuringSwitch(false);
  expect(filesTab()).not.toBeNull();
  await driver.cancel();
});

it("mounts the compact drawer on request before the switch settles", async () => {
  const driver = await mountDuringSwitch(true);
  expect(dock()).toBeNull();
  await act(async () => {
    openExplorerSidebarView({ isCompact: true, workspaceKey: WORKSPACE.key, view: "files" });
  });
  expect(filesTab()).not.toBeNull();
  await driver.cancel();
});

it("waits for the chat to appear before mounting the destination's closed Explorer", async () => {
  const driver = await mountDuringSwitch(true);
  expect(dock()).toBeNull();
  await driver.reveal();
  await expect.poll(filesTab).not.toBeNull();
});
