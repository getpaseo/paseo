import React, {
  createContext,
  memo,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  type ComponentType,
  type ReactNode,
} from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useLocalSearchParams } from "expo-router";
import { LocalRouteParamsContext } from "expo-router/build/Route";
import {
  BaseNavigationContainer,
  createNavigationContainerRef,
  createNavigatorFactory,
  NavigationIndependentTree,
  StackRouter,
  useIsFocused,
  useNavigation,
  useNavigationBuilder,
  usePreventRemove,
  useRoute,
  type NavigationContainerRefWithCurrent,
  type ParamListBase,
  type StackNavigationState,
  type StackRouterOptions,
} from "expo-router/react-navigation";
import { HostRouteProvider, useHostRouteServerId } from "@/navigation/host-route-context";
import {
  createMemoryRouteLocationStore,
  RouteLocationProvider,
  useActiveWorkspaceSelection,
  useAppChromeRouteSlice,
  useGetCurrentRouteLocation,
  useIsSettingsRoute,
  useIsStartupIndexRoute,
  useIsWorkspaceRoute,
  useRouteServerId,
} from "@/navigation/route-location";
import {
  getCurrentRouteLocation,
  getFocusedWorkspaceSelection,
  navigateToHostWorkspaceRoute,
  registerWorkspaceRouteNavigationRef,
} from "@/navigation/workspace-route-navigation";
import {
  getLastWorkspaceSelection,
  navigateToWorkspace,
  recordCommittedWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import {
  buildHostWorkspaceOpenRoute,
  buildHostWorkspaceRoute,
  decodeWorkspaceIdFromPathSegment,
  encodeWorkspaceIdForPathSegment,
  parseWorkspaceOpenIntent,
  resolveKnownHostRoute,
} from "@/utils/host-routes";
import { parseWorkspaceRef, type WorkspaceRef } from "@/workspace/ref";
import { workspaceMruStore } from "@/workspace-switcher/mru";

const EMPTY_LOCAL_PARAMS: Record<string, string | string[]> = Object.freeze({});

/**
 * Real StackRouter-backed navigator (zero mocked routers) whose scenes wrap children in
 * Expo Router's `LocalRouteParamsContext` just like `BaseRoute` does in production.
 */
function RealStackNavigator({
  initialRouteName,
  children,
}: {
  initialRouteName?: string;
  children: ReactNode;
}) {
  const { state, descriptors, NavigationContent } = useNavigationBuilder<
    StackNavigationState<ParamListBase>,
    StackRouterOptions,
    Record<string, never>,
    Record<string, never>,
    Record<string, never>
  >(StackRouter, {
    initialRouteName,
    children,
  });

  return (
    <NavigationContent>
      {state.routes.map((route) => {
        const descriptor = descriptors[route.key];
        const paramsValue =
          (route.params as Record<string, string | string[]> | undefined) ?? EMPTY_LOCAL_PARAMS;
        return (
          <LocalRouteParamsContext.Provider key={route.key} value={paramsValue}>
            {descriptor.render()}
          </LocalRouteParamsContext.Provider>
        );
      })}
    </NavigationContent>
  );
}

const createRealStack = createNavigatorFactory(RealStackNavigator);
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

interface OpenedTabRecord {
  readonly serverId: string;
  readonly workspaceId: string;
  readonly open: string;
}

interface TestRouterHarnessRuntime {
  readonly knownHosts: readonly { serverId: string }[];
  readonly navigationRef: NavigationContainerRefWithCurrent<ReactNavigation.RootParamList>;
  readonly registerGlobalRef: boolean;
  readonly preventRemoveListeners: Set<() => void>;
  getPreventSettingsRemove(): boolean;
  onPreventRemoveTriggered?: () => void;
  onWorkspaceLeafRender?: (obs: WorkspaceLeafObservation) => void;
  onConsumeOpenIntent?: (record: OpenedTabRecord) => void;
}

const TestRouterHarnessContext = createContext<TestRouterHarnessRuntime | null>(null);

function EmptyScreen() {
  return null;
}

function WorkspaceLeafScreen() {
  const harness = useContext(TestRouterHarnessContext)!;
  const navigation = useNavigation();
  const routeServerId = useHostRouteServerId();
  const isRouteFocused = useIsFocused();
  const params = useLocalSearchParams<{
    workspaceId?: string | string[];
    open?: string | string[];
  }>();

  const rawWorkspaceId = getParamValue(params.workspaceId);
  const routeWorkspace = useMemo(() => {
    const decoded = rawWorkspaceId ? decodeWorkspaceIdFromPathSegment(rawWorkspaceId) : null;
    if (!routeServerId || !decoded) return null;
    return parseWorkspaceRef({ serverId: routeServerId, workspaceId: decoded });
  }, [routeServerId, rawWorkspaceId]);

  const activeWorkspace = isRouteFocused ? routeWorkspace : null;
  harness.onWorkspaceLeafRender?.({
    activeSelection: activeWorkspace,
    isFocused: isRouteFocused,
    routeServerId,
    rawWorkspaceId,
  });

  const openValue = getParamValue(params.open);
  useLayoutEffect(() => {
    if (!openValue || !routeWorkspace || !isRouteFocused) return;
    const intent = parseWorkspaceOpenIntent(openValue);
    if (intent) {
      harness.onConsumeOpenIntent?.({
        serverId: routeWorkspace.serverId,
        workspaceId: routeWorkspace.workspaceId,
        open: openValue,
      });
    }
    (navigation as unknown as { setParams: (next: { open?: string }) => void }).setParams({
      open: undefined,
    });
  }, [harness, isRouteFocused, navigation, openValue, routeWorkspace]);

  return null;
}

function HostLayoutScreen() {
  const harness = useContext(TestRouterHarnessContext)!;
  const navigation = useNavigation();
  const route = useRoute();
  const params = (route.params ?? EMPTY_LOCAL_PARAMS) as { serverId?: unknown };
  const routeServerId = typeof params.serverId === "string" ? params.serverId : null;
  const resolution = resolveKnownHostRoute({ routeServerId, hosts: harness.knownHosts });

  useLayoutEffect(() => {
    if (resolution.kind === "redirect") {
      (navigation as unknown as { navigate: (name: string) => void }).navigate("new");
    }
  }, [navigation, resolution.kind]);

  if (resolution.kind === "redirect" || !routeServerId) {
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

function createInitialHostWorkspaceState(serverId: string, workspaceId: string) {
  return {
    index: 0,
    routes: [
      {
        name: "h/[serverId]",
        params: {
          serverId,
          screen: "workspace/[workspaceId]/index",
          params: {
            serverId,
            workspaceId: encodeWorkspaceIdForPathSegment(workspaceId),
          },
        },
      },
    ],
  };
}

interface TestRouterAppOptions {
  knownHosts?: readonly string[];
  initialServerId?: string;
  initialWorkspaceId?: string;
  preventSettingsRemove?: boolean;
  onPreventRemoveTriggered?: () => void;
  onWorkspaceLeafRender?: (obs: WorkspaceLeafObservation) => void;
  onConsumeOpenIntent?: (record: OpenedTabRecord) => void;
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
  onConsumeOpenIntent?: (record: OpenedTabRecord) => void;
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
    onConsumeOpenIntent: options.onConsumeOpenIntent,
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

describe("RouteLocationProvider + real StackRouter integration", () => {
  afterEach(() => {
    cleanup();
  });

  it("causes 0 renders on narrow shell/chrome predicates during same-host REPLACE_PARAMS WS1 -> WS2", () => {
    const counts = {
      isWorkspace: 0,
      isSettings: 0,
      routeServerId: 0,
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
    const RouteServerProbe = memo(function RouteServerProbe() {
      const value = useRouteServerId();
      counts.routeServerId += 1;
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
          <RouteServerProbe />
          <ChromeSliceProbe />
          <StartupIndexProbe />
          <ActiveWorkspaceProbe />
        </>
      ),
    });

    expect(latestActive).toEqual({ serverId: "srv-1", workspaceId: "ws-1" });

    counts.isWorkspace = 0;
    counts.isSettings = 0;
    counts.routeServerId = 0;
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
    expect(counts.routeServerId).toBe(0);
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

  it("P0 #3: /h/srv-1/workspace/ws-2?open=agent:a2 from ws-1 opens a2 strictly in ws-2 and clears open in Commit 1", () => {
    const consumed: OpenedTabRecord[] = [];
    const app = mountRealPaseoRouter({
      initialServerId: "srv-1",
      initialWorkspaceId: "ws-1",
      onConsumeOpenIntent: (record) => consumed.push(record),
    });

    act(() => {
      navigateToHostWorkspaceRoute(buildHostWorkspaceOpenRoute("srv-1", "ws-2", "agent:a2"));
    });

    expect(consumed).toEqual([{ serverId: "srv-1", workspaceId: "ws-2", open: "agent:a2" }]);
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
});
