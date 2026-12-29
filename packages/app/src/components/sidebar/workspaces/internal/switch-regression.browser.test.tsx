import React, {
  act,
  memo,
  Profiler,
  useCallback,
  useState,
  type ComponentProps,
  type PropsWithChildren,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PortalProvider } from "@gorhom/portal";
import { DragProvider } from "@/dnd";
import { I18nextProvider } from "react-i18next";
import { View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { fireEvent, screen } from "@testing-library/react";
import { UnistylesRuntime } from "react-native-unistyles";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createMemoryRouteLocationStore, RouteLocationProvider } from "@/navigation/route-location";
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
  useWorkspaceSwitchControllerForTest,
  useWorkspaceSwitchDestination,
  WorkspaceSwitchDeck,
  WorkspaceSwitchProvider,
} from "@/mobile-panels/switch-cover";
import {
  createWorkspaceSwitch,
  createWorkspaceSwitchCommand,
  type WorkspaceSwitchCommand,
} from "@/mobile-panels/workspace-switch";
import { createManualAfterPaintScheduler } from "@/test/after-paint";
import { createRecordingSwitchCover } from "@/test/switch-cover";
import { SettledPanelContext, createSettledPanelStore } from "@/mobile-panels/settled-panel";
import { AgentPanelContent, type ConversationSurface } from "@/panels/agent-panel";
import { PaneFocusProvider } from "@/panels/pane-context";
import { getHostRuntimeStore, type HostRuntimeController } from "@/runtime/host-runtime";
import { CompactViewportContext } from "@/shell-layout/viewport-context";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { useSidebarSelectionStore } from "@/sidebar-selection";
import type { MobilePanelSelection } from "@/stores/panel-store";
import { useSessionStore, type Agent, type WorkspaceDescriptor } from "@/stores/session-store";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import { useSidebarOrderStore } from "@/stores/sidebar-order-store";
import { useSidebarViewStore, type SidebarGroupMode } from "@/stores/sidebar-view-store";
import { seedRuntimeWorkspaces, seedSessionWorkspaces } from "@/test/seed-session";
import { PENDING_VIEWED_TIMELINE } from "@/test/viewed-timeline";
import type { HostProfile } from "@/types/host-connection";
import { WindowChromeProvider } from "@/utils/desktop-window";
import { workspaceRef } from "@/workspace/ref";
import { toCssColor } from "@/test/highlight-dom";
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

function makeAgent(id: string): Agent {
  const now = new Date("2026-12-10T00:00:00.000Z");
  return {
    serverId: SERVER_A,
    id,
    workspaceId: "ws-2",
    provider: "codex",
    status: "idle",
    createdAt: now,
    updatedAt: now,
    lastUserMessageAt: null,
    lastActivityAt: now,
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: "Cached Agent",
    cwd: "/repo/paseo/ws-2",
    model: null,
    parentAgentId: null,
    labels: {},
    archivedAt: null,
    turn: { phase: "idle", cancellationRequestId: null },
  };
}

interface HostFixture {
  serverId: string;
  label: string;
  workspaces: WorkspaceDescriptor[];
}

let seededServerIds: string[] = [];

/**
 * Resolves once each host's own restore from disk is done. A restore still running would overwrite
 * what a case seeds, or, after teardown, what the next case seeds for the same host.
 */
async function seedHosts(
  hosts: HostFixture[],
  options: {
    groupMode: SidebarGroupMode;
    pinnedKeys?: string[];
    collapsedWorkspaces?: boolean;
    collapsedPinned?: boolean;
  },
): Promise<void> {
  const fakeClient = {
    getLastServerInfoMessage: () => null,
    isConnected: true,
    on: () => () => {},
    subscribeRawMessages: () => () => {},
    observeEvents: () => ({ subscribe: () => () => {}, release: async () => {} }),
    listLabels: async () => ({ labels: [] }),
    listProjects: async () => ({ projects: [] }),
    listWorkspaces: async () => ({ workspaces: [] }),
    // A host that has not answered yet.
    fetchAgent: () => new Promise(() => {}),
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
  await expect
    .poll(
      () => {
        const { sessions } = useSessionStore.getState();
        return hosts.filter((host) => !sessions[host.serverId]?.hasRestoredCachedDirectory);
      },
      { timeout: 10_000 },
    )
    .toEqual([]);
}

function SidebarListHarness() {
  return <SidebarWorkspaceList />;
}

const GESTURE_ROOT_STYLE = { flex: 1, height: "100%" as const };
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
    const runtime = getHostRuntimeStore() as unknown as {
      setHostsAndSync: (hosts: HostProfile[]) => void;
    };
    runtime.setHostsAndSync([]);
    for (const serverId of seededServerIds) useSessionStore.getState().clearSession(serverId);
    useSidebarOrderStore.setState({ projectOrder: [], pinnedWorkspaceOrder: [] });
    useSidebarViewStore.setState({
      hostFilters: [],
      projectFilters: [],
      groupMode: "project",
      showBackground: false,
      hideChildWorkspaces: false,
    });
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
              <DragProvider>
                <SidebarChromeTestProviders compact={compact} command={command}>
                  {children}
                </SidebarChromeTestProviders>
              </DragProvider>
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
  await seedHosts(input.hosts, {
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

describe("child workspace display filter", () => {
  const projectless = { projectId: null, projectDisplayName: null, projectRootPath: null };
  const row = (id: string) => `sidebar-workspace-row-${SERVER_A}:${id}`;

  function mountWorkspaces(groupMode: SidebarGroupMode, workspaces: WorkspaceDescriptor[]) {
    return mountSidebarWithCommand({
      compact: false,
      hosts: [{ serverId: SERVER_A, label: "Laptop", workspaces }],
      groupMode,
      command: { openWorkspace: vi.fn() },
      readyTestId: row("child"),
    });
  }

  it.each(["project", "status", "none"] as const)(
    "filters only declared children independently of background in %s mode",
    async (groupMode) => {
      await mountWorkspaces(groupMode, [
        makeWorkspace({ id: "root", name: "Root" }),
        makeWorkspace({ id: "child", name: "Child", parentWorkspaceId: "root" }),
        makeWorkspace({
          ...projectless,
          id: "scratch",
          name: "Scratch",
          parentWorkspaceId: "gone",
        }),
        makeWorkspace({ ...projectless, id: "other", name: "Other", background: true }),
      ]);
      expect(screen.getByTestId(row("scratch"))).toBeTruthy();
      expect(screen.queryByTestId(row("other"))).toBeNull();

      await act(() => useSidebarViewStore.getState().toggleHideChildWorkspaces());
      expect(screen.getByTestId(row("root"))).toBeTruthy();
      expect(screen.queryByTestId(row("child"))).toBeNull();
      expect(screen.queryByTestId(row("scratch"))).toBeNull();
      expect(screen.queryByTestId(row("other"))).toBeNull();

      await act(() => useSidebarViewStore.getState().toggleBackground());
      expect(screen.getByTestId(row("other"))).toBeTruthy();
      expect(screen.queryByTestId(row("child"))).toBeNull();
      expect(screen.queryByTestId(row("scratch"))).toBeNull();
    },
  );

  it("keeps the display menu available to undo hiding children when only pins remain", async () => {
    const pinnedAt = "2026-12-10T00:00:00.000Z";
    await mountWorkspaces("project", [
      makeWorkspace({ id: "root", name: "Root", pinnedAt }),
      makeWorkspace({ id: "child", name: "Child", parentWorkspaceId: "root" }),
      makeWorkspace({
        ...projectless,
        id: "pin",
        name: "Pin",
        parentWorkspaceId: "root",
        pinnedAt,
      }),
    ]);
    await act(() => useSidebarViewStore.getState().clearHostFilters());
    act(() => screen.getByTestId("sidebar-display-preferences-menu").click());
    const toggle = await screen.findByRole("menuitem", { name: "Hide child workspaces" });
    await act(() => toggle.click());
    expect(screen.queryByTestId(row("child"))).toBeNull();
    expect(screen.queryByTestId(row("pin"))).toBeNull();
    expect(screen.getByTestId(row("root"))).toBeTruthy();
    expect(screen.getByTestId("sidebar-display-preferences-menu")).toBeTruthy();
    await act(() => toggle.click());
    expect(screen.getByTestId(row("child"))).toBeTruthy();
    expect(screen.getByTestId(row("pin"))).toBeTruthy();
  });

  it("restores the last child from Clear filters", async () => {
    await mountWorkspaces("project", [
      makeWorkspace({ id: "child", name: "Child", parentWorkspaceId: "gone" }),
    ]);
    await act(() => useSidebarViewStore.getState().toggleHideChildWorkspaces());
    expect(screen.queryByTestId(row("child"))).toBeNull();
    await act(() => screen.getByTestId("sidebar-empty-clear-filters").click());
    expect(screen.getByTestId(row("child"))).toBeTruthy();
  });
});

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
      it(`orders ack -> cover -> close -> prepare -> open -> usable identically in ${fixture.label}`, async () => {
        const events: string[] = [];
        const focused = { serverId: SERVER_A, workspaceId: "ws-1" };
        const settled: MobilePanelSelection = { target: "agent-list", revision: 1 };
        let revision = 1;
        const opened: Array<{ serverId: string; workspaceId: string }> = [];

        const controller = createWorkspaceSwitch({
          cover: createRecordingSwitchCover(events),
          prepare: (dest) => {
            events.push(`prepare:${dest.serverId}:${dest.workspaceId}`);
            return () => events.push(`release:${dest.serverId}:${dest.workspaceId}`);
          },
          navigate: (dest) => {
            opened.push(dest);
            events.push(`open:${dest.serverId}:${dest.workspaceId}`);
          },
          afterPaint: createManualAfterPaintScheduler(),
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

        // 1. Ack -> dismiss kb -> cover -> close -> prepare -> open IMMEDIATELY at t=0.
        expect(events).toEqual([
          "ack",
          "dismiss-kb",
          "show:1",
          "close:r2",
          `prepare:${fixture.targetServerId}:${fixture.targetWorkspaceId}`,
          `open:${fixture.targetServerId}:${fixture.targetWorkspaceId}`,
        ]);
        expect(opened).toEqual([
          { serverId: fixture.targetServerId, workspaceId: fixture.targetWorkspaceId },
        ]);

        // 2. Layout releases the lease once; local placement keeps the whole screen covered.
        const dest = controller.getOpeningDestination(
          fixture.targetServerId,
          fixture.targetWorkspaceId,
        )!;
        expect(dest).not.toBeNull();
        dest.present({ kind: "waiting", reason: "local" });
        dest.laidOut();
        expect(events).not.toContain("lift:1");
        expect(
          events.filter(
            (e) => e === `release:${fixture.targetServerId}:${fixture.targetWorkspaceId}`,
          ),
        ).toHaveLength(1);

        // 3. A drawable chat lifts the cover in one step.
        dest.present({ kind: "fallthrough", view: "chat" });
        expect(controller.getSnapshot()).toBeNull();
        expect(events.at(-1)).toBe("lift:1");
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

const FOCUSED_PANE = {
  isWorkspaceFocused: true,
  isPaneFocused: true,
  isInteractive: true,
  focusPane: () => {},
};

/** A switch whose destination is the real agent panel. */
function mountAgentPanelSwitch(target: ComponentProps<typeof AgentPanelContent>["target"]) {
  const settledStore = createSettledPanelStore({ target: "agent-list", revision: 1 });
  const container = document.createElement("div");
  container.style.width = "390px";
  container.style.height = "844px";
  container.style.display = "flex";
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });

  let setOpening!: (opening: boolean) => void;
  let begin!: () => void;
  let laidOut!: () => void;
  let getController!: () => ReturnType<typeof useWorkspaceSwitchControllerForTest>;

  function Destination({ opening }: { opening: boolean }) {
    const dest = useWorkspaceSwitchDestination(SERVER_A, "ws-2", opening);
    laidOut = () => dest?.laidOut();
    return (
      <SwitchDestinationProvider value={dest}>
        {opening ? (
          <PaneFocusProvider value={FOCUSED_PANE}>
            <AgentPanelContent
              serverId={SERVER_A}
              workspace={workspaceRef(SERVER_A, "ws-2")}
              target={target}
              surface={UNAVAILABLE_SURFACE}
              isPaneFocused
            />
          </PaneFocusProvider>
        ) : null}
      </SwitchDestinationProvider>
    );
  }

  function Harness() {
    const [opening, updateOpening] = useState(false);
    setOpening = updateOpening;
    const controller = useWorkspaceSwitchControllerForTest()!;
    getController = () => controller;
    begin = () => {
      controller.begin({ serverId: SERVER_A, workspaceId: "ws-2" }, () => {});
    };
    return (
      <WorkspaceSwitchDeck>
        <Destination opening={opening} />
      </WorkspaceSwitchDeck>
    );
  }

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const switchOverrides = createTestSwitchOverrides(() => setOpening(true));
  act(() => {
    root.render(
      <SidebarTestRootProviders compact queryClient={queryClient} command={NOOP_SWITCH_COMMAND}>
        <SettledPanelContext.Provider value={settledStore}>
          <WorkspaceSwitchProvider bindNavigation={false} overrides={switchOverrides}>
            <Harness />
          </WorkspaceSwitchProvider>
        </SettledPanelContext.Provider>
      </SidebarTestRootProviders>,
    );
  });

  const opacityOf = (testId: string) =>
    getComputedStyle(container.querySelector<HTMLElement>(`[data-testid="${testId}"]`)!).opacity;
  return {
    container,
    begin: () => act(() => begin()),
    laidOut: () => act(() => laidOut()),
    switching: () => getController()!.getSnapshot(),
    cover: () => opacityOf("workspace-switch-mask"),
    spinner: () => opacityOf("workspace-switch-indicator-host"),
    find: (testId: string) => container.querySelector(`[data-testid="${testId}"]`),
  };
}

function withCachedDirectoryUnread(state: ReturnType<typeof useSessionStore.getState>) {
  const session = { ...state.sessions[SERVER_A]!, hasRestoredCachedDirectory: false };
  return { sessions: { ...state.sessions, [SERVER_A]: session } };
}

async function seedSwitchTargetHost(): Promise<void> {
  await seedHosts(
    [
      {
        serverId: SERVER_A,
        label: "Host A",
        workspaces: [makeWorkspace({ id: "ws-2", name: "Product" })],
      },
    ],
    { groupMode: "project" },
  );
}

describe("switch cover over a real agent panel", () => {
  it("hands a chat only the host can fill to the body loader", async () => {
    await seedSwitchTargetHost();
    const panel = mountAgentPanelSwitch(UNAVAILABLE_TARGET);
    // The device is still reading its own copy.
    act(() => useSessionStore.setState(withCachedDirectoryUnread));

    panel.begin();
    await expect.poll(() => panel.find("agent-loading")).not.toBeNull();
    panel.laidOut();
    // Still covered once the delayed spinner has arrived.
    await expect.poll(panel.spinner).toBe("1");
    expect(panel.cover()).toBe("1");

    // The device has nothing for this agent, so only the host can answer.
    act(() => useSessionStore.getState().markCachedDirectoryRestored(SERVER_A));
    await expect.poll(panel.cover).toBe("0");
    await expect.poll(panel.spinner).toBe("0");
    expect(
      panel.container.querySelector('[data-testid="agent-loading"] [role="progressbar"]'),
    ).not.toBeNull();
  });

  it("keeps Updating messages off screen until a chat from this device is revealed", async () => {
    await seedSwitchTargetHost();
    const agent = makeAgent("agent-cached");
    act(() => {
      const store = useSessionStore.getState();
      store.setAgents(SERVER_A, new Map([[agent.id, agent]]));
      store.setAgentStreamTail(
        SERVER_A,
        new Map([
          [
            agent.id,
            [{ kind: "user_message", id: "m1", text: "Cached question", timestamp: new Date() }],
          ],
        ]),
      );
      store.setViewedTimelineSync(SERVER_A, PENDING_VIEWED_TIMELINE);
    });
    const panel = mountAgentPanelSwitch({ kind: "agent", agentId: agent.id });
    // Toasts render in the overlay root, outside the panel's container.
    const updatingToast = () => document.querySelector('[data-testid="agent-updating-toast"]');

    panel.begin();
    await expect.poll(() => panel.container.textContent).toContain("Cached question");
    // The spinner arrives late, so the chat has been sitting under the cover since it mounted.
    await expect.poll(panel.spinner).toBe("1");
    expect(panel.cover()).toBe("1");
    expect(updatingToast()).toBeNull();
    expect(panel.find("agent-initial-fill")).toBeNull();

    panel.laidOut();
    await expect.poll(panel.cover).toBe("0");
    await expect.poll(updatingToast).not.toBeNull();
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
    const panel = mountAgentPanelSwitch(UNAVAILABLE_TARGET);

    panel.begin();
    await expect.poll(panel.cover).toBe("1");
    await expect.poll(panel.spinner).toBe("1");
    await expect
      .poll(() => panel.container.textContent)
      .toContain(i18n.t("agentPanel.unavailable.reconnectingTo", { serverLabel: "Offline Host" }));
    expect(panel.switching()?.destination).toEqual({ serverId: SERVER_A, workspaceId: "ws-2" });

    panel.laidOut();
    await expect.poll(panel.switching).toBeNull();
    await expect.poll(panel.cover).toBe("0");
    await expect.poll(panel.spinner).toBe("0");
  });
});

const NOOP_SWITCH_COMMAND: WorkspaceSwitchCommand = { openWorkspace: () => {} };

function CompactSidebarViewport({ children }: PropsWithChildren) {
  return (
    <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
      <ViewportProvider>
        <CompactViewportContext.Provider value>
          <WindowChromeProvider>
            <PortalProvider>
              <DragProvider>{children}</DragProvider>
            </PortalProvider>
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
      const expectedServiceText = i18n.t("sidebar.workspace.status.serviceRunning", {
        name: "dev",
      });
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
    await seedHosts(hosts, { groupMode: "status" });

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
    const routeStore = createMemoryRouteLocationStore(input.initialRoute ?? "/");
    await seedHosts(input.hosts, { groupMode: input.groupMode });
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
        <RouteLocationProvider store={routeStore}>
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
        </RouteLocationProvider>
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
      setRoute: (pathname: string) => act(() => routeStore.setPathname(pathname)),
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
    harness.setRoute(`/h/${SERVER_A}/workspace/ws-2`);
    await expect.poll(() => rowEl("ws-2").getAttribute("aria-selected")).toBe("true");
    expect(rowEl("ws-1").getAttribute("aria-selected")).toBe("false");
    expect(rowEl("ws-3").getAttribute("aria-selected")).toBe("false");
    expect(harness.getVisualRenders()).toBe(0);

    // 2. Mobile drawer closes (active=false), then navigates ws-2 -> ws-3 offscreen.
    harness.setActive(false);
    harness.resetCounts();
    harness.setRoute(`/h/${SERVER_A}/workspace/ws-3`);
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
    harness.setRoute(`/h/${SERVER_A}/workspace/c-1`);
    await expect.poll(() => queryRow("c-1")?.getAttribute("aria-selected")).toBe("true");
    expect(queryRow("c-2")).toBeNull();
    expect(harness.getVisualRenders()).toBe(0);

    // Switch inside collapsed project c-1 -> c-2 offscreen.
    harness.setRoute(`/h/${SERVER_A}/workspace/c-2`);
    await expect.poll(() => queryRow("c-2")?.getAttribute("aria-selected")).toBe("true");
    expect(queryRow("c-1")).toBeNull();
    expect(harness.getVisualRenders()).toBe(0);

    // Switch to promoted overflow row w-8 offscreen: c-2 unpeeks, w-8 promotes above Show more (1 hidden).
    harness.setRoute(`/h/${SERVER_A}/workspace/w-8`);
    await expect.poll(() => queryRow("w-8")?.getAttribute("aria-selected")).toBe("true");
    expect(queryRow("c-2")).toBeNull();
    expect(showMore()?.textContent).toContain("1");
    expect(harness.getVisualRenders()).toBe(0);

    // Reopen drawer: promoted overflow row is already mounted and highlighted on frame 1!
    harness.setActive(true);
    expect(queryRow("w-8")?.getAttribute("aria-selected")).toBe("true");

    // Leave overflow w-8 -> w-1: w-8 unpromotes, Show more returns to 2 hidden, 0 visualStore updates.
    harness.resetCounts();
    harness.setRoute(`/h/${SERVER_A}/workspace/w-1`);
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

describe("pressed workspace row after a runtime theme change", () => {
  afterEach(() => {
    act(() => UnistylesRuntime.setTheme("light"));
  });

  for (const [from, to] of [
    ["light", "dark"],
    ["dark", "light"],
  ] as const) {
    it(`fills with the ${to} selection color after switching from ${from}`, async () => {
      act(() => UnistylesRuntime.setTheme(from));
      const rowTestId = `sidebar-workspace-row-${SERVER_A}:ws-2`;
      const container = await mountSidebarWithCommand({
        compact: true,
        hosts: SIX_CELL_FIXTURES.project.regular.hosts,
        groupMode: "project",
        command: { openWorkspace: () => {} },
        readyTestId: rowTestId,
      });
      const row = container.querySelector<HTMLElement>(`[data-testid="${rowTestId}"]`)!;

      act(() => UnistylesRuntime.setTheme(to));
      act(() => {
        fireEvent.mouseDown(row, { button: 0 });
      });

      const selected = toCssColor(
        document.body,
        UnistylesRuntime.getTheme().colors.surfaceSidebarSelected,
      );
      await expect.poll(() => getComputedStyle(row).backgroundColor).toBe(selected);
      act(() => {
        fireEvent.mouseUp(row, { button: 0 });
      });
    });
  }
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
