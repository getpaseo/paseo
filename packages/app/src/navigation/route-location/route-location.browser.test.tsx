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
import { useHostWorkspaceRoute } from "@/screens/workspace/use-host-workspace-route";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import {
  getLastWorkspaceSelection,
  navigateToWorkspace,
  recordCommittedWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { seedSessionWorkspaces } from "@/test/seed-session";
import {
  buildHostWorkspaceOpenRoute,
  buildHostWorkspaceRoute,
  encodeWorkspaceIdForPathSegment,
} from "@/utils/host-routes";
import type { WorkspaceRef } from "@/workspace/ref";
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
  onPreventRemoveTriggered?: () => void;
  onWorkspaceLeafRender?: (obs: WorkspaceLeafObservation) => void;
  onWorkspaceLeafLayout?: (obs: WorkspaceLeafObservation) => void;
}

const TestRouterHarnessContext = createContext<TestRouterHarnessRuntime | null>(null);

function EmptyScreen() {
  return null;
}

function WorkspaceLeafScreen() {
  const harness = useContext(TestRouterHarnessContext)!;
  const routeServerId = useHostRouteServerId();
  const isRouteFocused = useIsFocused();
  const params = useLocalSearchParams<{ workspaceId?: string | string[] }>();
  // Exercise the exact production matched-route hook (decoding, focus gating, and ?open= handoff).
  const activeWorkspace = useHostWorkspaceRoute();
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
  preventSettingsRemove?: boolean;
  onPreventRemoveTriggered?: () => void;
  onWorkspaceLeafRender?: (obs: WorkspaceLeafObservation) => void;
  onWorkspaceLeafLayout?: (obs: WorkspaceLeafObservation) => void;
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
  onPreventRemoveTriggered?: () => void;
  onWorkspaceLeafRender?: (obs: WorkspaceLeafObservation) => void;
  onWorkspaceLeafLayout?: (obs: WorkspaceLeafObservation) => void;
}): TestRouterHarnessRuntime {
  return input;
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
  const preventRemoveListeners = new Set<() => void>();

  const runtime = createTestRouterHarnessRuntime({
    knownHosts,
    navigationRef,
    registerGlobalRef: options.registerGlobalRef !== false,
    preventRemoveListeners,
    getPreventSettingsRemove: () => preventSettingsRemoveRef,
    onPreventRemoveTriggered: options.onPreventRemoveTriggered,
    onWorkspaceLeafRender: options.onWorkspaceLeafRender,
    onWorkspaceLeafLayout: options.onWorkspaceLeafLayout,
  });

  const initialState = createInitialHostWorkspaceState(initialServerId, initialWorkspaceId);

  const rendered = render(
    <TestRouterHarnessContext.Provider value={runtime}>
      <NavigationIndependentTree>
        <BaseNavigationContainer ref={navigationRef as never} initialState={initialState as never}>
          <RouteLocationProvider onCommitActiveWorkspace={options.onCommitActiveWorkspace}>
            <RefBridge />
            {options.shellChildren}
            <RootStack.Navigator initialRouteName="h/[serverId]">
              <RootStack.Screen name="index" component={EmptyScreen} />
              <RootStack.Screen name="h/[serverId]" component={HostLayoutScreen} />
              <RootStack.Screen name="settings/[section]" component={SettingsScreen} />
              <RootStack.Screen name="new" component={EmptyScreen} />
              <RootStack.Screen name="schedules" component={EmptyScreen} />
            </RootStack.Navigator>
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
    pushSettings(section = "general") {
      act(() => {
        (
          navigationRef as unknown as {
            navigate: (name: string, params?: Record<string, unknown>) => void;
          }
        ).navigate("settings/[section]", { section });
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

  it("P2 #1 & P2 #2: imperative reader returns null on /settings after a jump, and commit persistence fires strictly once per switch", () => {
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

    // Jump to ws-2 -> persists strictly once and records MRU.
    act(() => {
      navigateToWorkspace({ serverId: "srv-1", workspaceId: "ws-2" });
    });
    expect(commitSpy).toHaveBeenCalledTimes(2);
    expect(commitSpy).toHaveBeenLastCalledWith({ serverId: "srv-1", workspaceId: "ws-2" });
    expect(workspaceMruStore.getOrder()[0]).toEqual({
      serverId: "srv-1",
      workspaceId: "ws-2",
    });
    expect(getLocation().activeWorkspace).toEqual({ serverId: "srv-1", workspaceId: "ws-2" });

    // Open /settings after the jump -> imperative reader returns null (no stale jumpedWorkspaceRef).
    app.pushSettings("general");
    expect(getLocation().pathname).toBe("/settings/general");
    expect(getLocation().activeWorkspace).toBeNull();
    expect(commitSpy).toHaveBeenCalledTimes(2);

    app.unmount();
  });

  it("round-trips special-character and b64_ opaque workspace IDs identically through REPLACE_PARAMS -> useLocalSearchParams", () => {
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
      expect(dispatchAction("paseo/workspace.next")).toBe(true);
      // Before React flushes HostRouteLayout's child StackRouter state, the nested hostStack
      // still reflects the outgoing host-a/ws-1.
      locationBetweenPresses = getCurrentRouteLocation().activeWorkspace;
      // Press 2 in the same tick must advance from pending host-b/ws-2 -> host-b/ws-3.
      expect(dispatchAction("paseo/workspace.next")).toBe(true);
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
      expect(dispatchAction("paseo/workspace.next")).toBe(true);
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
});
