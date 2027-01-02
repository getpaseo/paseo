import React, {
  createContext,
  memo,
  useContext,
  useEffect,
  useLayoutEffect,
  type ComponentType,
  type ReactNode,
} from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useLocalSearchParams } from "expo-router";
import {
  BaseNavigationContainer,
  createNavigationContainerRef,
  NavigationIndependentTree,
  useIsFocused,
  useNavigation,
  usePreventRemove,
  useRoute,
  type NavigationContainerRefWithCurrent,
  type ParamListBase,
} from "expo-router/react-navigation";
import { useActionRegistry } from "@/actions";
import { CoreActionsProvider } from "@/core-actions";
import {
  resolveAppShellSelectedWorkspace,
  useAppShellActions,
} from "@/core-actions/internal/app-shell-actions";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { useGlobalWorkspaceArchiveAction } from "@/hooks/use-global-workspace-archive-action";
import { useGlobalWorkspacePinAction } from "@/hooks/use-global-workspace-pin-action";
import { useWorkspaceExplorerGestureEnabled } from "@/mobile-panels/explorer-open-gesture";
import { HostRouteProvider, useHostRouteServerId } from "@/navigation/host-route-context";
import { resolveStartupRoute } from "@/navigation/host-runtime-bootstrap";
import {
  createMemoryRouteLocationStore,
  deriveRouteLocationFromPathname,
  RouteLocationProvider,
  useActiveWorkspaceSelection,
  useAppChromeRouteSlice,
  useGetCurrentRouteLocation,
  useIsSettingsRoute,
  useIsStartupIndexRoute,
  useIsWorkspaceRoute,
  useRouteHostId,
} from "@/navigation/route-location";
import {
  createInitialHostWorkspaceState,
  createRealStack,
  EMPTY_LOCAL_PARAMS,
} from "@/navigation/route-location/testing";
import {
  getCurrentRouteLocation,
  getFocusedWorkspaceSelection,
  navigateToHostWorkspaceRoute,
  registerWorkspaceRouteNavigationRef,
} from "@/navigation/workspace-route-navigation";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import {
  PresentedWorkspaceProvider,
  useDeckWorkspace,
} from "@/screens/workspace/presented-workspace";
import { useHostWorkspaceRoute } from "@/screens/workspace/use-host-workspace-route";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import {
  getLastWorkspaceSelection,
  navigateToWorkspace,
  recordCommittedWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import {
  expectPassiveEffectsAfterTaskEnd,
  flushScheduler,
  markCommitTaskEnd,
} from "@/test/scheduler-split";
import { seedSessionWorkspaces } from "@/test/seed-session";
import {
  buildHostWorkspaceOpenRoute,
  buildHostWorkspaceRoute,
  encodeWorkspaceIdForPathSegment,
} from "@/utils/host-routes";
import type { WorkspaceRef } from "@/workspace/ref";
import {
  isWorkspaceArchiveAttemptPending,
  subscribeWorkspaceArchiveAttempts,
} from "@/workspace/workspace-archive";
import { WorkspaceRenameHost } from "@/components/workspace-rename-host";
import { workspaceMruStore } from "@/workspace-switcher/mru";

const RootStack = createRealStack();
const HostStack = createRealStack();

function getParamValue(value: string | string[] | undefined): string {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return typeof value[0] === "string" ? value[0].trim() : "";
  return "";
}

interface WorkspaceLeafObservation {
  readonly activeSelection: WorkspaceRef | null;
  readonly isFocused: boolean;
  readonly routeServerId: string | null;
  readonly rawWorkspaceId: string;
}

interface TestRouterHarnessRuntime {
  readonly knownHosts: readonly { serverId: string }[];
  readonly navigationRef: NavigationContainerRefWithCurrent<ReactNavigation.RootParamList>;
  readonly registerGlobalRef: boolean;
  readonly preventRemoveListeners: Set<() => void>;
  getPreventSettingsRemove(): boolean;
  getPreventNewRemove(): boolean;
  onPreventRemoveTriggered?: () => void;
  onPreventNewRemoveTriggered?: () => void;
  onWorkspaceLeafRender?: (obs: WorkspaceLeafObservation) => void;
  onWorkspaceLeafLayout?: (obs: WorkspaceLeafObservation) => void;
  onDeckWorkspaceRender?: (workspace: WorkspaceRef | null) => void;
  deckEvents?: string[];
}

const TestRouterHarnessContext = createContext<TestRouterHarnessRuntime | null>(null);

function EmptyScreen() {
  return null;
}

const DeckContentProbe = memo(function DeckContentProbe({
  workspace,
  onRender,
  events,
}: {
  workspace: WorkspaceRef | null;
  onRender?: (workspace: WorkspaceRef | null) => void;
  events?: string[];
}) {
  onRender?.(workspace);

  useLayoutEffect(() => {
    if (!events || !workspace) return;
    events.push(`layout:${workspace.workspaceId}`);
    markCommitTaskEnd(events, `task-end:${workspace.workspaceId}`);
  }, [events, workspace]);

  useEffect(() => {
    if (!events || !workspace) return;
    events.push(`passive-mount:${workspace.workspaceId}`);
    return () => {
      events.push(`passive-unmount:${workspace.workspaceId}`);
    };
  }, [events, workspace]);

  return null;
});

function WorkspaceLeafScreen() {
  const harness = useContext(TestRouterHarnessContext)!;
  const routeServerId = useHostRouteServerId();
  const isRouteFocused = useIsFocused();
  const params = useLocalSearchParams<{ workspaceId?: string | string[] }>();
  // Exercise the exact production matched-route hook (decoding, focus gating, and ?open= handoff).
  const activeWorkspace = useHostWorkspaceRoute();
  const deckWorkspace = useDeckWorkspace(activeWorkspace);
  const rawWorkspaceId = getParamValue(params.workspaceId);

  harness.onWorkspaceLeafRender?.({
    activeSelection: activeWorkspace,
    isFocused: isRouteFocused,
    routeServerId,
    rawWorkspaceId,
  });

  // Runs right after useHostWorkspaceRoute's own useLayoutEffect in the same commit layout pass.
  useLayoutEffect(() => {
    harness.onWorkspaceLeafLayout?.({
      activeSelection: activeWorkspace,
      isFocused: isRouteFocused,
      routeServerId,
      rawWorkspaceId,
    });
  });

  if (harness.onDeckWorkspaceRender || harness.deckEvents) {
    return (
      <DeckContentProbe
        workspace={deckWorkspace}
        onRender={harness.onDeckWorkspaceRender}
        events={harness.deckEvents}
      />
    );
  }

  return null;
}

function HostLayoutScreen() {
  const harness = useContext(TestRouterHarnessContext)!;
  const navigation = useNavigation();
  const route = useRoute();
  const params = (route.params ?? EMPTY_LOCAL_PARAMS) as { serverId?: unknown };
  const routeServerId = typeof params.serverId === "string" ? params.serverId : null;
  const startupRoute = resolveStartupRoute({
    route: { kind: "host", serverId: routeServerId },
    startupBlocker: { kind: "none" },
    hostRegistryStatus: "ready",
    hosts: harness.knownHosts,
  });

  useLayoutEffect(() => {
    if (startupRoute.kind === "redirect") {
      const hrefPath =
        typeof startupRoute.href === "string" ? startupRoute.href : startupRoute.href.pathname;
      const targetScreen = hrefPath.startsWith("/welcome") ? "welcome" : "new";
      (navigation as unknown as { navigate: (name: string) => void }).navigate(targetScreen);
    }
  }, [navigation, startupRoute]);

  if (startupRoute.kind === "redirect" || !routeServerId) {
    return null;
  }

  return (
    <HostRouteProvider serverId={routeServerId}>
      <HostStack.Navigator initialRouteName="workspace/[workspaceId]/index">
        <HostStack.Screen name="workspace/[workspaceId]/index" component={WorkspaceLeafScreen} />
        <HostStack.Screen name="index" component={EmptyScreen} />
      </HostStack.Navigator>
    </HostRouteProvider>
  );
}

function SettingsScreen() {
  const harness = useContext(TestRouterHarnessContext)!;
  const [, forceRender] = React.useState(0);
  useEffect(() => {
    const listener = () => forceRender((n) => n + 1);
    harness.preventRemoveListeners.add(listener);
    return () => {
      harness.preventRemoveListeners.delete(listener);
    };
  }, [harness]);
  usePreventRemove(harness.getPreventSettingsRemove(), () => {
    harness.onPreventRemoveTriggered?.();
  });
  return null;
}

function NewWorkspaceScreen() {
  const harness = useContext(TestRouterHarnessContext)!;
  const [, forceRender] = React.useState(0);
  useEffect(() => {
    const listener = () => forceRender((n) => n + 1);
    harness.preventRemoveListeners.add(listener);
    return () => {
      harness.preventRemoveListeners.delete(listener);
    };
  }, [harness]);
  usePreventRemove(harness.getPreventNewRemove(), () => {
    harness.onPreventNewRemoveTriggered?.();
  });
  return null;
}

function RefBridge() {
  const harness = useContext(TestRouterHarnessContext)!;
  useLayoutEffect(() => {
    if (!harness.registerGlobalRef) return;
    return registerWorkspaceRouteNavigationRef(harness.navigationRef);
  }, [harness]);
  return null;
}

interface TestRouterAppOptions {
  knownHosts?: readonly string[];
  initialServerId?: string;
  initialWorkspaceId?: string;
  initialOpen?: string;
  onContainerStateChange?: (state: unknown) => void;
  preventSettingsRemove?: boolean;
  preventNewRemove?: boolean;
  onPreventRemoveTriggered?: () => void;
  onPreventNewRemoveTriggered?: () => void;
  onWorkspaceLeafRender?: (obs: WorkspaceLeafObservation) => void;
  onWorkspaceLeafLayout?: (obs: WorkspaceLeafObservation) => void;
  onDeckWorkspaceRender?: (workspace: WorkspaceRef | null) => void;
  onRootStackRender?: React.ProfilerOnRenderCallback;
  deckEvents?: string[];
  onCommitActiveWorkspace?: (selection: { serverId: string; workspaceId: string }) => void;
  shellChildren?: ReactNode;
  registerGlobalRef?: boolean;
}

function createTestRouterHarnessRuntime(input: {
  knownHosts: readonly { serverId: string }[];
  navigationRef: NavigationContainerRefWithCurrent<ReactNavigation.RootParamList>;
  registerGlobalRef: boolean;
  preventRemoveListeners: Set<() => void>;
  getPreventSettingsRemove: () => boolean;
  getPreventNewRemove: () => boolean;
  onPreventRemoveTriggered?: () => void;
  onPreventNewRemoveTriggered?: () => void;
  onWorkspaceLeafRender?: (obs: WorkspaceLeafObservation) => void;
  onWorkspaceLeafLayout?: (obs: WorkspaceLeafObservation) => void;
  onDeckWorkspaceRender?: (workspace: WorkspaceRef | null) => void;
  deckEvents?: string[];
}): TestRouterHarnessRuntime {
  return input;
}

function getCommittedRouteParams(
  navigationRef: NavigationContainerRefWithCurrent<ReactNavigation.RootParamList>,
): Record<string, unknown> | undefined {
  const route = navigationRef.getCurrentRoute() as { params?: Record<string, unknown> } | undefined;
  return route?.params;
}

function createValueBucket(): { value: string | null } {
  return { value: null };
}

function mountRealPaseoRouter(options: TestRouterAppOptions = {}) {
  const initialServerId = options.initialServerId ?? "srv-1";
  const initialWorkspaceId = options.initialWorkspaceId ?? "ws-1";
  const knownHosts = (options.knownHosts ?? [initialServerId]).map((serverId) => ({ serverId }));
  const navigationRef =
    createNavigationContainerRef<ParamListBase>() as unknown as NavigationContainerRefWithCurrent<ReactNavigation.RootParamList>;

  let preventSettingsRemoveRef = options.preventSettingsRemove ?? false;
  let preventNewRemoveRef = options.preventNewRemove ?? false;
  const preventRemoveListeners = new Set<() => void>();

  const runtime = createTestRouterHarnessRuntime({
    knownHosts,
    navigationRef,
    registerGlobalRef: options.registerGlobalRef !== false,
    preventRemoveListeners,
    getPreventSettingsRemove: () => preventSettingsRemoveRef,
    getPreventNewRemove: () => preventNewRemoveRef,
    onPreventRemoveTriggered: options.onPreventRemoveTriggered,
    onPreventNewRemoveTriggered: options.onPreventNewRemoveTriggered,
    onWorkspaceLeafRender: options.onWorkspaceLeafRender,
    onWorkspaceLeafLayout: options.onWorkspaceLeafLayout,
    onDeckWorkspaceRender: options.onDeckWorkspaceRender,
    deckEvents: options.deckEvents,
  });

  const initialState = createInitialHostWorkspaceState(initialServerId, initialWorkspaceId);
  if (options.initialOpen !== undefined) {
    Object.assign(initialState.routes[0]!.params.params, { open: options.initialOpen });
  }
  const rootStackElement = (
    <RootStack.Navigator initialRouteName="h/[serverId]">
      <RootStack.Screen name="index" component={EmptyScreen} />
      <RootStack.Screen name="h/[serverId]" component={HostLayoutScreen} />
      <RootStack.Screen name="settings/[section]" component={SettingsScreen} />
      <RootStack.Screen name="new" component={NewWorkspaceScreen} />
      <RootStack.Screen name="schedules" component={EmptyScreen} />
    </RootStack.Navigator>
  );
  const profiledRootStack = options.onRootStackRender ? (
    <React.Profiler id="root-stack" onRender={options.onRootStackRender}>
      {rootStackElement}
    </React.Profiler>
  ) : (
    rootStackElement
  );

  const rendered = render(
    <TestRouterHarnessContext.Provider value={runtime}>
      <NavigationIndependentTree>
        <BaseNavigationContainer
          ref={navigationRef as never}
          initialState={initialState as never}
          onStateChange={options.onContainerStateChange}
        >
          <RouteLocationProvider onCommitActiveWorkspace={options.onCommitActiveWorkspace}>
            <PresentedWorkspaceProvider>
              <RefBridge />
              {options.shellChildren}
              {profiledRootStack}
            </PresentedWorkspaceProvider>
          </RouteLocationProvider>
        </BaseNavigationContainer>
      </NavigationIndependentTree>
    </TestRouterHarnessContext.Provider>,
  );

  return {
    navigationRef,
    rendered,
    setPreventSettingsRemove(next: boolean) {
      preventSettingsRemoveRef = next;
      act(() => {
        for (const listener of preventRemoveListeners) listener();
      });
    },
    setPreventNewRemove(next: boolean) {
      preventNewRemoveRef = next;
      act(() => {
        for (const listener of preventRemoveListeners) listener();
      });
    },
    pushSettings(section = "general") {
      act(() => {
        (
          navigationRef as unknown as {
            navigate: (name: string, params?: Record<string, unknown>) => void;
          }
        ).navigate("settings/[section]", { section });
      });
    },
    pushNewWorkspace() {
      act(() => {
        (
          navigationRef as unknown as {
            navigate: (name: string) => void;
          }
        ).navigate("new");
      });
    },
    unmount() {
      rendered.unmount();
    },
  };
}

function MemProbe({ bucket }: { bucket: { value: string | null } }) {
  bucket.value = useActiveWorkspaceSelection()?.workspaceId ?? null;
  return null;
}

const NOOP = () => {};
const TEST_TOAST_API = {
  show: () => NOOP,
  copied: NOOP,
  error: NOOP,
  info: NOOP,
} as unknown as Parameters<typeof ToastApiProvider>[0]["api"];

function makeLiveWorkspaceDescriptor(id: string): WorkspaceDescriptor {
  return {
    id,
    name: id,
    projectId: "prj-1",
    projectDisplayName: "paseo",
    projectRootPath: "/tmp/paseo",
    workspaceDirectory: `/tmp/paseo/${id}`,
    worktreeSlug: id,
    projectKind: "git",
    workspaceKind: "local_checkout",
    status: "done",
    diffStat: null,
    scripts: [],
    createdAt: null,
    lastUserMessageAt: null,
    statusEnteredAt: new Date("2026-12-01T00:00:00.000Z"),
    archivingAt: null,
    background: false,
  };
}

function recordNavigationPhases(phases: string[]): React.ProfilerOnRenderCallback {
  return (_, phase) => phases.push(phase);
}

describe("RouteLocationProvider + real StackRouter integration", () => {
  afterEach(() => {
    cleanup();
    useWorkspaceLayoutStore.setState({ pendingOpenByWorkspace: {} });
    useKeyboardShortcutsStore.setState({ sidebarShortcutWorkspaceTargets: [] });
    useSessionStore.getState().clearSession("srv-1");
  });

  it("commits the navigation container once when a dispatch already set the route", () => {
    const navigation = createNavigationContainerRef<{ first: undefined; second: undefined }>();
    const phases: string[] = [];
    render(
      <NavigationIndependentTree>
        <React.Profiler id="navigation" onRender={recordNavigationPhases(phases)}>
          <BaseNavigationContainer ref={navigation}>
            <RootStack.Navigator initialRouteName="first">
              <RootStack.Screen name="first" component={EmptyScreen} />
              <RootStack.Screen name="second" component={EmptyScreen} />
            </RootStack.Navigator>
          </BaseNavigationContainer>
        </React.Profiler>
      </NavigationIndependentTree>,
    );
    phases.length = 0;
    act(() => navigation.navigate("second"));
    expect(navigation.getCurrentRoute()?.name).toBe("second");
    expect(phases).toEqual(["update"]);
  });

  it("causes 0 renders on narrow shell/chrome predicates during same-host REPLACE_PARAMS WS1 -> WS2", () => {
    const counts = {
      isWorkspace: 0,
      isSettings: 0,
      routeHostId: 0,
      chromeSlice: 0,
      startupIndex: 0,
      activeWorkspace: 0,
    };

    const IsWorkspaceProbe = memo(function IsWorkspaceProbe() {
      const value = useIsWorkspaceRoute();
      counts.isWorkspace += 1;
      void value;
      return null;
    });
    const IsSettingsProbe = memo(function IsSettingsProbe() {
      const value = useIsSettingsRoute();
      counts.isSettings += 1;
      void value;
      return null;
    });
    const RouteHostProbe = memo(function RouteHostProbe() {
      const value = useRouteHostId();
      counts.routeHostId += 1;
      void value;
      return null;
    });
    const ChromeSliceProbe = memo(function ChromeSliceProbe() {
      const value = useAppChromeRouteSlice();
      counts.chromeSlice += 1;
      void value;
      return null;
    });
    const StartupIndexProbe = memo(function StartupIndexProbe() {
      const value = useIsStartupIndexRoute();
      counts.startupIndex += 1;
      void value;
      return null;
    });
    let latestActive: { serverId: string; workspaceId: string } | null = null;
    const ActiveWorkspaceProbe = memo(function ActiveWorkspaceProbe() {
      latestActive = useActiveWorkspaceSelection();
      counts.activeWorkspace += 1;
      return null;
    });

    const app = mountRealPaseoRouter({
      initialServerId: "srv-1",
      initialWorkspaceId: "ws-1",
      shellChildren: (
        <>
          <IsWorkspaceProbe />
          <IsSettingsProbe />
          <RouteHostProbe />
          <ChromeSliceProbe />
          <StartupIndexProbe />
          <ActiveWorkspaceProbe />
        </>
      ),
    });

    expect(latestActive).toEqual({ serverId: "srv-1", workspaceId: "ws-1" });

    counts.isWorkspace = 0;
    counts.isSettings = 0;
    counts.routeHostId = 0;
    counts.chromeSlice = 0;
    counts.startupIndex = 0;
    counts.activeWorkspace = 0;

    act(() => {
      navigateToHostWorkspaceRoute(buildHostWorkspaceRoute("srv-1", "ws-2"));
    });

    expect(latestActive).toEqual({ serverId: "srv-1", workspaceId: "ws-2" });
    expect(getCurrentRouteLocation().activeWorkspace).toEqual({
      serverId: "srv-1",
      workspaceId: "ws-2",
    });
    expect(counts.isWorkspace).toBe(0);
    expect(counts.isSettings).toBe(0);
    expect(counts.routeHostId).toBe(0);
    expect(counts.chromeSlice).toBe(0);
    expect(counts.startupIndex).toBe(0);
    expect(counts.activeWorkspace).toBe(1);

    app.unmount();
  });

  it("P0 #1: Settings usePreventRemove(true) veto keeps activeWorkspace null, lastWorkspaceSelectionStore unchanged, and workspace leaf unfocused", () => {
    let vetoCount = 0;
    let latestActive: { serverId: string; workspaceId: string } | null = null;
    const leafObservations: WorkspaceLeafObservation[] = [];

    function ActiveProbe() {
      latestActive = useActiveWorkspaceSelection();
      return null;
    }

    const app = mountRealPaseoRouter({
      initialServerId: "srv-1",
      initialWorkspaceId: "ws-1",
      preventSettingsRemove: true,
      onPreventRemoveTriggered: () => {
        vetoCount += 1;
      },
      onWorkspaceLeafRender: (obs) => {
        leafObservations.push(obs);
      },
      onCommitActiveWorkspace: recordCommittedWorkspaceSelection,
      shellChildren: <ActiveProbe />,
    });

    expect(latestActive).toEqual({ serverId: "srv-1", workspaceId: "ws-1" });
    expect(getLastWorkspaceSelection()).toEqual({ serverId: "srv-1", workspaceId: "ws-1" });

    app.pushSettings("general");
    expect(latestActive).toBeNull();
    expect(leafObservations.at(-1)?.isFocused).toBe(false);
    expect(leafObservations.at(-1)?.activeSelection).toBeNull();

    // Attempt to navigate to ws-2 while Settings has unsaved changes (usePreventRemove=true).
    act(() => {
      navigateToWorkspace({ serverId: "srv-1", workspaceId: "ws-2" });
    });

    expect(vetoCount).toBe(1);
    expect(latestActive).toBeNull();
    expect(getLastWorkspaceSelection()).toEqual({ serverId: "srv-1", workspaceId: "ws-1" });
    expect(leafObservations.at(-1)?.isFocused).toBe(false);
    expect(leafObservations.at(-1)?.activeSelection).toBeNull();
    expect(getFocusedWorkspaceSelection()).toBeNull();

    app.unmount();
  });

  it("P0 #3: /h/srv-1/workspace/ws-2?open=agent:a2 from ws-1 opens a2 strictly in ws-2 in Commit 1's layout pass and clears open", () => {
    useWorkspaceLayoutStore.setState({ pendingOpenByWorkspace: {} });
    let firstWs2LayoutPending: Record<string, unknown> | null = null;
    const app = mountRealPaseoRouter({
      initialServerId: "srv-1",
      initialWorkspaceId: "ws-1",
      onWorkspaceLeafLayout: (obs) => {
        if (obs.activeSelection?.key === "srv-1:ws-2" && firstWs2LayoutPending === null) {
          // Snapshot immediately in ws-2's very first layout commit after useHostWorkspaceRoute runs.
          // Deferring the handoff to a later effect/commit leaves ws-2 absent here and fails.
          firstWs2LayoutPending = {
            ...useWorkspaceLayoutStore.getState().pendingOpenByWorkspace,
          };
        }
      },
    });

    act(() => {
      navigateToHostWorkspaceRoute(buildHostWorkspaceOpenRoute("srv-1", "ws-2", "agent:a2"));
    });

    expect(firstWs2LayoutPending).not.toBeNull();
    expect(firstWs2LayoutPending?.["srv-1:ws-1"]).toBeUndefined();
    expect(firstWs2LayoutPending?.["srv-1:ws-2"]).toMatchObject({
      workspaceKey: "srv-1:ws-2",
      target: { kind: "agent", agentId: "a2" },
      pin: true,
    });
    expect(getCurrentRouteLocation().focusedParams.open).toBeUndefined();

    app.unmount();
  });

  it("cold launch directly onto /h/srv-1/workspace/ws-1?open=agent:a1 opens a1 in Commit 1 layout and clears open in a post-mount state change", async () => {
    useWorkspaceLayoutStore.setState({ pendingOpenByWorkspace: {} });
    let firstWs1LayoutPending: Record<string, unknown> | null = null;
    const observedPostMountStates: unknown[] = [];

    const app = mountRealPaseoRouter({
      initialServerId: "srv-1",
      initialWorkspaceId: "ws-1",
      initialOpen: "agent:a1",
      onWorkspaceLeafLayout: (obs) => {
        if (obs.activeSelection?.key === "srv-1:ws-1" && firstWs1LayoutPending === null) {
          firstWs1LayoutPending = {
            ...useWorkspaceLayoutStore.getState().pendingOpenByWorkspace,
          };
        }
      },
      onContainerStateChange: (state) => {
        observedPostMountStates.push(state);
      },
    });

    expect(firstWs1LayoutPending).not.toBeNull();
    expect(firstWs1LayoutPending?.["srv-1:ws-1"]).toMatchObject({
      workspaceKey: "srv-1:ws-1",
      target: { kind: "agent", agentId: "a1" },
      pin: true,
    });

    await act(async () => {
      await Promise.resolve();
    });

    // Clearing `?open=` after the nested Stack's initial mount emits a post-mount state change
    // with `open: undefined`, letting Expo Router's `useLinking` update `history.get(0).path`.
    expect(observedPostMountStates.length).toBeGreaterThan(0);
    expect(getCurrentRouteLocation().focusedParams.open).toBeUndefined();
    expect(getCommittedRouteParams(app.navigationRef)?.open).toBeUndefined();

    app.unmount();
  });

  it("P0 #6: two independent RouteLocationProvider trees in the same test do not bleed state", () => {
    let activeA: { serverId: string; workspaceId: string } | null = null;
    let activeB: { serverId: string; workspaceId: string } | null = null;
    let getterA!: () => ReturnType<typeof getCurrentRouteLocation>;
    let getterB!: () => ReturnType<typeof getCurrentRouteLocation>;

    const ProbeA: ComponentType = () => {
      activeA = useActiveWorkspaceSelection();
      getterA = useGetCurrentRouteLocation();
      return null;
    };
    const ProbeB: ComponentType = () => {
      activeB = useActiveWorkspaceSelection();
      getterB = useGetCurrentRouteLocation();
      return null;
    };

    const appA = mountRealPaseoRouter({
      knownHosts: ["srv-a"],
      initialServerId: "srv-a",
      initialWorkspaceId: "ws-a1",
      registerGlobalRef: false,
      shellChildren: <ProbeA />,
    });
    const appB = mountRealPaseoRouter({
      knownHosts: ["srv-b"],
      initialServerId: "srv-b",
      initialWorkspaceId: "ws-b1",
      registerGlobalRef: false,
      shellChildren: <ProbeB />,
    });

    expect(activeA).toEqual({ serverId: "srv-a", workspaceId: "ws-a1" });
    expect(activeB).toEqual({ serverId: "srv-b", workspaceId: "ws-b1" });

    // Mutate only appA's navigator directly -> appB stays completely untouched.
    act(() => {
      const rootState = appA.navigationRef.getRootState() as {
        routes: Array<{ state?: { key: string; routes: Array<{ key: string }> } }>;
      };
      const hostStack = rootState.routes[0].state!;
      appA.navigationRef.dispatch({
        type: "REPLACE_PARAMS",
        target: hostStack.key,
        source: hostStack.routes[0].key,
        payload: { params: { serverId: "srv-a", workspaceId: "ws-a2" } },
      } as never);
    });

    expect(activeA).toEqual({ serverId: "srv-a", workspaceId: "ws-a2" });
    expect(getterA().activeWorkspace).toEqual({ serverId: "srv-a", workspaceId: "ws-a2" });
    expect(activeB).toEqual({ serverId: "srv-b", workspaceId: "ws-b1" });
    expect(getterB().activeWorkspace).toEqual({ serverId: "srv-b", workspaceId: "ws-b1" });

    // Also verify memory stores stay strictly isolated per tree.
    const memA = createMemoryRouteLocationStore("/h/mem-a/workspace/w1");
    const memB = createMemoryRouteLocationStore("/h/mem-b/workspace/w2");
    const readA = createValueBucket();
    const readB = createValueBucket();
    const memView = render(
      <>
        <RouteLocationProvider store={memA}>
          <MemProbe bucket={readA} />
        </RouteLocationProvider>
        <RouteLocationProvider store={memB}>
          <MemProbe bucket={readB} />
        </RouteLocationProvider>
      </>,
    );
    expect(readA.value).toBe("w1");
    expect(readB.value).toBe("w2");
    act(() => memA.setPathname("/h/mem-a/workspace/w9"));
    expect(readA.value).toBe("w9");
    expect(readB.value).toBe("w2");

    memView.unmount();
    appA.unmount();
    appB.unmount();
  });

  it("P1 #2: returning from /settings to WS1 or WS2 passes non-null activeSelection on Render 1 with zero null flash", () => {
    const observations: WorkspaceLeafObservation[] = [];
    const app = mountRealPaseoRouter({
      initialServerId: "srv-1",
      initialWorkspaceId: "ws-1",
      onWorkspaceLeafRender: (obs) => observations.push(obs),
    });

    app.pushSettings("general");
    observations.length = 0;

    // Return to same workspace WS1
    act(() => {
      navigateToHostWorkspaceRoute(buildHostWorkspaceRoute("srv-1", "ws-1"));
    });
    expect(observations.length).toBeGreaterThan(0);
    expect(observations[0]?.isFocused).toBe(true);
    expect(observations[0]?.activeSelection?.key).toBe("srv-1:ws-1");
    expect(observations.some((obs) => obs.isFocused && obs.activeSelection === null)).toBe(false);

    // Go back to settings, then return to DIFFERENT workspace WS2
    app.pushSettings("appearance");
    observations.length = 0;

    act(() => {
      navigateToHostWorkspaceRoute(buildHostWorkspaceRoute("srv-1", "ws-2"));
    });
    expect(observations.length).toBeGreaterThan(0);
    expect(observations.some((obs) => obs.isFocused && obs.activeSelection === null)).toBe(false);
    expect(observations.at(-1)?.activeSelection?.key).toBe("srv-1:ws-2");

    app.unmount();
  });

  it("P1 #4: cross-host switch updates HostRouteProvider before leaf renders hostB/ws2, and unknown host redirects to /new", () => {
    const observations: WorkspaceLeafObservation[] = [];
    const app = mountRealPaseoRouter({
      knownHosts: ["host-a", "host-b"],
      initialServerId: "host-a",
      initialWorkspaceId: "ws-1",
      onWorkspaceLeafRender: (obs) => observations.push(obs),
    });

    observations.length = 0;
    act(() => {
      navigateToHostWorkspaceRoute(buildHostWorkspaceRoute("host-b", "ws-2"));
    });

    // Never rendered ws-2 under HostRouteProvider("host-a")!
    expect(
      observations.some(
        (obs) => obs.routeServerId === "host-a" && obs.activeSelection?.workspaceId === "ws-2",
      ),
    ).toBe(false);
    expect(observations.at(-1)?.routeServerId).toBe("host-b");
    expect(observations.at(-1)?.activeSelection?.key).toBe("host-b:ws-2");

    // Unknown host-c must redirect to /new without mounting host-c leaf.
    observations.length = 0;
    act(() => {
      navigateToHostWorkspaceRoute(buildHostWorkspaceRoute("host-c", "ws-3"));
    });
    expect(observations.some((obs) => obs.routeServerId === "host-c")).toBe(false);
    expect(getCurrentRouteLocation().pathname).toBe("/new");
    expect(getCurrentRouteLocation().activeWorkspace).toBeNull();

    app.unmount();
  });

  it("P2 #1 & P2 #2: imperative reader returns null on /settings after a jump, and commit persistence fires strictly once per switch", async () => {
    const commitSpy = vi.fn((selection: { serverId: string; workspaceId: string }) => {
      recordCommittedWorkspaceSelection(selection);
    });
    let getLocation!: () => ReturnType<typeof getCurrentRouteLocation>;

    function MultipleActiveSubscribers() {
      // Mount 4 independent subscribers; persistence must still fire strictly once per switch.
      useActiveWorkspaceSelection();
      useActiveWorkspaceSelection();
      useActiveWorkspaceSelection();
      useActiveWorkspaceSelection();
      getLocation = useGetCurrentRouteLocation();
      return null;
    }

    const app = mountRealPaseoRouter({
      initialServerId: "srv-1",
      initialWorkspaceId: "ws-1",
      onCommitActiveWorkspace: commitSpy,
      shellChildren: <MultipleActiveSubscribers />,
    });

    expect(commitSpy).toHaveBeenCalledTimes(1);
    expect(commitSpy).toHaveBeenLastCalledWith({ serverId: "srv-1", workspaceId: "ws-1" });

    // Jump to ws-2 -> live location updates immediately; commit persistence fires strictly once
    // when deferred REPLACE_PARAMS commits.
    act(() => {
      navigateToWorkspace({ serverId: "srv-1", workspaceId: "ws-2" });
    });
    expect(getLocation().activeWorkspace).toEqual({ serverId: "srv-1", workspaceId: "ws-2" });
    await flushScheduler();
    expect(commitSpy).toHaveBeenCalledTimes(2);
    expect(commitSpy).toHaveBeenLastCalledWith({ serverId: "srv-1", workspaceId: "ws-2" });
    expect(workspaceMruStore.getOrder()[0]).toEqual({
      serverId: "srv-1",
      workspaceId: "ws-2",
    });

    // Open /settings after the jump -> imperative reader returns null (no stale jumpedWorkspaceRef).
    app.pushSettings("general");
    expect(getLocation().pathname).toBe("/settings/general");
    expect(getLocation().activeWorkspace).toBeNull();
    expect(commitSpy).toHaveBeenCalledTimes(2);

    app.unmount();
  });

  it("round-trips special-character and b64_ opaque workspace IDs identically through REPLACE_PARAMS -> useLocalSearchParams", async () => {
    const specialId = "/Users/dev/my project (v2)/feat#1 & café";
    const encoded = encodeWorkspaceIdForPathSegment(specialId);
    expect(encoded.startsWith("b64_")).toBe(true);

    const observations: WorkspaceLeafObservation[] = [];
    let latestActive: { serverId: string; workspaceId: string } | null = null;
    function ActiveProbe() {
      latestActive = useActiveWorkspaceSelection();
      return null;
    }

    const app = mountRealPaseoRouter({
      initialServerId: "srv-1",
      initialWorkspaceId: "ws-1",
      onWorkspaceLeafRender: (obs) => observations.push(obs),
      shellChildren: <ActiveProbe />,
    });

    act(() => {
      navigateToHostWorkspaceRoute(buildHostWorkspaceRoute("srv-1", specialId));
    });

    // Live route location updates immediately before deferred REPLACE_PARAMS commits.
    expect(latestActive).toEqual({ serverId: "srv-1", workspaceId: specialId });
    expect(getFocusedWorkspaceSelection()).toEqual({ serverId: "srv-1", workspaceId: specialId });

    await flushScheduler();

    expect(observations.at(-1)?.rawWorkspaceId).toBe(encoded);
    expect(observations.at(-1)?.activeSelection).toEqual({
      serverId: "srv-1",
      workspaceId: specialId,
      key: `srv-1:${specialId}`,
    });
    expect(latestActive).toEqual({ serverId: "srv-1", workspaceId: specialId });
    expect(getFocusedWorkspaceSelection()).toEqual({ serverId: "srv-1", workspaceId: specialId });

    app.unmount();
  });

  it("P1 #1: rapid double cross-host workspace.next advances past pending POP_TO before child-state flush without leaking onto /settings", () => {
    useKeyboardShortcutsStore.setState({
      sidebarShortcutWorkspaceTargets: [
        { serverId: "host-a", workspaceId: "ws-1" },
        { serverId: "host-b", workspaceId: "ws-2" },
        { serverId: "host-b", workspaceId: "ws-3" },
      ],
    });

    let dispatchAction!: (actionId: string) => boolean;
    function AppShellActionBridge() {
      useAppShellActions({
        isMobile: false,
        toggleAgentList: NOOP,
        cycleTheme: NOOP,
      });
      const actions = useActionRegistry();
      dispatchAction = (actionId) => actions.dispatch(actionId);
      return null;
    }

    const testQueryClient = new QueryClient();
    const app = mountRealPaseoRouter({
      knownHosts: ["host-a", "host-b"],
      initialServerId: "host-a",
      initialWorkspaceId: "ws-1",
      shellChildren: (
        <QueryClientProvider client={testQueryClient}>
          <CoreActionsProvider>
            <AppShellActionBridge />
          </CoreActionsProvider>
        </QueryClientProvider>
      ),
    });

    let locationBetweenPresses: ReturnType<typeof getCurrentRouteLocation>["activeWorkspace"] =
      null;
    act(() => {
      // Press 1: host-a/ws-1 -> host-b/ws-2 via POP_TO on rootStack.
      expect(dispatchAction("paseo.workspace.next")).toBe(true);
      // Before React flushes HostRouteLayout's child StackRouter state, the nested hostStack
      // still reflects the outgoing host-a/ws-1.
      locationBetweenPresses = getCurrentRouteLocation().activeWorkspace;
      // Press 2 in the same tick must advance from pending host-b/ws-2 -> host-b/ws-3.
      expect(dispatchAction("paseo.workspace.next")).toBe(true);
    });

    expect(locationBetweenPresses).toEqual({ serverId: "host-a", workspaceId: "ws-1" });
    expect(getCurrentRouteLocation().activeWorkspace).toEqual({
      serverId: "host-b",
      workspaceId: "ws-3",
    });

    // Pending jump must never leak onto /settings (or any non-workspace route).
    expect(
      resolveAppShellSelectedWorkspace({
        location: deriveRouteLocationFromPathname("/settings/general"),
        pendingJump: {
          fromPathname: "/h/host-a/workspace/ws-1",
          target: { serverId: "host-b", workspaceId: "ws-2" },
        },
      }),
    ).toEqual({ selected: null, clearPendingJump: true });

    app.pushSettings("general");
    expect(getCurrentRouteLocation().activeWorkspace).toBeNull();
    // Stepping from /settings starts cleanly from null -> first target (host-a/ws-1), not a leaked jump.
    act(() => {
      expect(dispatchAction("paseo.workspace.next")).toBe(true);
    });
    expect(getCurrentRouteLocation().activeWorkspace).toEqual({
      serverId: "host-a",
      workspaceId: "ws-1",
    });

    app.unmount();
  });

  it("P1 #3: explorer open gesture stays disabled on archived/missing/unloaded/settings routes and causes 0 desktop renders", () => {
    useSessionStore.getState().initializeSession("srv-1", null);
    seedSessionWorkspaces("srv-1", new Map([["ws-live", makeLiveWorkspaceDescriptor("ws-live")]]));

    let compactEnabled = false;
    let desktopEnabled = false;
    let desktopRenders = 0;

    const CompactGestureProbe = memo(function CompactGestureProbe() {
      compactEnabled = useWorkspaceExplorerGestureEnabled(true);
      return null;
    });
    const DesktopGestureProbe = memo(function DesktopGestureProbe() {
      desktopEnabled = useWorkspaceExplorerGestureEnabled(false);
      desktopRenders += 1;
      return null;
    });

    const app = mountRealPaseoRouter({
      initialServerId: "srv-1",
      initialWorkspaceId: "ws-live",
      shellChildren: (
        <>
          <CompactGestureProbe />
          <DesktopGestureProbe />
        </>
      ),
    });

    expect(compactEnabled).toBe(true);
    expect(desktopEnabled).toBe(false);
    desktopRenders = 0;

    // Navigate to an archived/missing/loading workspace not present in useSessionStore.
    act(() => {
      navigateToHostWorkspaceRoute(buildHostWorkspaceRoute("srv-1", "ws-archived"));
    });
    expect(compactEnabled).toBe(false);
    expect(desktopEnabled).toBe(false);
    expect(desktopRenders).toBe(0);

    // Once the live workspace descriptor hydrates, compact gesture enables while desktop stays at 0 renders.
    act(() => {
      seedSessionWorkspaces(
        "srv-1",
        new Map([
          ["ws-live", makeLiveWorkspaceDescriptor("ws-live")],
          ["ws-archived", makeLiveWorkspaceDescriptor("ws-archived")],
        ]),
      );
    });
    expect(compactEnabled).toBe(true);
    expect(desktopRenders).toBe(0);

    // Settings route disables compact gesture as well.
    app.pushSettings("general");
    expect(compactEnabled).toBe(false);
    expect(desktopRenders).toBe(0);

    app.unmount();
  });

  it("Case-1 same-host switch skips pre-render RN-nav commit, renders deck at DefaultLane with 0 split leaks, and syncs REPLACE_PARAMS without double-rendering the deck", async () => {
    let rootStackRenders = 0;
    const deckRenders: (string | null)[] = [];
    const deckEvents: string[] = [];
    const commitSpy = vi.fn();

    const app = mountRealPaseoRouter({
      initialServerId: "srv-1",
      initialWorkspaceId: "ws-1",
      onRootStackRender: () => {
        rootStackRenders += 1;
      },
      onDeckWorkspaceRender: (workspace) => {
        deckRenders.push(workspace?.workspaceId ?? null);
      },
      deckEvents,
      onCommitActiveWorkspace: commitSpy,
    });

    await flushScheduler();
    rootStackRenders = 0;
    deckRenders.length = 0;
    deckEvents.length = 0;
    commitSpy.mockClear();

    // Case-1 switch ws-1 -> ws-2: synchronous press task must NOT commit RootStack/RN-nav or
    // record a visit before REPLACE_PARAMS actually commits.
    navigateToHostWorkspaceRoute(buildHostWorkspaceRoute("srv-1", "ws-2"));

    expect(rootStackRenders).toBe(0);
    expect(deckRenders).toEqual([]);
    expect(getFocusedWorkspaceSelection()).toEqual({ serverId: "srv-1", workspaceId: "ws-2" });
    expect(getCurrentRouteLocation().activeWorkspace).toEqual({
      serverId: "srv-1",
      workspaceId: "ws-2",
    });
    expect(commitSpy).not.toHaveBeenCalled();

    // Drain UserBlockingPriority (destination render), NormalPriority (passive effects),
    // and LowPriority (deferred REPLACE_PARAMS sync).
    await flushScheduler();

    // Destination rendered cleanly at DefaultLane with 0 passive-effect split leaks.
    expectPassiveEffectsAfterTaskEnd(deckEvents, { fromId: "ws-1", toId: "ws-2" });

    // Deck rendered ws-2 strictly once — deferred REPLACE_PARAMS did not double-render the deck.
    expect(deckRenders).toEqual(["ws-2"]);
    // React Navigation state is now synced to ws-2, and commit observer fired strictly once.
    expect(getCommittedRouteParams(app.navigationRef)).toMatchObject({
      serverId: "srv-1",
      workspaceId: "ws-2",
    });
    expect(commitSpy).toHaveBeenCalledExactlyOnceWith({ serverId: "srv-1", workspaceId: "ws-2" });

    app.unmount();
  });

  it("cross-host switches render the deck once per destination, in a commit of its own, in both directions", async () => {
    const deckRenders: (string | null)[] = [];
    const deckEvents: string[] = [];
    const app = mountRealPaseoRouter({
      knownHosts: ["host-a", "host-b"],
      initialServerId: "host-a",
      initialWorkspaceId: "ws-1",
      onDeckWorkspaceRender: (workspace) => {
        deckRenders.push(workspace?.key ?? null);
      },
      deckEvents,
    });
    await flushScheduler();

    async function switchTo(serverId: string, workspaceId: string) {
      deckRenders.length = 0;
      deckEvents.length = 0;
      navigateToHostWorkspaceRoute(buildHostWorkspaceRoute(serverId, workspaceId));
      await flushScheduler();
    }

    // A deck remounted under the new host would render the last host's workspace again first.
    await switchTo("host-b", "ws-2");
    expect(deckRenders).toEqual(["host-b:ws-2"]);
    expectPassiveEffectsAfterTaskEnd(deckEvents, { fromId: "ws-1", toId: "ws-2" });

    await switchTo("host-a", "ws-1");
    expect(deckRenders).toEqual(["host-a:ws-1"]);
    expectPassiveEffectsAfterTaskEnd(deckEvents, { fromId: "ws-2", toId: "ws-1" });

    app.unmount();
  });

  it("rapid double-tap ws-1 -> ws-2 -> ws-3 and bounce-back ws-3 -> ws-2 -> ws-3 skip rendering ws-2, flush one REPLACE_PARAMS, and never record skipped visits", async () => {
    const deckRenders: (string | null)[] = [];
    const dispatchedActions: Array<{ type: string; payload?: unknown }> = [];
    const committedSelections: Array<{ serverId: string; workspaceId: string }> = [];

    const app = mountRealPaseoRouter({
      initialServerId: "srv-1",
      initialWorkspaceId: "ws-1",
      onDeckWorkspaceRender: (workspace) => {
        deckRenders.push(workspace?.workspaceId ?? null);
      },
      onCommitActiveWorkspace: (selection) => {
        committedSelections.push(selection);
      },
    });
    await flushScheduler();
    deckRenders.length = 0;
    committedSelections.length = 0;

    const unsubscribeAction = app.navigationRef.addListener("__unsafe_action__", ({ data }) => {
      dispatchedActions.push(data.action as { type: string; payload?: unknown });
    });

    navigateToHostWorkspaceRoute(buildHostWorkspaceRoute("srv-1", "ws-2"));
    navigateToHostWorkspaceRoute(buildHostWorkspaceRoute("srv-1", "ws-3"));

    expect(getFocusedWorkspaceSelection()).toEqual({ serverId: "srv-1", workspaceId: "ws-3" });
    expect(dispatchedActions).toEqual([]);
    expect(committedSelections).toEqual([]);

    await flushScheduler();

    expect(deckRenders).toEqual(["ws-3"]);
    expect(dispatchedActions).toHaveLength(1);
    expect(dispatchedActions[0]).toMatchObject({
      type: "REPLACE_PARAMS",
      payload: { params: { serverId: "srv-1", workspaceId: "ws-3" } },
    });
    expect(getCommittedRouteParams(app.navigationRef)).toMatchObject({
      serverId: "srv-1",
      workspaceId: "ws-3",
    });
    // Skipped ws-2 never entered committed visit history.
    expect(committedSelections).toEqual([{ serverId: "srv-1", workspaceId: "ws-3" }]);

    // Bounce-back ws-3 -> ws-2 -> ws-3 before flush: cancels ws-2 with zero REPLACE_PARAMS and
    // never records ws-2 in committed visit history.
    dispatchedActions.length = 0;
    committedSelections.length = 0;
    deckRenders.length = 0;

    navigateToHostWorkspaceRoute(buildHostWorkspaceRoute("srv-1", "ws-2"));
    navigateToHostWorkspaceRoute(buildHostWorkspaceRoute("srv-1", "ws-3"));

    await flushScheduler();
    unsubscribeAction();

    expect(dispatchedActions).toEqual([]);
    expect(deckRenders).toEqual([]);
    expect(committedSelections).toEqual([]);
    expect(getCommittedRouteParams(app.navigationRef)).toMatchObject({
      serverId: "srv-1",
      workspaceId: "ws-3",
    });

    app.unmount();
  });

  it("flushes pending REPLACE_PARAMS synchronously before /settings, /new, and Back while preserving usePreventRemove", async () => {
    let settingsVetoCount = 0;
    let newVetoCount = 0;

    const app = mountRealPaseoRouter({
      initialServerId: "srv-1",
      initialWorkspaceId: "ws-1",
      preventSettingsRemove: true,
      preventNewRemove: true,
      onPreventRemoveTriggered: () => {
        settingsVetoCount += 1;
      },
      onPreventNewRemoveTriggered: () => {
        newVetoCount += 1;
      },
      onCommitActiveWorkspace: recordCommittedWorkspaceSelection,
    });
    await flushScheduler();

    // 1. Switch ws-1 -> ws-2 (deferred) and IMMEDIATELY open /settings before flush.
    navigateToHostWorkspaceRoute(buildHostWorkspaceRoute("srv-1", "ws-2"));
    app.pushSettings("general");

    expect(getCurrentRouteLocation().pathname).toBe("/settings/general");
    expect(getFocusedWorkspaceSelection()).toBeNull();
    expect(getLastWorkspaceSelection()).toEqual({ serverId: "srv-1", workspaceId: "ws-2" });

    // usePreventRemove(true) on /settings still vetoes navigation back to ws-1.
    act(() => {
      navigateToWorkspace({ serverId: "srv-1", workspaceId: "ws-1" });
    });
    expect(settingsVetoCount).toBe(1);
    expect(getCurrentRouteLocation().pathname).toBe("/settings/general");

    // Allow removal and press Back: stack pops /settings and lands on ws-2 (not ws-1!).
    app.setPreventSettingsRemove(false);
    act(() => {
      app.navigationRef.goBack();
    });
    expect(getFocusedWorkspaceSelection()).toEqual({ serverId: "srv-1", workspaceId: "ws-2" });
    expect(getCommittedRouteParams(app.navigationRef)).toMatchObject({
      serverId: "srv-1",
      workspaceId: "ws-2",
    });

    // 2. Switch ws-2 -> ws-3 (deferred) and IMMEDIATELY open /new before flush.
    navigateToHostWorkspaceRoute(buildHostWorkspaceRoute("srv-1", "ws-3"));
    app.pushNewWorkspace();

    expect(getCurrentRouteLocation().pathname).toBe("/new");
    expect(getFocusedWorkspaceSelection()).toBeNull();

    // usePreventRemove(true) on /new still vetoes navigating back to ws-1.
    act(() => {
      navigateToWorkspace({ serverId: "srv-1", workspaceId: "ws-1" });
    });
    expect(newVetoCount).toBe(1);
    expect(getCurrentRouteLocation().pathname).toBe("/new");

    // Allow removal and press Back: stack pops /new and lands on ws-3 (not ws-2!).
    app.setPreventNewRemove(false);
    act(() => {
      app.navigationRef.goBack();
    });
    expect(getFocusedWorkspaceSelection()).toEqual({ serverId: "srv-1", workspaceId: "ws-3" });
    expect(getCommittedRouteParams(app.navigationRef)).toMatchObject({
      serverId: "srv-1",
      workspaceId: "ws-3",
    });

    app.unmount();
  });

  it("Archive, Pin, and Rename immediately target the new workspace before deferred REPLACE_PARAMS flushes", async () => {
    const setWorkspacePinned = vi.fn(async () => ({
      workspace: makeLiveWorkspaceDescriptor("ws-2"),
    }));
    const mockClient = {
      setWorkspacePinned,
      archiveWorkspace: vi.fn(async () => ({})),
    };
    const getClientSpy = vi
      .spyOn(getHostRuntimeStore(), "getClient")
      .mockImplementation((serverId) => (serverId === "srv-1" ? (mockClient as never) : null));
    useSessionStore.getState().initializeSession("srv-1", mockClient as never, 1);
    useSessionStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        "srv-1": {
          ...state.sessions["srv-1"]!,
          serverInfo: {
            serverId: "srv-1",
            hostname: "test",
            version: "0.22.4",
            features: { workspacePinning: true },
          } as never,
        },
      },
    }));
    seedSessionWorkspaces(
      "srv-1",
      new Map([
        ["ws-1", { ...makeLiveWorkspaceDescriptor("ws-1"), name: "Workspace One" }],
        ["ws-2", { ...makeLiveWorkspaceDescriptor("ws-2"), name: "Workspace Two" }],
      ]),
    );

    let dispatchAction!: (actionId: string) => boolean;

    function ShortcutHosts() {
      useGlobalWorkspaceArchiveAction();
      useGlobalWorkspacePinAction();
      const actions = useActionRegistry();
      dispatchAction = (actionId) => actions.dispatch(actionId);
      return <WorkspaceRenameHost />;
    }

    const startedArchiveTargets: string[] = [];
    const stopArchiveSub = subscribeWorkspaceArchiveAttempts(() => {
      if (isWorkspaceArchiveAttemptPending({ serverId: "srv-1", workspaceId: "ws-1" })) {
        startedArchiveTargets.push("ws-1");
      }
      if (isWorkspaceArchiveAttemptPending({ serverId: "srv-1", workspaceId: "ws-2" })) {
        startedArchiveTargets.push("ws-2");
      }
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const app = mountRealPaseoRouter({
      initialServerId: "srv-1",
      initialWorkspaceId: "ws-1",
      shellChildren: (
        <QueryClientProvider client={queryClient}>
          <ToastApiProvider api={TEST_TOAST_API}>
            <CoreActionsProvider>
              <ShortcutHosts />
            </CoreActionsProvider>
          </ToastApiProvider>
        </QueryClientProvider>
      ),
    });

    try {
      // Switch ws-1 -> ws-2 WITHOUT flushing deferred REPLACE_PARAMS yet.
      navigateToHostWorkspaceRoute(buildHostWorkspaceRoute("srv-1", "ws-2"));

      // RN-nav still holds ws-1 while live route location already points at ws-2.
      expect(getCommittedRouteParams(app.navigationRef)).toMatchObject({
        serverId: "srv-1",
        workspaceId: "ws-1",
      });

      // Pin, Rename, and Archive all immediately target ws-2 BEFORE deferred REPLACE_PARAMS runs.
      expect(dispatchAction("paseo.workspace.pin")).toBe(true);
      expect(dispatchAction("paseo.workspace.rename")).toBe(true);
      expect(dispatchAction("paseo.workspace.archive")).toBe(true);
      expect(getCommittedRouteParams(app.navigationRef)).toMatchObject({
        serverId: "srv-1",
        workspaceId: "ws-1",
      });

      await vi.waitFor(() => {
        expect(setWorkspacePinned).toHaveBeenCalledWith("ws-2", true);
        const renameInput = document.querySelector<HTMLInputElement>(
          '[data-testid="workspace-rename-modal-global"] input',
        );
        expect(renameInput?.value).toBe("Workspace Two");
      });
      expect(startedArchiveTargets).toContain("ws-2");
      expect(startedArchiveTargets).not.toContain("ws-1");

      await flushScheduler();
    } finally {
      getClientSpy.mockRestore();
      stopArchiveSub();
      queryClient.clear();
      app.unmount();
    }
  });
});
