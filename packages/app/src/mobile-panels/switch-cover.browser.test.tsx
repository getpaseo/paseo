import {
  CommonActions,
  createNavigationContainerRef,
  createNavigatorFactory,
  NavigationContainer,
  StackActions,
  StackRouter,
  useNavigationBuilder,
} from "expo-router/react-navigation";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, useLayoutEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { BackHandler, Text, View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleCompactSidebarBackPress } from "@/components/left-sidebar";
import { i18n } from "@/i18n/i18next";
import {
  getFocusedWorkspaceSelection,
  registerWorkspaceRouteNavigationRef,
} from "@/navigation/workspace-route-navigation";
import { SettledPanelContext, createSettledPanelStore } from "@/mobile-panels/settled-panel";
import {
  useGetIsWorkspaceSwitchCovering,
  useWorkspaceSwitchControllerForTest,
  useWorkspaceSwitchDestination,
  WorkspaceSwitchDeck,
  WorkspaceSwitchProvider,
} from "@/mobile-panels/switch-cover";
import { selectPresentedMobilePanel, usePanelStore } from "@/stores/panel-store";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";

const SERVER_ID = "srv-t0";

function TestStack({
  initialRouteName,
  children,
}: {
  initialRouteName?: string;
  children: ReactNode;
}) {
  const { state, descriptors, NavigationContent } = useNavigationBuilder(StackRouter, {
    initialRouteName,
    children,
  });
  return (
    <NavigationContent>
      {state.routes.map((route) => {
        const descriptor = descriptors[route.key];
        return descriptor ? <View key={route.key}>{descriptor.render()}</View> : null;
      })}
    </NavigationContent>
  );
}

const createTestStack = createNavigatorFactory(TestStack);
const RootStack = createTestStack();
const HostStack = createTestStack();

type BackPressListener = Parameters<typeof BackHandler.addEventListener>[1];

function createBackHandlerSpy() {
  const listeners: BackPressListener[] = [];
  const spy = vi
    .spyOn(BackHandler, "addEventListener")
    .mockImplementation((_eventName, handler) => {
      listeners.push(handler);
      return {
        remove() {
          const index = listeners.indexOf(handler);
          if (index !== -1) listeners.splice(index, 1);
        },
      };
    });

  return {
    /** Emulates Android BackHandler.android.js LIFO dispatch. Returns true if consumed. */
    pressBack(): boolean {
      const event = {} as Parameters<BackPressListener>[0];
      for (let i = listeners.length - 1; i >= 0; i--) {
        if (listeners[i]?.(event)) return true;
      }
      return false;
    },
    restore() {
      spy.mockRestore();
      listeners.length = 0;
    },
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let unregisterNav: (() => void) | null = null;
let backSpy: ReturnType<typeof createBackHandlerSpy> | null = null;
const initialPanelState = usePanelStore.getState();

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  backSpy = createBackHandlerSpy();
  usePanelStore.setState({ mobilePanel: { target: "agent-list", revision: 1 } });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  unregisterNav?.();
  backSpy?.restore();
  usePanelStore.setState(initialPanelState, true);
  root = null;
  container = null;
  unregisterNav = null;
  backSpy = null;
  activeHarness = null;
});

const INITIAL_HOST_PARAMS = { serverId: SERVER_ID } as const;
const INITIAL_WORKSPACE_PARAMS = { serverId: SERVER_ID, workspaceId: "ws-1" } as const;

interface HarnessRuntime {
  autoLayoutWorkspace: string | null;
  controller: ReturnType<typeof useWorkspaceSwitchControllerForTest>;
  getIsCovering: (() => boolean) | null;
  latestLaidOut: (() => void) | null;
}

let activeHarness: HarnessRuntime | null = null;

function WorkspaceScreen({
  route,
  navigation,
}: {
  route: { params?: { serverId?: string; workspaceId?: string } };
  navigation: { isFocused: () => boolean };
}) {
  const serverId = route.params?.serverId ?? SERVER_ID;
  const workspaceId = route.params?.workspaceId ?? "ws-1";
  const destination = useWorkspaceSwitchDestination(serverId, workspaceId, navigation.isFocused());

  if (activeHarness) {
    activeHarness.latestLaidOut = destination ? () => destination.laidOut() : null;
  }
  useLayoutEffect(() => {
    if (!destination) return;
    destination.present({ kind: "waiting", reason: "connection" });
    if (activeHarness?.autoLayoutWorkspace === workspaceId) {
      destination.laidOut();
    }
  }, [destination, workspaceId]);

  return (
    <View testID={`workspace-screen-${workspaceId}`}>
      <Text>{`${serverId}:${workspaceId}`}</Text>
    </View>
  );
}

function HostRoute() {
  return (
    <HostStack.Navigator initialRouteName="workspace/[workspaceId]/index">
      <HostStack.Screen
        name="workspace/[workspaceId]/index"
        component={WorkspaceScreen}
        initialParams={INITIAL_WORKSPACE_PARAMS}
      />
    </HostStack.Navigator>
  );
}

function SettingsRoute() {
  return <Text testID="settings-route">Settings</Text>;
}

function NewWorkspaceRoute() {
  return <Text testID="new-workspace-route">New workspace</Text>;
}

function SwitchProbe() {
  const controller = useWorkspaceSwitchControllerForTest();
  const getIsCovering = useGetIsWorkspaceSwitchCovering();
  if (activeHarness) {
    activeHarness.controller = controller;
    activeHarness.getIsCovering = getIsCovering;
  }
  return null;
}

function HarnessNavigator({
  navRef,
  settledStore,
  overrides,
}: {
  navRef: ReturnType<typeof createNavigationContainerRef<ReactNavigation.RootParamList>>;
  settledStore: ReturnType<typeof createSettledPanelStore>;
  overrides: {
    prepare: () => () => void;
    navigate: (dest: ActiveWorkspaceSelection) => void;
  };
}) {
  return (
    <NavigationContainer ref={navRef}>
      <SettledPanelContext.Provider value={settledStore}>
        <WorkspaceSwitchProvider overrides={overrides}>
          <SwitchProbe />
          <WorkspaceSwitchDeck>
            <RootStack.Navigator initialRouteName="h/[serverId]">
              <RootStack.Screen
                name="h/[serverId]"
                component={HostRoute}
                initialParams={INITIAL_HOST_PARAMS}
              />
              <RootStack.Screen name="settings/[section]" component={SettingsRoute} />
              <RootStack.Screen name="new" component={NewWorkspaceRoute} />
            </RootStack.Navigator>
          </WorkspaceSwitchDeck>
        </WorkspaceSwitchProvider>
      </SettledPanelContext.Provider>
    </NavigationContainer>
  );
}

function createHarnessOverrides(
  navRef: ReturnType<typeof createNavigationContainerRef<ReactNavigation.RootParamList>>,
  openedDestinations: ActiveWorkspaceSelection[],
) {
  return {
    prepare: () => () => {},
    navigate(dest: ActiveWorkspaceSelection) {
      openedDestinations.push(dest);
      // Simulate navigateToWorkspace()'s showMobileAgent() call before route dispatch.
      usePanelStore.getState().showMobileAgent();
      navRef.dispatch(
        CommonActions.navigate({
          name: "h/[serverId]",
          params: {
            serverId: dest.serverId,
            screen: "workspace/[workspaceId]/index",
            params: { serverId: dest.serverId, workspaceId: dest.workspaceId },
          },
        }),
      );
    },
  };
}

async function mountSwitchNavigationHarness(options?: { autoLayoutWorkspace?: string | null }) {
  const navRef = createNavigationContainerRef<ReactNavigation.RootParamList>();
  unregisterNav = registerWorkspaceRouteNavigationRef(navRef);
  const settledStore = createSettledPanelStore({ target: "agent-list", revision: 1 });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const openedDestinations: ActiveWorkspaceSelection[] = [];
  const runtime: HarnessRuntime = {
    autoLayoutWorkspace: options?.autoLayoutWorkspace ?? null,
    controller: null,
    getIsCovering: null,
    latestLaidOut: null,
  };
  activeHarness = runtime;

  container = document.createElement("div");
  container.style.width = "390px";
  container.style.height = "844px";
  document.body.appendChild(container);
  root = createRoot(container);

  act(() => {
    root!.render(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <HarnessNavigator
            navRef={navRef}
            settledStore={settledStore}
            overrides={createHarnessOverrides(navRef, openedDestinations)}
          />
        </I18nextProvider>
      </QueryClientProvider>,
    );
  });

  await vi.waitFor(() => {
    expect(navRef.isReady()).toBe(true);
    expect(getFocusedWorkspaceSelection()).toEqual({ serverId: SERVER_ID, workspaceId: "ws-1" });
  });

  const maskHost = () =>
    container!.querySelector<HTMLElement>('[data-testid="workspace-switch-mask"]')!;
  const indicatorHost = () =>
    container!.querySelector<HTMLElement>('[data-testid="workspace-switch-indicator-host"]')!;

  return {
    navRef,
    settledStore,
    openedDestinations,
    getController: () => runtime.controller!,
    getIsCovering: () => runtime.getIsCovering!(),
    laidOut: () => runtime.latestLaidOut?.(),
    maskHost,
    indicatorHost,
    beginTo(workspaceId: string) {
      runtime.controller!.begin({ serverId: SERVER_ID, workspaceId }, () => {
        usePanelStore.getState().closeWorkspaceSidebar();
      });
    },
  };
}

describe("t=0 compact mobile workspace switch cover", () => {
  it("closes the sidebar and commits the destination workspace immediately at t=0", async () => {
    const h = await mountSwitchNavigationHarness();

    act(() => {
      h.beginTo("ws-2");
    });

    // close() ran before navigate(), so showMobileAgent() was a no-op preserving the close flag.
    expect(usePanelStore.getState().mobilePanel).toEqual({
      target: "agent",
      revision: 2,
      closingWorkspaceSidebar: true,
    });
    expect(selectPresentedMobilePanel(usePanelStore.getState())).toBe("agent-list");
    expect(h.openedDestinations).toEqual([{ serverId: SERVER_ID, workspaceId: "ws-2" }]);
    expect(getFocusedWorkspaceSelection()).toEqual({ serverId: SERVER_ID, workspaceId: "ws-2" });
    expect(h.getController().getSnapshot()?.stage).toBe("opening");

    await expect.poll(() => getComputedStyle(h.maskHost()).opacity).toBe("1");
    await expect.poll(() => getComputedStyle(h.indicatorHost()).opacity).toBe("1");
  });

  it.each([
    {
      label: "another workspace (ws-3)",
      dispatch: (navRef: ReturnType<typeof createNavigationContainerRef>) =>
        navRef.dispatch(
          CommonActions.navigate({
            name: "h/[serverId]",
            params: {
              serverId: SERVER_ID,
              screen: "workspace/[workspaceId]/index",
              params: { serverId: SERVER_ID, workspaceId: "ws-3" },
            },
          }),
        ),
      expectedFocused: { serverId: SERVER_ID, workspaceId: "ws-3" },
    },
    {
      label: "the outgoing workspace (ws-1)",
      dispatch: (navRef: ReturnType<typeof createNavigationContainerRef>) =>
        navRef.dispatch(
          CommonActions.navigate({
            name: "h/[serverId]",
            params: {
              serverId: SERVER_ID,
              screen: "workspace/[workspaceId]/index",
              params: { serverId: SERVER_ID, workspaceId: "ws-1" },
            },
          }),
        ),
      expectedFocused: { serverId: SERVER_ID, workspaceId: "ws-1" },
    },
    {
      label: "/settings",
      dispatch: (navRef: ReturnType<typeof createNavigationContainerRef>) =>
        navRef.dispatch(StackActions.push("settings/[section]", { section: "appearance" })),
      expectedFocused: null,
    },
    {
      label: "/new",
      dispatch: (navRef: ReturnType<typeof createNavigationContainerRef>) =>
        navRef.dispatch(StackActions.replace("new")),
      expectedFocused: null,
    },
  ])(
    "cancels the switch cover when external navigation moves to $label before laidOut()",
    async ({ dispatch, expectedFocused }) => {
      const h = await mountSwitchNavigationHarness();

      act(() => {
        h.beginTo("ws-2");
      });
      await expect.poll(() => getComputedStyle(h.maskHost()).opacity).toBe("1");
      await expect.poll(() => getComputedStyle(h.indicatorHost()).opacity).toBe("1");

      act(() => {
        dispatch(h.navRef as ReturnType<typeof createNavigationContainerRef>);
      });

      await expect.poll(() => h.getController().getSnapshot()).toBeNull();
      await expect.poll(() => getComputedStyle(h.maskHost()).opacity).toBe("0");
      await expect.poll(() => getComputedStyle(h.indicatorHost()).opacity).toBe("0");
      expect(getFocusedWorkspaceSelection()).toEqual(expectedFocused);
    },
  );

  it("clears closingWorkspaceSidebar on drawer arrival even while a connecting host keeps the switch active", async () => {
    const h = await mountSwitchNavigationHarness({ autoLayoutWorkspace: "ws-2" });

    act(() => {
      h.beginTo("ws-2");
    });

    const closingRevision = usePanelStore.getState().mobilePanel.revision;
    expect(usePanelStore.getState().mobilePanel.closingWorkspaceSidebar).toBe(true);
    expect(h.getController().getSnapshot()).not.toBeNull();
    await expect.poll(() => getComputedStyle(h.maskHost()).opacity).toBe("0");
    await expect.poll(() => getComputedStyle(h.indicatorHost()).opacity).toBe("1");

    // Drawer arrival calls finishWorkspaceClose unconditionally, regardless of active switch state.
    act(() => {
      usePanelStore.getState().finishWorkspaceClose(closingRevision);
      h.settledStore.setState({ target: "agent", revision: closingRevision });
    });

    expect(usePanelStore.getState().mobilePanel).toEqual({
      target: "agent",
      revision: closingRevision,
    });
    expect(selectPresentedMobilePanel(usePanelStore.getState())).toBe("agent");
    expect(h.getController().getSnapshot()).not.toBeNull();
    await expect.poll(() => getComputedStyle(h.indicatorHost()).opacity).toBe("1");
  });

  it("lets Back cancel an active cover before laidOut(), and consumes Back mid-slide after laidOut()", async () => {
    const h = await mountSwitchNavigationHarness();
    const closeSidebar = vi.fn(() => usePanelStore.getState().showMobileAgent());

    // Register LeftSidebar's BackHandler AFTER WorkspaceSwitchProvider (Android LIFO order).
    const sidebarBackSub = BackHandler.addEventListener("hardwareBackPress", () =>
      handleCompactSidebarBackPress({
        closingWorkspaceSidebar: Boolean(
          usePanelStore.getState().mobilePanel.closingWorkspaceSidebar,
        ),
        isSwitchCovering: h.getIsCovering,
        closeSidebar,
      }),
    );

    try {
      // 1. Before laidOut() (isCovering === true): LeftSidebar yields so WorkspaceSwitchProvider cancels cover.
      act(() => {
        h.beginTo("ws-2");
      });
      await expect.poll(() => h.getController().isCovering()).toBe(true);

      let consumed = false;
      act(() => {
        consumed = backSpy!.pressBack();
      });
      expect(consumed).toBe(true);
      expect(closeSidebar).not.toHaveBeenCalled();
      expect(h.getController().getSnapshot()).toBeNull();
      await expect.poll(() => getComputedStyle(h.maskHost()).opacity).toBe("0");
      await expect.poll(() => getComputedStyle(h.indicatorHost()).opacity).toBe("0");

      // 2. After laidOut() (isCovering === false) while closingWorkspaceSidebar === true:
      //    LeftSidebar consumes Back so React Navigation cannot pop the stack mid-slide.
      act(() => {
        usePanelStore.setState({ mobilePanel: { target: "agent-list", revision: 10 } });
        h.beginTo("ws-3");
      });
      await expect.poll(() => getFocusedWorkspaceSelection()?.workspaceId).toBe("ws-3");
      act(() => {
        h.laidOut();
      });
      expect(usePanelStore.getState().mobilePanel.closingWorkspaceSidebar).toBe(true);
      expect(h.getController().isCovering()).toBe(false);

      consumed = false;
      act(() => {
        consumed = backSpy!.pressBack();
      });
      expect(consumed).toBe(true);
      expect(closeSidebar).not.toHaveBeenCalled();
      expect(getFocusedWorkspaceSelection()).toEqual({ serverId: SERVER_ID, workspaceId: "ws-3" });
      await expect.poll(() => getComputedStyle(h.indicatorHost()).opacity).toBe("1");

      // 3. Normal open sidebar (closingWorkspaceSidebar falsy): Back closes the sidebar.
      act(() => {
        usePanelStore.setState({ mobilePanel: { target: "agent-list", revision: 12 } });
      });
      consumed = false;
      act(() => {
        consumed = backSpy!.pressBack();
      });
      expect(consumed).toBe(true);
      expect(closeSidebar).toHaveBeenCalledTimes(1);
    } finally {
      sidebarBackSub.remove();
    }
  });
});
