import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, type ReactNode } from "react";
import { Dimensions, Text } from "react-native";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { HeaderToggleButton } from "@/components/headers/header-toggle-button";
import { ToastProvider } from "@/contexts/toast-context";
import { createCoreRegistries } from "@/core-actions";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { i18n } from "@/i18n/i18next";
import { ensurePanelsRegistered } from "@/panels/register-panels";
import type { WorkspaceCompactHeaderTabs } from "@/screens/workspace/adaptive-workspace-chrome";
import { usePanelStore } from "@/stores/panel-store";
import { VerticalBarSlotHost, type WindowLayout } from "@/window-layout";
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

function draftTarget() {
  return { kind: "draft" as const, draftId: "draft-1" };
}

function noop() {}
const NO_KEYS: [] = [];

const queryClient = new QueryClient();
const core = createCoreRegistries();
const models = new Map(
  [WORKSPACE, NEXT_WORKSPACE].map((ref) => [ref, createTestWorkspaceScreenModel(ref)]),
);
const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);
const initialPanel = usePanelStore.getState();

// Panel presentation only hides window actions on a phone-sized window.
beforeEach(() => setViewport(PHONE));

async function setViewport({ width, height }: typeof PHONE) {
  await page.viewport(width, height);
  await expect.poll(() => Dimensions.get("window")).toMatchObject({ width, height });
}

afterEach(async () => {
  await act(async () => root.render(null));
  usePanelStore.setState(initialPanel, true);
});

/** Mirrors the app: the vertical bar host sits above the workspace providers. */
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
              <VerticalBarSlotHost />
              <Workspace workspace={workspace}>{children}</Workspace>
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
  explorerAction = null as ReactNode,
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
          explorerAction={explorerAction}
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

it("draws navigation at top and workspace capsule [Tabs, Explorer, More] at bottom with More last", async () => {
  await showPanel("showMobileAgent");
  const explorerAction = (
    <HeaderToggleButton
      testID="workspace-explorer-toggle"
      onPress={noop}
      tooltipLabel="Explorer"
      tooltipKeys={NO_KEYS}
      tooltipSide="left"
      accessibilityRole="button"
      accessibilityLabel="Explorer"
    >
      <Text>E</Text>
    </HeaderToggleButton>
  );
  await renderHeader({ paneTabs: PANE_TABS, explorerAction });

  const bar = page.getByTestId("vertical-bar-slot");
  await expect.element(bar.getByTestId("menu-button")).toBeVisible();
  await expect.element(bar.getByTestId("workspace-tab-switcher-trigger")).toBeVisible();
  await expect.element(bar.getByTestId("workspace-explorer-toggle")).toBeVisible();
  await expect.element(bar.getByTestId("workspace-header-menu-trigger")).toBeVisible();

  // Order inside the workspace capsule: Tabs -> Explorer -> More (⋯ last).
  const group = container.querySelector(
    '[data-testid="vertical-bar-group-workspace-actions"]',
  ) as HTMLElement;
  const orderedIds = [...group.querySelectorAll("[data-testid]")].map((el) =>
    el.getAttribute("data-testid"),
  );
  const tabsIdx = orderedIds.indexOf("workspace-tab-switcher-trigger");
  const explorerIdx = orderedIds.indexOf("workspace-explorer-toggle");
  const menuIdx = orderedIds.indexOf("workspace-header-menu-trigger");
  expect(tabsIdx).toBeGreaterThanOrEqual(0);
  expect(explorerIdx).toBeGreaterThan(tabsIdx);
  expect(menuIdx).toBeGreaterThan(explorerIdx);
});

it("updates vertical bar actions on panel changes without rendering the header", async () => {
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
  await setViewport(WIDE);
  await renderHeader({ headerVariant: "full", layout: WIDE_WINDOW });
  await expect.element(menu).toBeVisible();
  const rendersBeforeFocusChange = headerRenders;
  await renderHeader({ headerVariant: "full", layout: WIDE_WINDOW, isFocused: false });
  await expect.element(menu).not.toBeVisible();
  // The counter moves when the header does render, so the equality above measured something.
  expect(headerRenders).toBeGreaterThan(rendersBeforeFocusChange);
});

it("keeps its tab switcher mounted and closed when rebound to another workspace", async () => {
  // A wide window opens the switcher as a popover, which needs no sheet host.
  await setViewport(WIDE);
  await showPanel("showMobileAgent");
  await renderHeader({ paneTabs: PANE_TABS, layout: WIDE_WINDOW });
  const switcherAction = page.getByTestId("workspace-tab-switcher-new-agent");
  const trigger = page.getByTestId("workspace-tab-switcher-trigger");
  await act(async () => (trigger.element() as HTMLElement).click());
  await expect.element(switcherAction).toBeInTheDocument();

  const mounted = trigger.element();

  await renderHeader({ paneTabs: PANE_TABS, layout: WIDE_WINDOW, workspace: NEXT_WORKSPACE });
  await expect.element(switcherAction).not.toBeInTheDocument();
  expect(trigger.element()).toBe(mounted);
});

it("keeps its menu button mounted and closed when rebound to another workspace", async () => {
  await showPanel("showMobileAgent");
  await renderHeader({ paneTabs: PANE_TABS });
  const menu = page.getByTestId("workspace-header-menu-trigger");
  await act(async () => menu.click());
  await expect.element(menu).toHaveAttribute("aria-expanded", "true");

  const mounted = menu.element();

  await renderHeader({ paneTabs: PANE_TABS, workspace: NEXT_WORKSPACE });
  await expect.element(menu).toHaveAttribute("aria-expanded", "false");
  expect(menu.element()).toBe(mounted);
});
