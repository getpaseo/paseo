import React, {
  act,
  memo,
  Profiler,
  useCallback,
  useState,
  useSyncExternalStore,
  type PropsWithChildren,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PortalProvider } from "@gorhom/portal";
import { I18nextProvider } from "react-i18next";
import { Text, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";

const testRouter = vi.hoisted(() => {
  let pathname = "/";
  let params: Record<string, string> = {};
  const listeners = new Set<() => void>();
  return {
    getPathname: () => pathname,
    getParams: () => params,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setRoute: (nextPathname: string, nextParams: Record<string, string> = {}) => {
      pathname = nextPathname;
      params = nextParams;
      for (const listener of listeners) listener();
    },
  };
});

vi.mock("expo-router", async (importActual) => {
  const actual = await importActual<typeof import("expo-router")>();
  return {
    ...actual,
    usePathname: () =>
      useSyncExternalStore(testRouter.subscribe, testRouter.getPathname, testRouter.getPathname),
    useLocalSearchParams: () =>
      useSyncExternalStore(testRouter.subscribe, testRouter.getParams, testRouter.getParams),
  };
});
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { LoadingState } from "@/components/ui/loading-state";
import { CoreActionsProvider } from "@/core-actions";
import {
  SidebarModelProvider,
  SidebarWorkspaceList,
  SidebarWorkspaceSwitchProvider,
} from "@/components/sidebar/workspaces";
import { ToastProvider } from "@/contexts/toast-context";
import { defaultHostAppearance } from "@/hosts/appearance";
import { i18n } from "@/i18n/i18next";
import {
  SwitchDestinationProvider,
  useSwitchDestinationReport,
  useWorkspaceSwitchControllerForTest,
  useWorkspaceSwitchDestination,
  WorkspaceSwitchBodyMask,
  WorkspaceSwitchDeck,
  WorkspaceSwitchProvider,
  type FirstContent,
} from "@/mobile-panels/switch-cover";
import {
  createWorkspaceSwitch,
  createWorkspaceSwitchCommand,
  type SwitchPresentation,
  type WorkspaceSwitchCommand,
} from "@/mobile-panels/workspace-switch";
import { SettledPanelContext, createSettledPanelStore } from "@/mobile-panels/settled-panel";
import { AgentPanelContent, type ConversationSurface } from "@/panels/agent-panel";
import { getHostRuntimeStore, type HostRuntimeController } from "@/runtime/host-runtime";
import { WorkspaceCenterColumn } from "@/screens/workspace/workspace-center-column";
import { WorkspaceLoading } from "@/screens/workspace/workspace-route-state-views";
import { CompactViewportContext } from "@/shell-layout/viewport-context";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { useSidebarSelectionStore } from "@/sidebar-selection";
import type { MobilePanelSelection } from "@/stores/panel-store";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import { useSidebarOrderStore } from "@/stores/sidebar-order-store";
import { useSidebarViewStore, type SidebarGroupMode } from "@/stores/sidebar-view-store";
import { seedRuntimeWorkspaces, seedSessionWorkspaces } from "@/test/seed-session";
import type { HostProfile } from "@/types/host-connection";
import { WindowChromeProvider } from "@/utils/desktop-window";
import { workspaceRef } from "@/workspace/ref";
import { acceptWorkspaceRowPress } from "../../../../../modules/paseo-press-feedback/src/accept";
import { useSidebarVisualSnapshot } from "./model-provider";

beforeAll(async () => {
  await page.viewport(390, 844);
});

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

const SERVER_A = "srv-switch-a";
const SERVER_B = "srv-switch-b";
const PROJECT_ID = "prj-switch";
const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };

function makeHost(serverId: string, label: string): HostProfile {
  const now = "2026-12-10T00:00:00.000Z";
  return {
    serverId,
    label,
    appearance: defaultHostAppearance(),
    lifecycle: {},
    connections: [],
    preferredConnectionId: null,
    createdAt: now,
    updatedAt: now,
  };
}

function makeWorkspace(
  overrides: Partial<WorkspaceDescriptor> & { id: string; name: string },
): WorkspaceDescriptor {
  return {
    createdAt: new Date("2026-12-10T00:00:00.000Z"),
    lastUserMessageAt: new Date("2026-12-10T00:00:00.000Z"),
    projectId: PROJECT_ID,
    projectDisplayName: "paseo",
    projectRootPath: "/repo/paseo",
    workspaceDirectory: `/repo/paseo/${overrides.id}`,
    projectKind: "git",
    workspaceKind: "worktree",
    status: "done",
    statusEnteredAt: new Date("2026-12-10T00:00:00.000Z"),
    archivingAt: null,
    diffStat: null,
    scripts: [],
    ...overrides,
  };
}

interface HostFixture {
  serverId: string;
  label: string;
  workspaces: WorkspaceDescriptor[];
}

let seededServerIds: string[] = [];

function seedHosts(
  hosts: HostFixture[],
  options: {
    groupMode: SidebarGroupMode;
    pinnedKeys?: string[];
    collapsedWorkspaces?: boolean;
    collapsedPinned?: boolean;
  },
): void {
  const fakeClient = {
    getLastServerInfoMessage: () => null,
    isConnected: true,
    on: () => () => {},
    subscribeRawMessages: () => () => {},
    observeEvents: () => ({ subscribe: () => () => {}, release: async () => {} }),
    listLabels: async () => ({ labels: [] }),
    listProjects: async () => ({ projects: [] }),
    listWorkspaces: async () => ({ workspaces: [] }),
  } as unknown as DaemonClient;
  const runtime = getHostRuntimeStore() as unknown as {
    setHostsAndSync: (hosts: HostProfile[]) => void;
    controllers: Map<string, HostRuntimeController>;
  };
  seededServerIds = hosts.map((h) => h.serverId);
  act(() => {
    runtime.setHostsAndSync(hosts.map((h) => makeHost(h.serverId, h.label)));
    for (const host of hosts) {
      const controller = runtime.controllers.get(host.serverId) as unknown as {
        updateSnapshot: (patch: Record<string, unknown>) => void;
      };
      controller?.updateSnapshot({ connectionStatus: "online", client: fakeClient });
      useSessionStore.getState().initializeSession(host.serverId, fakeClient, 1);
      useSessionStore.getState().updateSessionServerInfo(host.serverId, {
        serverId: host.serverId,
        hostname: host.label,
        version: "0.21.4",
        features: {
          workspaceMultiplicity: true,
          workspacePinning: true,
          projectlessWorkspaces: true,
          workspaceSortTimes: true,
        },
      });
      seedRuntimeWorkspaces(
        host.serverId,
        new Map(host.workspaces.map((entry) => [entry.id, entry])),
      );
      useSessionStore.getState().setHasHydratedWorkspaces(host.serverId, true);
    }
    useSidebarOrderStore.setState({
      projectOrder: [PROJECT_ID],
      pinnedWorkspaceOrder: options.pinnedKeys ?? [],
    });
    useSidebarViewStore.setState({
      groupMode: options.groupMode,
      hostFilters: seededServerIds,
      projectFilters: [],
    });
    useSidebarCollapsedSectionsStore.setState({
      collapsedPinned: options.collapsedPinned ?? false,
      collapsedWorkspaces: options.collapsedWorkspaces ?? false,
      collapsedProjectKeys: new Set(),
      collapsedWorkspaceGroupKeys: new Set(),
    });
    useSidebarSelectionStore.getState().exit();
  });
}

function SidebarListHarness() {
  return <SidebarWorkspaceList />;
}

const GESTURE_ROOT_STYLE = { flex: 1, height: "100%" as const };
const DESTINATION_HEADER = (
  <View testID="destination-header">
    <Text>Real Destination Header</Text>
  </View>
);
const COMPACT_BOX = { width: 390, height: 700 };
const WIDE_BOX = { width: 320, height: 700 };

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}

const mounted: Mounted[] = [];

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  act(() => {
    testRouter.setRoute("/");
    const runtime = getHostRuntimeStore() as unknown as {
      setHostsAndSync: (hosts: HostProfile[]) => void;
    };
    runtime.setHostsAndSync([]);
    for (const serverId of seededServerIds) useSessionStore.getState().clearSession(serverId);
    useSidebarOrderStore.setState({ projectOrder: [], pinnedWorkspaceOrder: [] });
    useSidebarViewStore.setState({ hostFilters: [], projectFilters: [], groupMode: "project" });
    useSidebarSelectionStore.getState().exit();
  });
});

function hasWorkspaceInHosts(
  hosts: readonly HostFixture[],
  dest: { serverId: string; workspaceId: string },
): boolean {
  return hosts.some(
    (h) => h.serverId === dest.serverId && h.workspaces.some((w) => w.id === dest.workspaceId),
  );
}

function SidebarChromeTestProviders({
  compact,
  command,
  children,
}: PropsWithChildren<{ compact: boolean; command: WorkspaceSwitchCommand }>) {
  return (
    <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
      <ViewportProvider>
        <CompactViewportContext.Provider value={compact}>
          <WindowChromeProvider>
            <PortalProvider>
              <SidebarModelProvider active keyboardNavigationActive={false}>
                <SidebarWorkspaceSwitchProvider value={command}>
                  {children}
                </SidebarWorkspaceSwitchProvider>
              </SidebarModelProvider>
            </PortalProvider>
          </WindowChromeProvider>
        </CompactViewportContext.Provider>
      </ViewportProvider>
    </SafeAreaInsetsContext.Provider>
  );
}

function SidebarTestRootProviders({
  compact,
  queryClient,
  command,
  children,
}: PropsWithChildren<{
  compact: boolean;
  queryClient: QueryClient;
  command: WorkspaceSwitchCommand;
}>) {
  return (
    <GestureHandlerRootView style={GESTURE_ROOT_STYLE}>
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <CoreActionsProvider>
            <ToastProvider>
              <SidebarChromeTestProviders compact={compact} command={command}>
                {children}
              </SidebarChromeTestProviders>
            </ToastProvider>
          </CoreActionsProvider>
        </I18nextProvider>
      </QueryClientProvider>
    </GestureHandlerRootView>
  );
}

async function mountSidebarWithCommand(input: {
  compact: boolean;
  hosts: HostFixture[];
  groupMode: SidebarGroupMode;
  command: WorkspaceSwitchCommand;
  pinnedKeys?: string[];
  readyTestId: string;
}): Promise<HTMLDivElement> {
  await page.viewport(input.compact ? 390 : 1280, input.compact ? 844 : 800);
  seedHosts(input.hosts, {
    groupMode: input.groupMode,
    pinnedKeys: input.pinnedKeys,
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  container.style.width = input.compact ? "390px" : "320px";
  container.style.height = "700px";
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <SidebarTestRootProviders
        compact={input.compact}
        queryClient={queryClient}
        command={input.command}
      >
        <View style={input.compact ? COMPACT_BOX : WIDE_BOX}>
          <SidebarListHarness />
        </View>
      </SidebarTestRootProviders>,
    );
  });
  mounted.push({ root, container });
  await expect
    .poll(() => container.querySelector(`[data-testid="${input.readyTestId}"]`))
    .not.toBeNull();
  return container;
}

interface SwitchCellFixture {
  label: string;
  targetServerId: string;
  targetWorkspaceId: string;
  hosts: HostFixture[];
  pinnedKeys?: string[];
}

const SIX_CELL_FIXTURES = {
  project: {
    pinned: {
      label: "project / pinned",
      targetServerId: SERVER_A,
      targetWorkspaceId: "ws-2",
      pinnedKeys: [`${SERVER_A}:ws-2`],
      hosts: [
        {
          serverId: SERVER_A,
          label: "Host A",
          workspaces: [
            makeWorkspace({ id: "ws-1", name: "Performance" }),
            makeWorkspace({ id: "ws-2", name: "Product", pinnedAt: "2026-12-10T01:00:00.000Z" }),
          ],
        },
      ],
    },
    regular: {
      label: "project / regular",
      targetServerId: SERVER_A,
      targetWorkspaceId: "ws-2",
      hosts: [
        {
          serverId: SERVER_A,
          label: "Host A",
          workspaces: [
            makeWorkspace({ id: "ws-1", name: "Performance" }),
            makeWorkspace({ id: "ws-2", name: "Product" }),
          ],
        },
      ],
    },
  },
  status: {
    pinned: {
      label: "status / pinned",
      targetServerId: SERVER_A,
      targetWorkspaceId: "ws-2",
      pinnedKeys: [`${SERVER_A}:ws-2`],
      hosts: [
        {
          serverId: SERVER_A,
          label: "Host A",
          workspaces: [
            makeWorkspace({ id: "ws-1", name: "Performance", status: "done" }),
            makeWorkspace({
              id: "ws-2",
              name: "Product",
              status: "running",
              pinnedAt: "2026-12-10T01:00:00.000Z",
            }),
          ],
        },
      ],
    },
    regular: {
      label: "status / regular",
      targetServerId: SERVER_A,
      targetWorkspaceId: "ws-2",
      hosts: [
        {
          serverId: SERVER_A,
          label: "Host A",
          workspaces: [
            makeWorkspace({ id: "ws-1", name: "Performance", status: "done" }),
            makeWorkspace({ id: "ws-2", name: "Product", status: "running" }),
          ],
        },
      ],
    },
  },
  none: {
    pinned: {
      label: "none / pinned",
      targetServerId: SERVER_A,
      targetWorkspaceId: "ws-2",
      pinnedKeys: [`${SERVER_A}:ws-2`],
      hosts: [
        {
          serverId: SERVER_A,
          label: "Host A",
          workspaces: [
            makeWorkspace({ id: "ws-1", name: "Performance" }),
            makeWorkspace({ id: "ws-2", name: "Product", pinnedAt: "2026-12-10T01:00:00.000Z" }),
          ],
        },
      ],
    },
    regular: {
      label: "none / regular",
      targetServerId: SERVER_A,
      targetWorkspaceId: "ws-2",
      hosts: [
        {
          serverId: SERVER_A,
          label: "Host A",
          workspaces: [
            makeWorkspace({ id: "ws-1", name: "Performance" }),
            makeWorkspace({ id: "ws-2", name: "Product" }),
          ],
        },
      ],
    },
  },
} satisfies Record<SidebarGroupMode, { pinned: SwitchCellFixture; regular: SwitchCellFixture }>;

describe("6-cell unified sidebar row and workspace switch regression", () => {
  for (const groupMode of Object.keys(SIX_CELL_FIXTURES) as SidebarGroupMode[]) {
    for (const placement of ["pinned", "regular"] as const) {
      const fixture: SwitchCellFixture = SIX_CELL_FIXTURES[groupMode][placement];
      it(`orders ack -> cover -> close -> prepare -> settle -> open -> usable identically in ${fixture.label}`, async () => {
        const events: string[] = [];
        const presentations: SwitchPresentation[] = [];
        const focused = { serverId: SERVER_A, workspaceId: "ws-1" };
        let settled: MobilePanelSelection = { target: "agent-list", revision: 1 };
        let revision = 1;
        const opened: Array<{ serverId: string; workspaceId: string }> = [];

        const controller = createWorkspaceSwitch({
          present: (state) => {
            presentations.push({ ...state });
            events.push(`present:${state.mask}:${state.indicator}`);
          },
          prepare: (dest) => {
            events.push(`prepare:${dest.serverId}:${dest.workspaceId}`);
            return () => events.push(`release:${dest.serverId}:${dest.workspaceId}`);
          },
          exists: (dest) => hasWorkspaceInHosts(fixture.hosts, dest),
          navigate: (dest) => {
            opened.push(dest);
            events.push(`open:${dest.serverId}:${dest.workspaceId}`);
          },
        });

        const baseCommand = createWorkspaceSwitchCommand({
          isCompactNative: () => true,
          getController: () => controller,
          getFocusedWorkspace: () => focused,
          getSettledPanel: () => settled,
          dismissKeyboard: () => events.push("dismiss-kb"),
          closeWorkspaceSidebar: () => {
            revision += 1;
            events.push(`close:r${revision}`);
            return revision;
          },
          workspaceExists: (dest) => hasWorkspaceInHosts(fixture.hosts, dest),
          navigateToWorkspace: (dest) => {
            events.push(`direct:${dest.serverId}:${dest.workspaceId}`);
          },
        });

        // Wrap with native acceptance rule so this test exercises real row -> native ack -> command.
        const command: WorkspaceSwitchCommand = {
          openWorkspace(dest) {
            acceptWorkspaceRowPress({
              cancelled: false,
              native: true,
              selected: false,
              sidebar: "overlay",
              target: "agent-list",
              acknowledge: () => events.push("ack"),
              navigate: () => baseCommand.openWorkspace(dest),
            });
          },
        };

        const rowTestId = `sidebar-workspace-row-${fixture.targetServerId}:${fixture.targetWorkspaceId}`;
        const container = await mountSidebarWithCommand({
          compact: true,
          hosts: fixture.hosts,
          groupMode,
          command,
          pinnedKeys: fixture.pinnedKeys,
          readyTestId: rowTestId,
        });

        // Verify pinned vs regular placement really mounted in the expected section.
        if (placement === "pinned") {
          expect(container.querySelector('[data-testid="sidebar-pinned-section"]')).not.toBeNull();
        }

        const row = container.querySelector<HTMLElement>(`[data-testid="${rowTestId}"]`)!;
        act(() => row.click());

        // 1. Ack -> dismiss kb -> mask+indicator cover -> close -> prepare BEFORE any navigation.
        expect(events).toEqual([
          "ack",
          "dismiss-kb",
          "present:true:true",
          "close:r2",
          `prepare:${fixture.targetServerId}:${fixture.targetWorkspaceId}`,
        ]);
        expect(opened).toEqual([]);

        // 2. Stale revision settle (r - 1) and intermediate motion must NOT open.
        controller.settle({ target: "agent", revision: revision - 1 });
        expect(opened).toEqual([]);
        expect(controller.getPresentation()).toEqual({ mask: true, indicator: true });

        // 3. Matching revision settle opens EXACTLY ONCE even on duplicate settlement.
        settled = { target: "agent", revision };
        controller.settle(settled);
        controller.settle(settled);
        expect(opened).toEqual([
          { serverId: fixture.targetServerId, workspaceId: fixture.targetWorkspaceId },
        ]);

        // 4. Destination layout lifts mask & releases lease once while spinner stays active.
        const dest = controller.getOpeningDestination(
          fixture.targetServerId,
          fixture.targetWorkspaceId,
        )!;
        expect(dest).not.toBeNull();
        dest.present({ kind: "waiting", reason: "workspace" });
        dest.laidOut();
        expect(controller.getPresentation()).toEqual({ mask: false, indicator: true });
        expect(
          events.filter(
            (e) => e === `release:${fixture.targetServerId}:${fixture.targetWorkspaceId}`,
          ),
        ).toHaveLength(1);

        // 5. Hold agent -> sync -> placement: indicator stays continuously up.
        dest.present({ kind: "waiting", reason: "agent" });
        dest.present({ kind: "waiting", reason: "sync" });
        dest.present({ kind: "waiting", reason: "placement" });
        expect(controller.getPresentation()).toEqual({ mask: false, indicator: true });

        // 6. Usable chat clears indicator cleanly.
        dest.present({ kind: "usable", view: "chat" });
        expect(controller.getPresentation()).toEqual({ mask: false, indicator: false });
        expect(controller.getSnapshot()).toBeNull();
      });
    }
  }

  it("handles cross-host equal workspace IDs and No project rows through the same boundary", async () => {
    const opened: Array<{ serverId: string; workspaceId: string }> = [];
    const hosts: HostFixture[] = [
      {
        serverId: SERVER_A,
        label: "Laptop",
        workspaces: [
          makeWorkspace({ id: "shared-id", name: "Laptop Main" }),
          makeWorkspace({
            id: "scratch-a",
            name: "Scratch A",
            projectId: null,
            projectDisplayName: null,
            projectRootPath: null,
          }),
        ],
      },
      {
        serverId: SERVER_B,
        label: "Devbox",
        workspaces: [makeWorkspace({ id: "shared-id", name: "Devbox Main" })],
      },
    ];
    const container = await mountSidebarWithCommand({
      compact: true,
      hosts,
      groupMode: "project",
      command: { openWorkspace: (dest) => opened.push(dest) },
      readyTestId: `sidebar-workspace-row-${SERVER_B}:shared-id`,
    });

    act(() => {
      container
        .querySelector<HTMLElement>(`[data-testid="sidebar-workspace-row-${SERVER_B}:shared-id"]`)!
        .click();
      container
        .querySelector<HTMLElement>(`[data-testid="sidebar-workspace-row-${SERVER_A}:scratch-a"]`)!
        .click();
    });

    expect(opened).toEqual([
      { serverId: SERVER_B, workspaceId: "shared-id" },
      { serverId: SERVER_A, workspaceId: "scratch-a" },
    ]);
  });
});

function createTestSwitchOverrides(onNavigate: () => void) {
  return {
    prepare: () => () => {},
    exists: () => true,
    navigate: onNavigate,
  };
}

const UNAVAILABLE_TARGET = { kind: "agent", agentId: "missing-agent" } as const;
const UNAVAILABLE_SURFACE: ConversationSurface = {
  kind: "embed",
  id: "unavailable-switch-test",
  composer: null,
  isActive: true,
  claimFocus: () => {},
};

describe("persistent centered spinner host continuity", () => {
  it("keeps one unchanging spinner node across boot -> layout -> agent -> sync -> placement -> usable and restores local loaders after completion", async () => {
    const settledStore = createSettledPanelStore({ target: "agent-list", revision: 1 });
    const container = document.createElement("div");
    container.style.width = "390px";
    container.style.height = "844px";
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    type Stage = "outgoing" | "workspace" | "agent" | "sync" | "placement" | "chat" | "post-switch";
    let setStage!: (next: Stage) => void;
    let triggerBegin!: () => void;
    let triggerSettle!: () => void;
    let triggerLayout!: () => void;

    function SimulatedDestination({ stage }: { stage: Stage }) {
      const dest = useWorkspaceSwitchDestination(SERVER_A, "ws-2", stage !== "outgoing");
      triggerLayout = () => dest?.laidOut();

      let report: FirstContent | null = null;
      if (stage === "agent") report = { kind: "waiting", reason: "agent" };
      else if (stage === "sync") report = { kind: "waiting", reason: "sync" };
      else if (stage === "placement") report = { kind: "waiting", reason: "placement" };
      else if (stage === "chat") report = { kind: "usable", view: "chat" };
      useSwitchDestinationReport(dest, report);

      const hideSpinner = dest !== null;
      return (
        <SwitchDestinationProvider value={dest}>
          <WorkspaceCenterColumn
            corners="both"
            header={DESTINATION_HEADER}
            floating={false}
            shouldPaintPaneSurface
          >
            <View testID="destination-body" style={GESTURE_ROOT_STYLE}>
              {stage === "workspace" ? <WorkspaceLoading waitingFor="workspace" /> : null}
              {stage === "agent" ? (
                <LoadingState testID="agent-loading" hideSpinner={hideSpinner} />
              ) : null}
              {stage === "sync" ? (
                <LoadingState testID="agent-history-overlay" hideSpinner={hideSpinner} />
              ) : null}
              {stage === "placement" ? (
                <LoadingState testID="agent-initial-fill" hideSpinner={hideSpinner} />
              ) : null}
              {stage === "chat" ? <Text testID="placed-chat">Placed Chat</Text> : null}
              {stage === "post-switch" ? <WorkspaceLoading waitingFor="workspace" /> : null}
            </View>
          </WorkspaceCenterColumn>
        </SwitchDestinationProvider>
      );
    }

    function Harness() {
      const [stage, updateStage] = useState<Stage>("outgoing");
      setStage = updateStage;
      const controller = useWorkspaceSwitchControllerForTest()!;
      triggerBegin = () => {
        controller.begin({ serverId: SERVER_A, workspaceId: "ws-2" }, () => 2);
      };
      triggerSettle = () => {
        settledStore.setState({ target: "agent", revision: 2 });
      };
      return (
        <WorkspaceSwitchDeck>
          <SimulatedDestination stage={stage} />
        </WorkspaceSwitchDeck>
      );
    }

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const switchOverrides = createTestSwitchOverrides(() => setStage("workspace"));
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <I18nextProvider i18n={i18n}>
            <SettledPanelContext.Provider value={settledStore}>
              <WorkspaceSwitchProvider bindNavigation={false} overrides={switchOverrides}>
                <PortalProvider>
                  <Harness />
                </PortalProvider>
              </WorkspaceSwitchProvider>
            </SettledPanelContext.Provider>
          </I18nextProvider>
        </QueryClientProvider>,
      );
    });

    const maskHost = () =>
      container.querySelector<HTMLElement>('[data-testid="workspace-switch-mask"]')!;
    const indicatorHost = () =>
      container.querySelector<HTMLElement>('[data-testid="workspace-switch-indicator-host"]')!;
    const boundsOf = (testId: string) =>
      container.querySelector(`[data-testid="${testId}"]`)!.getBoundingClientRect();
    const progressbars = () =>
      Array.from(container.querySelectorAll<HTMLElement>('[role="progressbar"]'));

    // Initially idle: mask and indicator hidden, NO floating title TextInput in switch cover.
    expect(maskHost().querySelector("input")).toBeNull();
    expect(getComputedStyle(maskHost()).opacity).toBe("0");
    expect(getComputedStyle(indicatorHost()).opacity).toBe("0");
    expect(progressbars()).toHaveLength(1);
    const persistentSpinner = progressbars()[0]!;

    // 1. Begin switch -> mask + indicator visible, still 1 spinner.
    act(() => triggerBegin());
    await expect.poll(() => getComputedStyle(maskHost()).opacity).toBe("1");
    await expect.poll(() => getComputedStyle(indicatorHost()).opacity).toBe("1");
    expect(progressbars()).toEqual([persistentSpinner]);

    // The mask covers the body and stops at the header's bottom edge.
    const header = boundsOf("destination-header");
    const body = boundsOf("destination-body");
    const mask = boundsOf("workspace-switch-mask");
    expect(header.height).toBeGreaterThan(0);
    expect(mask.top).toBeGreaterThanOrEqual(header.bottom);
    expect(mask.top).toBeLessThanOrEqual(body.top);
    expect(mask.bottom).toBeGreaterThanOrEqual(body.bottom);

    // 2. Settle -> destination mounts WorkspaceLoading (workspace-loading testID present, NO second spinner!).
    act(() => triggerSettle());
    await expect
      .poll(() => container.querySelector('[data-testid="workspace-loading"]'))
      .not.toBeNull();
    expect(progressbars()).toEqual([persistentSpinner]);

    // 3. Root layout -> mask lifts to 0 revealing real header; exact same spinner stays at opacity 1!
    act(() => triggerLayout());
    await expect.poll(() => getComputedStyle(maskHost()).opacity).toBe("0");
    await expect.poll(() => getComputedStyle(indicatorHost()).opacity).toBe("1");
    expect(container.querySelector('[data-testid="destination-header"]')?.textContent).toContain(
      "Real Destination Header",
    );
    expect(progressbars()).toEqual([persistentSpinner]);

    // 4. Transition agent -> sync -> placement: each local surface mounts with ZERO duplicate spinners
    //    and the EXACT SAME persistent spinner DOM node survives untouched!
    for (const [stage, testId] of [
      ["agent", "agent-loading"],
      ["sync", "agent-history-overlay"],
      ["placement", "agent-initial-fill"],
    ] as const) {
      act(() => setStage(stage));
      await expect.poll(() => container.querySelector(`[data-testid="${testId}"]`)).not.toBeNull();
      expect(getComputedStyle(indicatorHost()).opacity).toBe("1");
      expect(progressbars()).toEqual([persistentSpinner]);
    }

    // 5. Committed usable chat clears persistent indicator.
    act(() => setStage("chat"));
    await expect.poll(() => container.querySelector('[data-testid="placed-chat"]')).not.toBeNull();
    await expect.poll(() => getComputedStyle(indicatorHost()).opacity).toBe("0");
    expect(progressbars()).toEqual([persistentSpinner]);

    // 6. Outside an active switch, a later independent WorkspaceLoading mounts its own local spinner.
    act(() => setStage("post-switch"));
    await expect
      .poll(() => container.querySelector('[data-testid="workspace-loading"]'))
      .not.toBeNull();
    expect(progressbars()).toHaveLength(2);
  });

  it("reaches IDLE after laidOut() when AgentSessionUnavailableState is the destination's only reporter", async () => {
    const runtime = getHostRuntimeStore() as unknown as {
      setHostsAndSync: (hosts: HostProfile[]) => void;
      controllers: Map<string, HostRuntimeController>;
    };
    seededServerIds = [SERVER_A];
    act(() => {
      runtime.setHostsAndSync([makeHost(SERVER_A, "Offline Host")]);
      const controller = runtime.controllers.get(SERVER_A) as unknown as {
        updateSnapshot: (patch: Record<string, unknown>) => void;
      };
      controller?.updateSnapshot({
        connectionStatus: "offline",
        client: null,
        lastError: "Connection refused",
      });
    });

    const settledStore = createSettledPanelStore({ target: "agent-list", revision: 1 });
    const container = document.createElement("div");
    container.style.width = "390px";
    container.style.height = "844px";
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    let setOpening!: (opening: boolean) => void;
    let triggerBegin!: () => void;
    let triggerSettle!: () => void;
    let triggerLayout!: () => void;
    let getController!: () => ReturnType<typeof useWorkspaceSwitchControllerForTest>;

    function UnavailableDestination({ opening }: { opening: boolean }) {
      const dest = useWorkspaceSwitchDestination(SERVER_A, "ws-2", opening);
      triggerLayout = () => dest?.laidOut();
      return (
        <SwitchDestinationProvider value={dest}>
          {opening ? (
            <AgentPanelContent
              serverId={SERVER_A}
              workspace={workspaceRef(SERVER_A, "ws-2")}
              target={UNAVAILABLE_TARGET}
              surface={UNAVAILABLE_SURFACE}
              isPaneFocused
            />
          ) : null}
          <WorkspaceSwitchBodyMask />
        </SwitchDestinationProvider>
      );
    }

    function Harness() {
      const [opening, updateOpening] = useState(false);
      setOpening = updateOpening;
      const controller = useWorkspaceSwitchControllerForTest()!;
      getController = () => controller;
      triggerBegin = () => {
        controller.begin({ serverId: SERVER_A, workspaceId: "ws-2" }, () => 2);
      };
      triggerSettle = () => {
        settledStore.setState({ target: "agent", revision: 2 });
      };
      return (
        <WorkspaceSwitchDeck>
          <UnavailableDestination opening={opening} />
        </WorkspaceSwitchDeck>
      );
    }

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const switchOverrides = createTestSwitchOverrides(() => setOpening(true));
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <I18nextProvider i18n={i18n}>
            <SettledPanelContext.Provider value={settledStore}>
              <WorkspaceSwitchProvider bindNavigation={false} overrides={switchOverrides}>
                <Harness />
              </WorkspaceSwitchProvider>
            </SettledPanelContext.Provider>
          </I18nextProvider>
        </QueryClientProvider>,
      );
    });

    const maskHost = () =>
      container.querySelector<HTMLElement>('[data-testid="workspace-switch-mask"]')!;
    const indicatorHost = () =>
      container.querySelector<HTMLElement>('[data-testid="workspace-switch-indicator-host"]')!;

    act(() => triggerBegin());
    await expect.poll(() => getComputedStyle(maskHost()).opacity).toBe("1");
    await expect.poll(() => getComputedStyle(indicatorHost()).opacity).toBe("1");

    act(() => triggerSettle());
    await expect
      .poll(() => container.textContent)
      .toContain(i18n.t("agentPanel.unavailable.reconnectingTo", { serverLabel: "Offline Host" }));
    expect(getController()?.getSnapshot()?.stage).toBe("opening");

    act(() => triggerLayout());
    await expect.poll(() => getController()?.getSnapshot()).toBeNull();
    await expect.poll(() => getComputedStyle(maskHost()).opacity).toBe("0");
    await expect.poll(() => getComputedStyle(indicatorHost()).opacity).toBe("0");
  });
});

const NOOP_SWITCH_COMMAND: WorkspaceSwitchCommand = { openWorkspace: () => {} };

function CompactSidebarViewport({ children }: PropsWithChildren) {
  return (
    <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
      <ViewportProvider>
        <CompactViewportContext.Provider value>
          <WindowChromeProvider>
            <PortalProvider>{children}</PortalProvider>
          </WindowChromeProvider>
        </CompactViewportContext.Provider>
      </ViewportProvider>
    </SafeAreaInsetsContext.Provider>
  );
}

describe("shared workspace row parity across grouping modes", () => {
  it("includes service summary in row accessibility label across project, status, and none", async () => {
    const hosts: HostFixture[] = [
      {
        serverId: SERVER_A,
        label: "Host A",
        workspaces: [
          makeWorkspace({
            id: "ws-svc",
            name: "API",
            scripts: [
              {
                scriptName: "dev",
                type: "service",
                hostname: "localhost",
                port: 3000,
                proxyUrl: null,
                lifecycle: "running",
                health: "healthy",
                exitCode: null,
                terminalId: "term-1",
              },
            ],
          }),
        ],
      },
    ];

    for (const groupMode of ["project", "status", "none"] as const) {
      const container = await mountSidebarWithCommand({
        compact: false,
        hosts,
        groupMode,
        command: { openWorkspace: () => {} },
        readyTestId: `sidebar-workspace-row-${SERVER_A}:ws-svc`,
      });
      const row = container.querySelector<HTMLElement>(
        `[data-testid="sidebar-workspace-row-${SERVER_A}:ws-svc"]`,
      )!;
      const ariaLabel = row.getAttribute("aria-label") ?? "";
      const expectedServiceText = i18n.t("workspace.status.serviceRunning", { name: "dev" });
      expect(ariaLabel, `service summary missing in ${groupMode} mode`).toContain(
        expectedServiceText,
      );
    }
  });

  it("toggles bulk selection without firing openWorkspace across modes", async () => {
    const opened: Array<{ serverId: string; workspaceId: string }> = [];
    const hosts: HostFixture[] = [
      {
        serverId: SERVER_A,
        label: "Host A",
        workspaces: [
          makeWorkspace({ id: "ws-1", name: "Alpha" }),
          makeWorkspace({ id: "ws-2", name: "Beta" }),
        ],
      },
    ];
    const container = await mountSidebarWithCommand({
      compact: true,
      hosts,
      groupMode: "status",
      command: { openWorkspace: (dest) => opened.push(dest) },
      readyTestId: `sidebar-workspace-row-${SERVER_A}:ws-2`,
    });

    act(() => useSidebarSelectionStore.getState().enter(`${SERVER_A}:ws-1`));
    const betaRow = container.querySelector<HTMLElement>(
      `[data-testid="sidebar-workspace-row-${SERVER_A}:ws-2"]`,
    )!;
    expect(betaRow.getAttribute("role")).toBe("checkbox");
    act(() => betaRow.click());

    expect(opened).toEqual([]);
    expect(useSidebarSelectionStore.getState().selectedKeys.has(`${SERVER_A}:ws-2`)).toBe(true);
  });

  it("walks visibleKeys across pinned and regular rows for Shift range selection in all grouping modes", async () => {
    const hosts: HostFixture[] = [
      {
        serverId: SERVER_A,
        label: "Host A",
        workspaces: [
          makeWorkspace({
            id: "ws-pin",
            name: "Pinned",
            status: "running",
            pinnedAt: "2026-12-10T03:00:00.000Z",
          }),
          makeWorkspace({
            id: "ws-mid",
            name: "Middle",
            status: "needs_input",
            createdAt: new Date("2026-12-10T02:00:00.000Z"),
          }),
          makeWorkspace({
            id: "ws-end",
            name: "End",
            status: "done",
            createdAt: new Date("2026-12-10T01:00:00.000Z"),
          }),
        ],
      },
    ];

    for (const groupMode of ["project", "status", "none"] as const) {
      await mountSidebarWithCommand({
        compact: false,
        hosts,
        groupMode,
        pinnedKeys: [`${SERVER_A}:ws-pin`],
        command: { openWorkspace: () => {} },
        readyTestId: `sidebar-workspace-row-${SERVER_A}:ws-end`,
      });

      act(() => {
        useSidebarSelectionStore.getState().enter(`${SERVER_A}:ws-pin`);
        useSidebarSelectionStore.getState().pressWorkspace(`${SERVER_A}:ws-end`, { range: true });
      });

      expect([...useSidebarSelectionStore.getState().selectedKeys].sort()).toEqual([
        `${SERVER_A}:ws-end`,
        `${SERVER_A}:ws-mid`,
        `${SERVER_A}:ws-pin`,
      ]);
      act(() => useSidebarSelectionStore.getState().exit());
    }
  });

  it("retains DOM and commits zero times on status/pin churn while active=false, then refreshes on reopen", async () => {
    const hosts: HostFixture[] = [
      {
        serverId: SERVER_A,
        label: "Host A",
        workspaces: [
          makeWorkspace({ id: "ws-1", name: "Performance", status: "done" }),
          makeWorkspace({ id: "ws-2", name: "Product", status: "done" }),
        ],
      },
    ];
    await page.viewport(390, 844);
    seedHosts(hosts, { groupMode: "status" });

    let commits = 0;
    let setActive!: (active: boolean) => void;

    function StatefulHarness() {
      const [active, updateActive] = useState(true);
      setActive = updateActive;
      const handleRender = useCallback(() => {
        commits += 1;
      }, []);
      return (
        <CompactSidebarViewport>
          <SidebarModelProvider active={active} keyboardNavigationActive={false}>
            <SidebarWorkspaceSwitchProvider value={NOOP_SWITCH_COMMAND}>
              <View style={COMPACT_BOX}>
                <Profiler id="sidebar-list" onRender={handleRender}>
                  <SidebarWorkspaceList />
                </Profiler>
              </View>
            </SidebarWorkspaceSwitchProvider>
          </SidebarModelProvider>
        </CompactSidebarViewport>
      );
    }

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.createElement("div");
    container.style.width = "390px";
    container.style.height = "700px";
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <GestureHandlerRootView style={GESTURE_ROOT_STYLE}>
          <QueryClientProvider client={queryClient}>
            <I18nextProvider i18n={i18n}>
              <CoreActionsProvider>
                <ToastProvider>
                  <StatefulHarness />
                </ToastProvider>
              </CoreActionsProvider>
            </I18nextProvider>
          </QueryClientProvider>
        </GestureHandlerRootView>,
      );
    });
    mounted.push({ root, container });

    await expect
      .poll(() => container.querySelector(`[data-testid="sidebar-workspace-row-${SERVER_A}:ws-2"]`))
      .not.toBeNull();

    // Hide sidebar (compact drawer closed): retained DOM stays intact.
    act(() => setActive(false));
    expect(
      container.querySelector(`[data-testid="sidebar-workspace-row-${SERVER_A}:ws-2"]`),
    ).not.toBeNull();

    commits = 0;

    // Status + pin + new workspace churn while hidden -> ZERO list commits!
    act(() => {
      seedSessionWorkspaces(
        SERVER_A,
        new Map([
          [
            "ws-1",
            makeWorkspace({
              id: "ws-1",
              name: "Performance",
              status: "running",
              pinnedAt: "2026-12-10T05:00:00.000Z",
            }),
          ],
          ["ws-3", makeWorkspace({ id: "ws-3", name: "Fresh", status: "needs_input" })],
        ]),
      );
    });
    expect(commits).toBe(0);
    // Retained view still holds last committed DOM while closed.
    expect(
      container.querySelector(`[data-testid="sidebar-workspace-row-${SERVER_A}:ws-2"]`),
    ).not.toBeNull();

    // Reopen sidebar -> immediately reflects fresh pinned ws-1 + ws-3 and removed ws-2!
    act(() => setActive(true));
    await expect
      .poll(() => container.querySelector(`[data-testid="sidebar-workspace-row-${SERVER_A}:ws-3"]`))
      .not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-pinned-section"]')).not.toBeNull();
    expect(
      container.querySelector(`[data-testid="sidebar-workspace-row-${SERVER_A}:ws-2"]`),
    ).toBeNull();
  });
});

describe("sidebar one-way decoupling (selection, visibility, and live entry isolation)", () => {
  async function mountStatefulSidebar(input: {
    hosts: HostFixture[];
    groupMode: SidebarGroupMode;
    collapsedProjectKeys?: Set<string>;
    initialRoute?: string;
    readyTestId: string;
  }) {
    await page.viewport(390, 844);
    act(() => {
      testRouter.setRoute(input.initialRoute ?? "/");
    });
    seedHosts(input.hosts, { groupMode: input.groupMode });
    if (input.collapsedProjectKeys) {
      act(() => {
        useSidebarCollapsedSectionsStore.setState({
          collapsedProjectKeys: input.collapsedProjectKeys,
        });
      });
    }

    let setActive!: (active: boolean) => void;
    let visualRenders = 0;
    let listCommits = 0;
    const VisualObserver = memo(function VisualObserver() {
      useSidebarVisualSnapshot();
      visualRenders += 1;
      return null;
    });
    const MemoizedList = memo(function MemoizedList() {
      const onRender = useCallback(() => {
        listCommits += 1;
      }, []);
      return (
        <Profiler id="sidebar-decoupled-list" onRender={onRender}>
          <SidebarWorkspaceList />
        </Profiler>
      );
    });

    function Harness() {
      const [active, updateActive] = useState(true);
      setActive = updateActive;
      return (
        <CompactSidebarViewport>
          <SidebarModelProvider active={active} keyboardNavigationActive={false}>
            <VisualObserver />
            <SidebarWorkspaceSwitchProvider value={NOOP_SWITCH_COMMAND}>
              <View style={COMPACT_BOX}>
                <MemoizedList />
              </View>
            </SidebarWorkspaceSwitchProvider>
          </SidebarModelProvider>
        </CompactSidebarViewport>
      );
    }

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.createElement("div");
    container.style.width = "390px";
    container.style.height = "700px";
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <GestureHandlerRootView style={GESTURE_ROOT_STYLE}>
          <QueryClientProvider client={queryClient}>
            <I18nextProvider i18n={i18n}>
              <CoreActionsProvider>
                <ToastProvider>
                  <Harness />
                </ToastProvider>
              </CoreActionsProvider>
            </I18nextProvider>
          </QueryClientProvider>
        </GestureHandlerRootView>,
      );
    });
    mounted.push({ root, container });
    await expect
      .poll(() => container.querySelector(`[data-testid="${input.readyTestId}"]`))
      .not.toBeNull();

    return {
      container,
      setActive: (next: boolean) => act(() => setActive(next)),
      resetCounts: () => {
        visualRenders = 0;
        listCommits = 0;
      },
      getVisualRenders: () => visualRenders,
      getListCommits: () => listCommits,
    };
  }

  it("updates visible row highlight live while active=true and active=false with 0 visualStore updates and frame-1 parity on reopen", async () => {
    const hosts: HostFixture[] = [
      {
        serverId: SERVER_A,
        label: "Host A",
        workspaces: [
          makeWorkspace({ id: "ws-1", name: "One" }),
          makeWorkspace({ id: "ws-2", name: "Two" }),
          makeWorkspace({ id: "ws-3", name: "Three" }),
        ],
      },
    ];
    const harness = await mountStatefulSidebar({
      hosts,
      groupMode: "project",
      initialRoute: `/h/${SERVER_A}/workspace/ws-1`,
      readyTestId: `sidebar-workspace-row-${SERVER_A}:ws-3`,
    });

    const rowEl = (id: string) =>
      harness.container.querySelector<HTMLElement>(
        `[data-testid="sidebar-workspace-row-${SERVER_A}:${id}"]`,
      )!;

    await expect.poll(() => rowEl("ws-1").getAttribute("aria-selected")).toBe("true");
    expect(rowEl("ws-2").getAttribute("aria-selected")).toBe("false");
    expect(rowEl("ws-3").getAttribute("aria-selected")).toBe("false");

    // 1. Active visible switch ws-1 -> ws-2: 0 visualStore updates!
    harness.resetCounts();
    act(() => testRouter.setRoute(`/h/${SERVER_A}/workspace/ws-2`));
    await expect.poll(() => rowEl("ws-2").getAttribute("aria-selected")).toBe("true");
    expect(rowEl("ws-1").getAttribute("aria-selected")).toBe("false");
    expect(rowEl("ws-3").getAttribute("aria-selected")).toBe("false");
    expect(harness.getVisualRenders()).toBe(0);

    // 2. Mobile drawer closes (active=false), then navigates ws-2 -> ws-3 offscreen.
    harness.setActive(false);
    harness.resetCounts();
    act(() => testRouter.setRoute(`/h/${SERVER_A}/workspace/ws-3`));
    await expect.poll(() => rowEl("ws-3").getAttribute("aria-selected")).toBe("true");
    expect(rowEl("ws-2").getAttribute("aria-selected")).toBe("false");
    expect(harness.getVisualRenders()).toBe(0);

    // 3. Reopening the drawer already shows ws-3 highlighted on frame 1 with 0 visual updates or list commits!
    harness.resetCounts();
    harness.setActive(true);
    expect(rowEl("ws-3").getAttribute("aria-selected")).toBe("true");
    expect(rowEl("ws-2").getAttribute("aria-selected")).toBe("false");
    expect(harness.getVisualRenders()).toBe(0);
    expect(harness.getListCommits()).toBe(0);
  });

  it("updates collapsed section peeks and promoted overflow leaders with 0 visualStore updates, including while active=false", async () => {
    const collapsedProjectId = "prj-collapsed";
    const overflowWorkspaces = Array.from({ length: 9 }, (_, index) =>
      makeWorkspace({
        id: `w-${index + 1}`,
        name: `Row ${index + 1}`,
        createdAt: new Date(Date.UTC(2026, 11, 20 - index)),
      }),
    );
    const collapsedWorkspaces = [
      makeWorkspace({
        id: "c-1",
        name: "Collapsed One",
        projectId: collapsedProjectId,
        projectDisplayName: "Collapsed Project",
      }),
      makeWorkspace({
        id: "c-2",
        name: "Collapsed Two",
        projectId: collapsedProjectId,
        projectDisplayName: "Collapsed Project",
      }),
    ];
    const harness = await mountStatefulSidebar({
      hosts: [
        {
          serverId: SERVER_A,
          label: "Host A",
          workspaces: [...overflowWorkspaces, ...collapsedWorkspaces],
        },
      ],
      groupMode: "project",
      collapsedProjectKeys: new Set([collapsedProjectId]),
      initialRoute: `/h/${SERVER_A}/workspace/w-1`,
      readyTestId: `sidebar-project-show-more-${PROJECT_ID}`,
    });
    act(() => {
      useSidebarOrderStore.setState({ projectOrder: [PROJECT_ID, collapsedProjectId] });
    });

    const queryRow = (id: string) =>
      harness.container.querySelector<HTMLElement>(
        `[data-testid="sidebar-workspace-row-${SERVER_A}:${id}"]`,
      );
    const showMore = () =>
      harness.container.querySelector<HTMLElement>(
        `[data-testid="sidebar-project-show-more-${PROJECT_ID}"]`,
      );

    await expect.poll(() => queryRow("w-1")?.getAttribute("aria-selected")).toBe("true");
    expect(queryRow("w-8")).toBeNull();
    expect(queryRow("c-1")).toBeNull();

    // Hide drawer (active=false), then navigate into collapsed project: peek appears offscreen with 0 visualStore updates.
    harness.setActive(false);
    harness.resetCounts();
    act(() => testRouter.setRoute(`/h/${SERVER_A}/workspace/c-1`));
    await expect.poll(() => queryRow("c-1")?.getAttribute("aria-selected")).toBe("true");
    expect(queryRow("c-2")).toBeNull();
    expect(harness.getVisualRenders()).toBe(0);

    // Switch inside collapsed project c-1 -> c-2 offscreen.
    act(() => testRouter.setRoute(`/h/${SERVER_A}/workspace/c-2`));
    await expect.poll(() => queryRow("c-2")?.getAttribute("aria-selected")).toBe("true");
    expect(queryRow("c-1")).toBeNull();
    expect(harness.getVisualRenders()).toBe(0);

    // Switch to promoted overflow row w-8 offscreen: c-2 unpeeks, w-8 promotes above Show more (1 hidden).
    act(() => testRouter.setRoute(`/h/${SERVER_A}/workspace/w-8`));
    await expect.poll(() => queryRow("w-8")?.getAttribute("aria-selected")).toBe("true");
    expect(queryRow("c-2")).toBeNull();
    expect(showMore()?.textContent).toContain("1");
    expect(harness.getVisualRenders()).toBe(0);

    // Reopen drawer: promoted overflow row is already mounted and highlighted on frame 1!
    harness.setActive(true);
    expect(queryRow("w-8")?.getAttribute("aria-selected")).toBe("true");

    // Leave overflow w-8 -> w-1: w-8 unpromotes, Show more returns to 2 hidden, 0 visualStore updates.
    harness.resetCounts();
    act(() => testRouter.setRoute(`/h/${SERVER_A}/workspace/w-1`));
    await expect.poll(() => queryRow("w-8")).toBeNull();
    expect(showMore()?.textContent).toContain("2");
    expect(harness.getVisualRenders()).toBe(0);
  });

  it("isolates in-place live updates to 1 row, moves rows across status sections on bucket changes, and commits 0 times on idle reopen", async () => {
    const hosts: HostFixture[] = [
      {
        serverId: SERVER_A,
        label: "Host A",
        workspaces: [
          makeWorkspace({ id: "ws-1", name: "Alpha", status: "done" }),
          makeWorkspace({ id: "ws-2", name: "Beta", status: "done" }),
        ],
      },
    ];
    const harness = await mountStatefulSidebar({
      hosts,
      groupMode: "status",
      readyTestId: `sidebar-workspace-row-${SERVER_A}:ws-2`,
    });

    const titleEl = (id: string) =>
      harness.container.querySelector<HTMLElement>(
        `[data-testid="sidebar-workspace-title-${SERVER_A}:${id}"]`,
      );

    expect(titleEl("ws-2")?.textContent).toBe("Beta");

    // 1. In-place diffStat + title update on ws-2: 0 visualStore updates, ws-2 updates live!
    harness.resetCounts();
    act(() => {
      seedSessionWorkspaces(
        SERVER_A,
        new Map([
          ["ws-1", makeWorkspace({ id: "ws-1", name: "Alpha", status: "done" })],
          [
            "ws-2",
            makeWorkspace({
              id: "ws-2",
              name: "Beta Updated",
              status: "done",
              diffStat: { additions: 12, deletions: 3 },
            }),
          ],
        ]),
      );
    });
    await expect.poll(() => titleEl("ws-2")?.textContent).toBe("Beta Updated");
    expect(titleEl("ws-1")?.textContent).toBe("Alpha");
    expect(harness.getVisualRenders()).toBe(0);

    // 2. Status-bucket change (done -> running) moves ws-2 into the Working section.
    act(() => {
      seedSessionWorkspaces(
        SERVER_A,
        new Map([
          ["ws-1", makeWorkspace({ id: "ws-1", name: "Alpha", status: "done" })],
          ["ws-2", makeWorkspace({ id: "ws-2", name: "Beta Updated", status: "running" })],
        ]),
      );
    });
    await expect
      .poll(() =>
        harness.container
          .querySelector('[data-testid="sidebar-status-group-rows-running"]')
          ?.querySelector(`[data-testid="sidebar-workspace-row-${SERVER_A}:ws-2"]`),
      )
      .not.toBeNull();
    expect(
      harness.container
        .querySelector('[data-testid="sidebar-status-group-rows-done"]')
        ?.querySelector(`[data-testid="sidebar-workspace-row-${SERVER_A}:ws-2"]`),
    ).toBeNull();

    // 3. Idle drawer hide & reopen with no changes -> 0 visualStore updates, 0 list/row commits!
    harness.setActive(false);
    harness.resetCounts();
    harness.setActive(true);
    expect(harness.getVisualRenders()).toBe(0);
    expect(harness.getListCommits()).toBe(0);
  });
});

describe("arrangement bucket transitions", () => {
  it("resets Show more expansion and scroll position on project <-> grouped transitions, preserving across status <-> none", async () => {
    const pinnedWorkspaces = Array.from({ length: 22 }, (_, index) =>
      makeWorkspace({
        id: `ws-pin-${index + 1}`,
        name: `Pinned ${index + 1}`,
        pinnedAt: `2026-12-10T00:${String(22 - index).padStart(2, "0")}:00.000Z`,
      }),
    );
    const pinnedKeys = pinnedWorkspaces.map((w) => `${SERVER_A}:${w.id}`);
    const container = await mountSidebarWithCommand({
      compact: false,
      hosts: [{ serverId: SERVER_A, label: "Host A", workspaces: pinnedWorkspaces }],
      groupMode: "project",
      pinnedKeys,
      command: NOOP_SWITCH_COMMAND,
      readyTestId: "sidebar-pinned-show-more",
    });

    const scrollEl = () =>
      container.querySelector<HTMLElement>(
        '[data-testid^="sidebar-"][data-testid$="-list-scroll"]',
      )!;
    const showMoreButton = () =>
      container.querySelector<HTMLElement>('[data-testid="sidebar-pinned-show-more"]')!;
    const lastPinnedRow = () =>
      container.querySelector<HTMLElement>(
        `[data-testid="sidebar-workspace-row-${SERVER_A}:ws-pin-22"]`,
      );

    expect(lastPinnedRow()).toBeNull();

    // Expand pinned in project mode and scroll down.
    act(() => showMoreButton().click());
    await expect.poll(() => lastPinnedRow()).not.toBeNull();
    scrollEl().scrollTop = 120;
    expect(scrollEl().scrollTop).toBeGreaterThan(0);

    // Switch project -> status: collapses Show more and resets scroll to 0.
    act(() => useSidebarViewStore.getState().setGroupMode("status"));
    await expect.poll(() => lastPinnedRow()).toBeNull();
    await expect.poll(() => scrollEl().scrollTop).toBe(0);

    // Expand pinned in status mode, scroll down, then switch status -> none: preserves both.
    act(() => showMoreButton().click());
    await expect.poll(() => lastPinnedRow()).not.toBeNull();
    scrollEl().scrollTop = 100;
    const scrollBeforeNone = scrollEl().scrollTop;
    expect(scrollBeforeNone).toBeGreaterThan(0);

    act(() => useSidebarViewStore.getState().setGroupMode("none"));
    await expect.poll(() => lastPinnedRow()).not.toBeNull();
    expect(scrollEl().scrollTop).toBe(scrollBeforeNone);

    // Switch none -> project: collapses Show more and resets scroll to 0 again.
    act(() => useSidebarViewStore.getState().setGroupMode("project"));
    await expect.poll(() => lastPinnedRow()).toBeNull();
    await expect.poll(() => scrollEl().scrollTop).toBe(0);
  });
});
