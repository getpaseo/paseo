import { QueryClient } from "@tanstack/react-query";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text } from "react-native";
import { SafeAreaInsetsContext, type EdgeInsets } from "react-native-safe-area-context";
import { UnistylesRuntime } from "react-native-unistyles";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { BackHeader } from "@/components/headers/back-header";
import { CompactHeader } from "@/components/headers/compact-header";
import { HeaderToggleButton } from "@/components/headers/header-toggle-button";
import { MenuHeader } from "@/components/headers/menu-header";
import { FLOATING_CAPSULE_PITCH, FLOATING_CONTROL_SIZE } from "@/components/ui/floating-control";
import {
  createNativePointerCapabilitiesSource,
  PointerCapabilitiesProvider,
  type PointerCapabilitiesSource,
} from "@/hooks/pointer-capabilities";
import { checkoutStatusQueryKey } from "@/git/query-keys";
import { installTestPlugins, type InstalledTestPlugins } from "@/plugins/testing";
import {
  ShellLayoutProvider,
  useCenterChromeLayout,
  ViewportContext,
  type ShellIntent,
  type ViewportSnapshot,
} from "@/shell-layout";
import { ShellBaseProviders } from "@/shell-layout/testing";
import { usePanelStore } from "@/stores/panel-store";
import { useSessionStore } from "@/stores/session-store";
import { WindowChromeProvider, WindowChromeRegion } from "@/utils/desktop-window";
import { VerticalBarSlotHost } from "@/window-layout";
import { TopBandContext, WindowLayoutContext } from "@/window-layout/context";
import { WorkspaceProvider, WorkspaceScreenModelProvider } from "@/workspace/context";
import { workspaceRef } from "@/workspace/ref";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";
import type { WorkspaceHeaderFields } from "./header-fields";
import { WorkspaceHeader } from "./workspace-header";

const noop = () => {};
const TOUCH = createNativePointerCapabilitiesSource();
const POINTER_SNAP = { finePointer: true, touchScreen: false } as const;
const POINTER: PointerCapabilitiesSource = {
  getSnapshot: () => POINTER_SNAP,
  hasTouchPrimaryPointer: () => false,
  subscribe: () => noop,
};
const ZERO_INSETS: EdgeInsets = { top: 0, right: 0, bottom: 0, left: 0 };
const DUO_INSETS: EdgeInsets = { top: 26, right: 0, bottom: 26, left: 0 };
const IPAD_INSETS: EdgeInsets = { top: 24, right: 0, bottom: 20, left: 0 };
const DUO_TOP_BAND = { top: 26, trailingObstruction: { width: 144, height: 56 } };
const WORKSPACE = workspaceRef("srv-t6", "ws-t6");
const WORKSPACE_DIRECTORY = "/tmp/paseo-t6";
const FIELDS: WorkspaceHeaderFields = {
  isLoading: false,
  title: "Fix cursor pagination ordering",
  subtitle: "paseo",
  isSubtitleDistinct: true,
  isGitCheckout: false,
  currentBranchName: "feat/wide-touch",
};
const EXPLORER_BTN = (
  <HeaderToggleButton
    testID="workspace-explorer-toggle"
    onPress={noop}
    tooltipLabel="Toggle Explorer"
    tooltipKeys={[]}
    tooltipSide="left"
    accessibilityRole="button"
    accessibilityLabel="Toggle Explorer"
  >
    <Text>E</Text>
  </HeaderToggleButton>
);
const HEADER_NODE = (
  <WorkspaceHeader
    fields={FIELDS}
    activeTab={null}
    liveTerminalIds={[]}
    explorerAction={EXPLORER_BTN}
    showWorkspaceSetup={false}
    onOpenSetupTab={noop}
  />
);

let root: Root;
let host: HTMLDivElement;
let queryClient: QueryClient;
let installedPlugins: InstalledTestPlugins | null = null;
const initialPanel = usePanelStore.getState();
const initialSessions = useSessionStore.getState();

const THREE_HEADER_BUTTONS_BUNDLE = `(function() {
  return { default: function(plugin) {
    for (const [id, title] of [["preview", "Preview App"], ["deploy", "Deploy Logs"], ["db", "Database UI"]]) {
      plugin.addHeaderButton({
        id,
        workspaceId: "${WORKSPACE.workspaceId}",
        button: { title, icon: "Inbox", behavior: { kind: "action", onPress: function() {} } },
      });
    }
    return function() {};
  }};
})`;

function CenterChromeHeightProbe() {
  const { headerHeight } = useCenterChromeLayout();
  return <Text testID="solved-header-height">{headerHeight}</Text>;
}

function makeViewport(
  width: number,
  height: number,
  safeArea: EdgeInsets,
  topBand: ViewportSnapshot["topBand"] = null,
): ViewportSnapshot {
  const windowLayout = {
    bounds: { x: 0, y: 0, width, height },
    verticalBarEdge: "none" as const,
    verticalBar: null,
    divisions: [],
  };
  return {
    width,
    height,
    safeArea,
    topBand,
    divisions: [],
    verticalBarEdge: "none",
    verticalBar: null,
    occlusions: [],
    fontScale: 1,
    windowLayout,
  };
}

function makeIntent(overrides: Partial<ShellIntent> = {}): ShellIntent {
  return {
    chromeEnabled: true,
    focusMode: false,
    leadingWantedDocked: false,
    leadingPreferredWidth: 320,
    trailingWantedOpen: false,
    trailingPreferredWidth: 320,
    trailingMinWidth: 240,
    centerMinWidth: 0,
    activeOverlay: "none",
    floatingHeaderEligible: false,
    hasTopLeftWindowControls: false,
    ...overrides,
  };
}

function WorkspaceShell({ intent, children }: { intent: ShellIntent; children: ReactNode }) {
  const model = createTestWorkspaceScreenModel(WORKSPACE);
  return (
    <ShellLayoutProvider intent={intent} reconcileOverlayStore={false}>
      <CenterChromeHeightProbe />
      <VerticalBarSlotHost />
      <WorkspaceProvider workspace={WORKSPACE}>
        <WorkspaceScreenModelProvider model={model}>
          <WindowChromeRegion corners="both">{children}</WindowChromeRegion>
        </WorkspaceScreenModelProvider>
      </WorkspaceProvider>
    </ShellLayoutProvider>
  );
}

function ViewportContexts({
  viewport,
  children,
}: {
  viewport: ViewportSnapshot;
  children: ReactNode;
}) {
  return (
    <SafeAreaInsetsContext.Provider value={viewport.safeArea}>
      <ViewportContext.Provider value={viewport}>
        <WindowLayoutContext.Provider value={viewport.windowLayout ?? null}>
          <TopBandContext.Provider value={viewport.topBand}>
            <WindowChromeProvider>{children}</WindowChromeProvider>
          </TopBandContext.Provider>
        </WindowLayoutContext.Provider>
      </ViewportContext.Provider>
    </SafeAreaInsetsContext.Provider>
  );
}

function renderInShell(
  viewport: ViewportSnapshot,
  intent: ShellIntent,
  pointer: PointerCapabilitiesSource,
  children: ReactNode,
  width = viewport.width,
) {
  host.style.cssText = `position:fixed;top:0;left:0;width:${width}px;height:${viewport.height}px;`;
  act(() =>
    root.render(
      <ShellBaseProviders queryClient={queryClient}>
        <PointerCapabilitiesProvider value={pointer}>
          <ViewportContexts viewport={viewport}>
            <WorkspaceShell intent={intent}>{children}</WorkspaceShell>
          </ViewportContexts>
        </PointerCapabilitiesProvider>
      </ShellBaseProviders>,
    ),
  );
}

const byId = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const box = (id: string) => {
  const r = byId(id)!.getBoundingClientRect();
  return {
    left: Math.round(r.left),
    right: Math.round(r.right),
    bottom: Math.round(r.bottom),
    width: Math.round(r.width),
    height: Math.round(r.height),
    cx: r.left + r.width / 2,
  };
};

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  UnistylesRuntime.setTheme("light");
  usePanelStore.setState(initialPanel, true);
  useSessionStore.setState(initialSessions, true);
  useSessionStore.setState((state) => ({
    ...state,
    sessions: {
      ...state.sessions,
      [WORKSPACE.serverId]: {
        ...state.sessions[WORKSPACE.serverId],
        workspaces: new Map([
          [
            WORKSPACE.workspaceId,
            {
              id: WORKSPACE.workspaceId,
              name: "Fix cursor pagination ordering",
              projectId: "proj-1",
              workspaceDirectory: WORKSPACE_DIRECTORY,
              scripts: [
                { name: "dev", command: "npm run dev", type: "service", status: "stopped" },
              ],
            },
          ],
        ]),
      } as never,
    },
  }));
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  installedPlugins?.clear();
  installedPlugins = null;
  act(() => root.unmount());
  host.remove();
  queryClient.clear();
  usePanelStore.setState(initialPanel, true);
  useSessionStore.setState(initialSessions, true);
  UnistylesRuntime.setTheme("light");
  vi.unstubAllGlobals();
});

describe("Wide touch top rows and workspace accessory collapse", () => {
  it("renders 48pt pills, flush x=525 trailing capsule, no hairline, 84pt solved+rendered clearance, and folded accessories on unfolded Duo portrait", async () => {
    const vp = makeViewport(669, 951, DUO_INSETS, DUO_TOP_BAND);
    // Omit touchPrimaryPointer (as production intents do) so ShellLayoutProvider derives it from pointer capabilities.
    renderInShell(vp, makeIntent(), TOUCH, HEADER_NODE);

    expect(Number(byId("solved-header-height")!.textContent)).toBe(84);
    expect(box("composer-dock-header").height).toBe(84);
    expect(getComputedStyle(byId("screen-header-row")!).borderBottomWidth).toBe("0px");
    expect(box("header-sidebar-pill")).toMatchObject({
      left: 16,
      right: 64,
      height: FLOATING_CONTROL_SIZE,
    });
    expect(box("workspace-header-trailing-capsule")).toMatchObject({
      left: 437,
      right: 525,
      height: FLOATING_CONTROL_SIZE,
    });

    const explorer = box("workspace-explorer-toggle");
    const menu = box("workspace-header-menu-trigger");
    expect(Math.round(menu.cx - explorer.cx)).toBe(FLOATING_CAPSULE_PITCH);
    expect(menu.left).toBeGreaterThan(explorer.left);

    expect(byId("workspace-header-accessories")).toBeNull();
    await act(async () => byId("workspace-header-menu-trigger")!.click());
    expect(document.querySelector('[data-testid="workspace-header-menu"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="workspace-header-scripts"]')).not.toBeNull();
  });

  it("folds scripts but no Git actions into the workspace menu of a dirty checkout", async () => {
    queryClient.setQueryData(checkoutStatusQueryKey(WORKSPACE.serverId, WORKSPACE_DIRECTORY), {
      requestId: "status-1",
      cwd: WORKSPACE_DIRECTORY,
      isGit: true,
      isDirty: true,
      hasRemote: false,
      repoRoot: WORKSPACE_DIRECTORY,
      currentBranch: "feat/wide-touch",
      baseRef: "main",
      remoteUrl: null,
      error: null,
    });
    renderInShell(
      makeViewport(669, 951, DUO_INSETS, DUO_TOP_BAND),
      makeIntent(),
      TOUCH,
      HEADER_NODE,
    );
    await act(async () => byId("workspace-header-menu-trigger")!.click());

    const menu = page.getByTestId("workspace-header-menu");
    await expect.element(menu.getByTestId("workspace-header-scripts")).toBeVisible();
    await expect.element(menu.getByText("Commit")).not.toBeInTheDocument();
  });

  it("keeps 32pt accessories inline on iPad landscape (890pt) and portrait (514pt), and folds multi-plugin rows so title keeps >= 140pt", async () => {
    const dockedIntent = makeIntent({ leadingWantedDocked: true });
    renderInShell(makeViewport(1210, 834, IPAD_INSETS), dockedIntent, TOUCH, HEADER_NODE, 890);
    expect(Number(byId("solved-header-height")!.textContent)).toBe(82);
    expect(box("composer-dock-header").height).toBe(82);
    expect(byId("header-sidebar-pill")).toBeNull();
    expect(byId("workspace-header-accessories")).not.toBeNull();
    expect(box("workspace-header-trailing-capsule").right).toBe(890 - 16);

    renderInShell(makeViewport(834, 1210, IPAD_INSETS), dockedIntent, TOUCH, HEADER_NODE, 514);
    expect(byId("header-sidebar-pill")).toBeNull();
    expect(byId("workspace-header-accessories")).not.toBeNull();
    expect(byId("workspace-header-trailing-capsule")).not.toBeNull();
    expect(box("workspace-header-title").width).toBeGreaterThanOrEqual(140);

    // 3 workspace plugin header buttons on a 650pt center (window >= 1100pt) fold into ⋯ instead of squeezing the title below 140pt.
    await page.viewport(1100, 834);
    installedPlugins = installTestPlugins(
      [{ id: "multi-header-buttons", clientBundle: THREE_HEADER_BUTTONS_BUNDLE }],
      WORKSPACE.serverId,
    );
    renderInShell(
      makeViewport(1100, 834, IPAD_INSETS),
      makeIntent({ leadingWantedDocked: true, leadingPreferredWidth: 450 }),
      TOUCH,
      HEADER_NODE,
      650,
    );
    expect(byId("workspace-header-accessories")).toBeNull();
    expect(box("workspace-header-title").width).toBeGreaterThanOrEqual(140);
  });

  it("renders BackHeader 48pt pill and omits empty CompactHeader nav pill on unfolded portrait with docked sidebar", () => {
    renderInShell(
      makeViewport(834, 1210, IPAD_INSETS),
      makeIntent(),
      TOUCH,
      <BackHeader title="Host details" onBack={noop} />,
    );
    expect(box("header-back-pill")).toMatchObject({ width: 48, height: 48 });
    expect(getComputedStyle(byId("screen-header-row")!).borderBottomWidth).toBe("0px");

    renderInShell(
      makeViewport(669, 951, DUO_INSETS, DUO_TOP_BAND),
      makeIntent({ leadingWantedDocked: true, leadingPreferredWidth: 269 }),
      TOUCH,
      <CompactHeader
        navigation="menu"
        title="Sidebar row alignment"
        testID="wide-compact-header"
        barGroups={[
          {
            id: "actions",
            chrome: "capsule",
            triggers: [{ id: "explorer", overflow: "never", node: EXPLORER_BTN }],
          },
        ]}
      />,
      400,
    );
    expect(byId("compact-header-navigation")).toBeNull();
    expect(box("wide-compact-header").height).toBe(84);
    expect(box("compact-header-bar-group-actions").right).toBe(400 - 144);
  });

  it("preserves pointer desktop bare icons, 36pt solved+rendered header, hairline, ⋯ after title, and menu toggle alignment", () => {
    renderInShell(makeViewport(1280, 800, ZERO_INSETS), makeIntent(), POINTER, HEADER_NODE, 514);
    expect(Number(byId("solved-header-height")!.textContent)).toBe(36);
    expect(box("composer-dock-header").height).toBe(36);
    expect(getComputedStyle(byId("screen-header-row")!).borderBottomWidth).toBe("1px");
    expect(byId("header-sidebar-pill")).toBeNull();
    expect(byId("workspace-header-trailing-capsule")).toBeNull();
    expect(box("workspace-header-menu-trigger").left).toBeLessThan(
      box("workspace-explorer-toggle").left,
    );
    const workspaceToggleLeft = box("menu-button").left;

    renderInShell(
      makeViewport(1280, 800, ZERO_INSETS),
      makeIntent(),
      POINTER,
      <MenuHeader title="Plugins" />,
      514,
    );
    expect(box("menu-button").left).toBe(workspaceToggleLeft);
  });
});
