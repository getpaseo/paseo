import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { ToastProvider } from "@/contexts/toast-context";
import { createCoreRegistries } from "@/core-actions";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { i18n } from "@/i18n/i18next";
import {
  useWorkspaceSwitchControllerForTest,
  WorkspaceSwitchProvider,
} from "@/mobile-panels/switch-cover";
import type { WorkspaceSwitchController } from "@/mobile-panels/workspace-switch";
import { ensurePanelsRegistered } from "@/panels/register-panels";
import type { WorkspaceCompactHeaderTabs } from "@/screens/workspace/adaptive-workspace-chrome";
import { usePanelStore } from "@/stores/panel-store";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { seedSessionWorkspaces } from "@/test/seed-session";
import { WindowLayoutActionsHost, type WindowLayout } from "@/window-layout";
import { WindowLayoutContext } from "@/window-layout/context";
import { WorkspaceProvider, WorkspaceScreenModelProvider } from "@/workspace/context";
import { workspaceRef, type WorkspaceRef } from "@/workspace/ref";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";
import type { WorkspaceHeaderFields } from "./header-fields";
import { WorkspaceCompactHeader } from ".";

void i18n;
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const WORKSPACE = workspaceRef("srv-header", "ws-header");
const NEXT_WORKSPACE = workspaceRef("srv-header", "ws-next");
let headerRenders = 0;
const FIELDS: WorkspaceHeaderFields = {
  isLoading: false,
  // The header reads its title on every render, so this counts the header's own renders.
  get title() {
    headerRenders++;
    return "Fix login";
  },
  subtitle: "Project",
  isSubtitleDistinct: true,
  isGitCheckout: false,
  currentBranchName: null,
};
const PANE_TABS: WorkspaceCompactHeaderTabs = {
  tabs: [{ key: "draft-1", tabId: "draft-1", kind: "draft", target: draftTarget() }],
  activeTabKey: "draft-1",
  actions: { closeAbove: noop, closeBelow: noop, closeOthers: noop },
};
const NO_TERMINAL_IDS: string[] = [];
const PHONE = { width: 390, height: 844 };
const WIDE = { width: 1280, height: 800 };

/** A window with a trailing bar. Its bounds have to match the viewport, or it reads as stale. */
function windowWithBar(size: typeof PHONE): WindowLayout {
  return {
    bounds: { x: 0, y: 0, ...size },
    verticalBarEdge: "trailing",
    verticalBar: { x: 20, y: 20, width: 44, height: 400 },
    divisions: [],
  };
}
const PHONE_WINDOW = windowWithBar(PHONE);
const WIDE_WINDOW = windowWithBar(WIDE);

function nextWorkspaceDescriptor(): WorkspaceDescriptor {
  return {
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
}

function draftTarget() {
  return { kind: "draft" as const, draftId: "draft-1" };
}

function noop() {}

const queryClient = new QueryClient();
const core = createCoreRegistries();
const models = new Map(
  [WORKSPACE, NEXT_WORKSPACE].map((ref) => [ref, createTestWorkspaceScreenModel(ref)]),
);
const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);
const initialPanel = usePanelStore.getState();
const SWITCH_OVERRIDES = { prepare: () => noop, exists: () => true, navigate: noop };
let switchController: WorkspaceSwitchController | null = null;

function CaptureSwitchController() {
  switchController = useWorkspaceSwitchControllerForTest();
  return null;
}

// Panel presentation only hides window actions on a phone-sized window.
beforeEach(() => page.viewport(PHONE.width, PHONE.height));

afterEach(async () => {
  await act(async () => root.render(null));
  usePanelStore.setState(initialPanel, true);
});

/** Mirrors the app: the window action host sits above the workspace providers. */
function App({
  layout,
  workspace,
  children,
}: {
  layout: WindowLayout;
  workspace: WorkspaceRef;
  children: ReactNode;
}) {
  return (
    <QueryClientProvider client={queryClient}>
      <CoreRegistriesProvider registries={core}>
        <ToastProvider>
          <PortalProvider>
            <WindowLayoutContext.Provider value={layout}>
              <WorkspaceSwitchProvider bindNavigation={false} overrides={SWITCH_OVERRIDES}>
                <CaptureSwitchController />
                <WindowLayoutActionsHost />
                <Workspace workspace={workspace}>{children}</Workspace>
              </WorkspaceSwitchProvider>
            </WindowLayoutContext.Provider>
          </PortalProvider>
        </ToastProvider>
      </CoreRegistriesProvider>
    </QueryClientProvider>
  );
}

function Workspace({ workspace, children }: { workspace: WorkspaceRef; children: ReactNode }) {
  return (
    <WorkspaceProvider workspace={workspace}>
      <WorkspaceScreenModelProvider model={models.get(workspace)!}>
        {children}
      </WorkspaceScreenModelProvider>
    </WorkspaceProvider>
  );
}

async function renderHeader({
  isFocused = true,
  headerVariant = "compact" as "compact" | "full",
  paneTabs = null as WorkspaceCompactHeaderTabs | null,
  layout = PHONE_WINDOW,
  workspace = WORKSPACE,
} = {}) {
  ensurePanelsRegistered();
  await act(async () =>
    root.render(
      <App layout={layout} workspace={workspace}>
        <WorkspaceCompactHeader
          headerVariant={headerVariant}
          isFocused={isFocused}
          fields={FIELDS}
          paneTabs={paneTabs}
          liveTerminalIds={NO_TERMINAL_IDS}
          createTerminalDisabled={false}
          explorerAction={null}
          inDesktopTitlebar={false}
          showWorkspaceSetup={false}
          onOpenSetupTab={noop}
          onReloadAgent={noop}
        />
      </App>,
    ),
  );
}

type PanelCommand = "showMobileAgent" | "showMobileAgentList" | "showMobileFileExplorer";

async function showPanel(command: PanelCommand) {
  await act(async () => usePanelStore.getState()[command]());
}

it("draws the tab switcher in the window bar, outside the workspace providers", async () => {
  await showPanel("showMobileAgent");
  await renderHeader({ paneTabs: PANE_TABS });

  const bar = page.getByTestId("workspace-vertical-actions");
  await expect.element(bar.getByTestId("workspace-tab-switcher-trigger")).toBeVisible();
});

it("updates window actions on panel changes without rendering the header", async () => {
  const menu = page.getByTestId("workspace-header-menu-trigger");
  await showPanel("showMobileAgent");
  await renderHeader({ headerVariant: "full" });
  await expect.element(menu).toBeVisible();
  const rendersBeforePanelChanges = headerRenders;
  await showPanel("showMobileAgentList");
  await expect.element(menu).not.toBeVisible();
  await showPanel("showMobileAgent");
  await expect.element(menu).toBeVisible();
  await showPanel("showMobileFileExplorer");
  await expect.element(menu).not.toBeVisible();
  expect(headerRenders).toBe(rendersBeforePanelChanges);

  // A wide window draws the actions whichever panel the phone layout last had open.
  await page.viewport(WIDE.width, WIDE.height);
  await renderHeader({ headerVariant: "full", layout: WIDE_WINDOW });
  await expect.element(menu).toBeVisible();
  const rendersBeforeFocusChange = headerRenders;
  await renderHeader({ headerVariant: "full", layout: WIDE_WINDOW, isFocused: false });
  await expect.element(menu).not.toBeVisible();
  // The counter moves when the header does render, so the equality above measured something.
  expect(headerRenders).toBeGreaterThan(rendersBeforeFocusChange);
});

it("closes its tab switcher when rebound to another workspace", async () => {
  // A wide window opens the switcher as a popover, which needs no sheet host.
  await page.viewport(WIDE.width, WIDE.height);
  await showPanel("showMobileAgent");
  await renderHeader({ paneTabs: PANE_TABS, layout: WIDE_WINDOW });
  const switcherAction = page.getByTestId("workspace-tab-switcher-new-agent");
  // The harness has no app layout, so the header overlaps the window bar: click the node.
  const trigger = page.getByTestId("workspace-tab-switcher-trigger");
  await act(async () => (trigger.element() as HTMLElement).click());
  await expect.element(switcherAction).toBeInTheDocument();

  await renderHeader({ paneTabs: PANE_TABS, layout: WIDE_WINDOW, workspace: NEXT_WORKSPACE });
  await expect.element(switcherAction).not.toBeInTheDocument();
});

it("closes its menu when rebound to another workspace", async () => {
  await showPanel("showMobileAgent");
  await renderHeader({ paneTabs: PANE_TABS });
  const menu = page.getByTestId("workspace-header-menu-trigger");
  await act(async () => menu.click());
  await expect.element(menu).toHaveAttribute("aria-expanded", "true");

  await renderHeader({ paneTabs: PANE_TABS, workspace: NEXT_WORKSPACE });
  await expect.element(menu).toHaveAttribute("aria-expanded", "false");
});

it("names the workspace a switch is heading to before the screen gets there", async () => {
  useSessionStore.getState().initializeSession(NEXT_WORKSPACE.serverId, null as never, 1);
  seedSessionWorkspaces(
    NEXT_WORKSPACE.serverId,
    new Map([[NEXT_WORKSPACE.workspaceId, nextWorkspaceDescriptor()]]),
  );
  const title = page.getByTestId("workspace-header-title");
  await showPanel("showMobileAgent");
  await renderHeader();
  await expect.element(title).toHaveTextContent("Fix login");

  // The route and this screen's workspace have not changed yet: the drawer is still closing.
  await act(async () => {
    switchController!.begin(NEXT_WORKSPACE, () => 1);
  });
  await expect.element(title).toHaveTextContent("Next workspace");
  await expect.element(page.getByText("Next project")).toBeVisible();

  await act(async () => switchController!.cancel());
  await expect.element(title).toHaveTextContent("Fix login");

  // Once the screen is rebound, the header says what that screen reads for itself.
  await act(async () => {
    switchController!.begin(NEXT_WORKSPACE, () => 2);
  });
  await renderHeader({ workspace: NEXT_WORKSPACE });
  await expect.element(title).toHaveTextContent("Fix login");
  await act(async () => switchController!.cancel());
});
