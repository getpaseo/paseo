import {
  CommonActions,
  createNavigationContainerRef,
  NavigationContainer,
  StackActions,
} from "expo-router/react-navigation";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, useLayoutEffect, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Keyboard, Text, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useCompactSidebarBackHandler } from "@/components/left-sidebar";
import type { BackPressSource } from "@/components/ui/system-back-press";
import {
  createNativePointerCapabilitiesSource,
  PointerCapabilitiesProvider,
} from "@/hooks/pointer-capabilities";
import { i18n } from "@/i18n/i18next";
import { RouteLocationProvider } from "@/navigation/route-location";
import { createRealStack } from "@/navigation/route-location/testing";
import {
  getFocusedWorkspaceSelection,
  registerWorkspaceRouteNavigationRef,
} from "@/navigation/workspace-route-navigation";
import { PresentedWorkspaceProvider } from "@/screens/workspace/presented-workspace";
import { MobilePanelsProvider, useSettledMobilePanel } from "@/mobile-panels/provider";
import {
  SWITCH_SPINNER_DELAY_MS,
  useWorkspaceSwitchControllerForTest,
  useWorkspaceSwitchDestination,
  useScopedSwitchDestination,
  type SwitchDestination,
  WorkspaceSwitchDeck,
  WorkspaceSwitchProvider,
  type FirstContent,
} from "@/mobile-panels/switch-cover";
import { createWorkspaceSwitchCommand } from "@/mobile-panels/workspace-switch";
import { ShellLayoutProvider } from "@/shell-layout/provider";
import type { ShellIntent } from "@/shell-layout/types";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { selectPresentedMobilePanel, usePanelStore } from "@/stores/panel-store";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { buildHostWorkspaceRoute, parseHostWorkspaceRouteFromPathname } from "@/utils/host-routes";

const SERVER_ID = "srv-t0";
const FILL = { flex: 1 } as const;
const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };
const INITIAL_HOST_PARAMS = { serverId: SERVER_ID } as const;
const INITIAL_WORKSPACE_PARAMS = { serverId: SERVER_ID, workspaceId: "ws-1" } as const;
const COMPACT_INTENT: ShellIntent = {
  chromeEnabled: true,
  focusMode: false,
  leadingWantedDocked: false,
  leadingPreferredWidth: 320,
  trailingWantedOpen: false,
  trailingPreferredWidth: 320,
  trailingMinWidth: 240,
  centerMinWidth: 0,
  activeOverlay: "none",
  floatingHeaderEligible: true,
  hasTopLeftWindowControls: false,
  leadingUsageItemShown: false,
  consumesWideTopInset: true,
};
const touchCapabilities = createNativePointerCapabilitiesSource();

const RootStack = createRealStack();
const HostStack = createRealStack();

interface TestBackPressSource extends BackPressSource {
  pressBack(): boolean;
}

function createFakeBackPressSource(): TestBackPressSource {
  const listeners: Array<() => boolean> = [];
  return {
    subscribe(handler) {
      listeners.push(handler);
      return () => {
        const index = listeners.indexOf(handler);
        if (index !== -1) listeners.splice(index, 1);
      };
    },
    pressBack() {
      for (let i = listeners.length - 1; i >= 0; i--) {
        if (listeners[i]?.()) return true;
      }
      return false;
    },
  };
}

interface HarnessRuntime {
  autoLayoutWorkspace: string | null;
  controller: ReturnType<typeof useWorkspaceSwitchControllerForTest>;
  settledPanel: ReturnType<typeof useSettledMobilePanel> | null;
  setCompact: (compact: boolean) => void;
}

let activeHarness: HarnessRuntime | null = null;
let root: Root | null = null;
let container: HTMLDivElement | null = null;
let unregisterNav: (() => void) | null = null;
const initialPanelState = usePanelStore.getState();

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

  useLayoutEffect(() => {
    if (!destination) return;
    destination.present({ kind: "waiting", reason: "local" });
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

function SwitchProbe({
  closeSidebar,
  backPressSource,
}: {
  closeSidebar: () => void;
  backPressSource?: BackPressSource;
}) {
  const controller = useWorkspaceSwitchControllerForTest();
  const settledPanel = useSettledMobilePanel();
  const [compact, setCompact] = useState(true);
  if (activeHarness) {
    activeHarness.controller = controller;
    activeHarness.settledPanel = settledPanel;
    activeHarness.setCompact = setCompact;
  }
  useCompactSidebarBackHandler({ enabled: compact, closeSidebar, backPressSource });
  return null;
}

interface SwitchOverrides {
  prepare: (dest: ActiveWorkspaceSelection) => () => void;
  navigate: (dest: ActiveWorkspaceSelection) => void;
}

function SwitchProviders({
  overrides,
  children,
}: {
  overrides: SwitchOverrides;
  children: ReactNode;
}) {
  return (
    <RouteLocationProvider>
      <PresentedWorkspaceProvider>
        <MobilePanelsProvider>
          <WorkspaceSwitchProvider overrides={overrides}>{children}</WorkspaceSwitchProvider>
        </MobilePanelsProvider>
      </PresentedWorkspaceProvider>
    </RouteLocationProvider>
  );
}

function HarnessNavigator({
  navRef,
  overrides,
  closeSidebar,
  backPressSource,
}: {
  navRef: ReturnType<typeof createNavigationContainerRef<ReactNavigation.RootParamList>>;
  overrides: SwitchOverrides;
  closeSidebar: () => void;
  backPressSource?: BackPressSource;
}) {
  return (
    <NavigationContainer ref={navRef}>
      <SwitchProviders overrides={overrides}>
        <SwitchProbe closeSidebar={closeSidebar} backPressSource={backPressSource} />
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
      </SwitchProviders>
    </NavigationContainer>
  );
}

function dispatchWorkspaceRoute(
  navRef: ReturnType<typeof createNavigationContainerRef>,
  route: string,
): void {
  const parsed = parseHostWorkspaceRouteFromPathname(route);
  if (!parsed) {
    throw new Error(`Expected host workspace route, received: ${route}`);
  }
  navRef.dispatch(
    CommonActions.navigate({
      name: "h/[serverId]",
      params: {
        serverId: parsed.serverId,
        screen: "workspace/[workspaceId]/index",
        params: { serverId: parsed.serverId, workspaceId: parsed.workspaceId },
      },
    }),
  );
}

function createHarnessOverrides(
  openedDestinations: ActiveWorkspaceSelection[],
  releasedLeases: string[],
) {
  return {
    prepare: (dest: ActiveWorkspaceSelection) => () => {
      releasedLeases.push(`${dest.serverId}:${dest.workspaceId}`);
    },
    navigate(dest: ActiveWorkspaceSelection) {
      openedDestinations.push(dest);
      // Production navigateToWorkspace() dispatches synchronous REPLACE_PARAMS on our registered
      // NavigationContainer ref (via PR #14316).
      navigateToWorkspace({ serverId: dest.serverId, workspaceId: dest.workspaceId });
    },
  };
}

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  usePanelStore.setState({ mobilePanel: { target: "agent-list", revision: 1 } });
});

afterEach(() => {
  vi.useRealTimers();
  act(() => root?.unmount());
  container?.remove();
  unregisterNav?.();
  usePanelStore.setState(initialPanelState, true);
  root = null;
  container = null;
  unregisterNav = null;
  activeHarness = null;
});

function HarnessProviders({
  queryClient,
  children,
}: {
  queryClient: QueryClient;
  children: ReactNode;
}) {
  return (
    <GestureHandlerRootView style={FILL}>
      <PointerCapabilitiesProvider value={touchCapabilities}>
        <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
          <ViewportProvider>
            <ShellLayoutProvider intent={COMPACT_INTENT} reconcileOverlayStore={false}>
              <QueryClientProvider client={queryClient}>
                <I18nextProvider i18n={i18n}>{children}</I18nextProvider>
              </QueryClientProvider>
            </ShellLayoutProvider>
          </ViewportProvider>
        </SafeAreaInsetsContext.Provider>
      </PointerCapabilitiesProvider>
    </GestureHandlerRootView>
  );
}

function openingDestination(runtime: HarnessRuntime, workspaceId: string) {
  const destination = runtime.controller!.getOpeningDestination(SERVER_ID, workspaceId);
  if (!destination) {
    throw new Error(`Expected active switch destination for ${SERVER_ID}:${workspaceId}`);
  }
  return destination;
}

async function mountSwitchNavigationHarness(options?: {
  autoLayoutWorkspace?: string | null;
  backPressSource?: BackPressSource;
}) {
  const navRef = createNavigationContainerRef<ReactNavigation.RootParamList>();
  unregisterNav = registerWorkspaceRouteNavigationRef(navRef);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const openedDestinations: ActiveWorkspaceSelection[] = [];
  const releasedLeases: string[] = [];
  const closeSidebar = vi.fn(() => usePanelStore.getState().showMobileAgent());
  const runtime: HarnessRuntime = {
    autoLayoutWorkspace: options?.autoLayoutWorkspace ?? null,
    controller: null,
    settledPanel: null,
    setCompact: () => {},
  };
  activeHarness = runtime;

  container = document.createElement("div");
  container.style.width = "390px";
  container.style.height = "844px";
  document.body.appendChild(container);
  root = createRoot(container);

  act(() => {
    root!.render(
      <HarnessProviders queryClient={queryClient}>
        <HarnessNavigator
          navRef={navRef}
          overrides={createHarnessOverrides(openedDestinations, releasedLeases)}
          closeSidebar={closeSidebar}
          backPressSource={options?.backPressSource}
        />
      </HarnessProviders>,
    );
  });

  await vi.waitFor(() => {
    expect(navRef.isReady()).toBe(true);
    expect(getFocusedWorkspaceSelection()).toEqual({ serverId: SERVER_ID, workspaceId: "ws-1" });
    expect(runtime.settledPanel?.target).toBe("agent-list");
  });
  // Reanimated connects the cover's styles on the frame after mount. Freezing the clock before
  // that frame would leave the mask at its first value for the whole test.
  await new Promise((resolve) => requestAnimationFrame(resolve));

  const command = createWorkspaceSwitchCommand({
    isCompactNative: () => true,
    getController: () => runtime.controller,
    getFocusedWorkspace: getFocusedWorkspaceSelection,
    getSettledPanel: () => runtime.settledPanel ?? usePanelStore.getState().mobilePanel,
    dismissKeyboard: () => Keyboard.dismiss(),
    closeWorkspaceSidebar: () => usePanelStore.getState().closeWorkspaceSidebar(),
    workspaceExists: () => true,
    navigateToWorkspace: (dest) => navigateToWorkspace(dest),
  });

  const maskHost = () =>
    container!.querySelector<HTMLElement>('[data-testid="workspace-switch-mask"]')!;
  const indicatorHost = () =>
    container!.querySelector<HTMLElement>('[data-testid="workspace-switch-indicator-host"]')!;

  return {
    navRef,
    command,
    closeSidebar,
    openedDestinations,
    releasedLeases,
    getController: () => runtime.controller!,
    getSettledPanel: () => runtime.settledPanel!,
    setCompact(compact: boolean) {
      act(() => runtime.setCompact(compact));
    },
    maskHost,
    indicatorHost,
    laidOut(workspaceId: string) {
      openingDestination(runtime, workspaceId).laidOut();
    },
    present(workspaceId: string, content: FirstContent) {
      openingDestination(runtime, workspaceId).present(content);
    },
    openWorkspace(workspaceId: string) {
      command.openWorkspace({ serverId: SERVER_ID, workspaceId });
    },
  };
}

function opacityOf(element: HTMLElement): string {
  return getComputedStyle(element).opacity;
}

/** How long a test watches to prove a spinner that should not arm never does. */
const FRAME_MS = 16;

/** Stops the clock Reanimated animates on, so only `advanceFrames` moves the spinner delay. */
function freezeAnimationClock(): void {
  vi.useFakeTimers({ toFake: ["performance", "requestAnimationFrame", "cancelAnimationFrame"] });
}

async function advanceFrames(ms: number): Promise<void> {
  await act(() => vi.advanceTimersByTimeAsync(ms));
}

describe("t=0 compact mobile workspace switch cover", () => {
  it("closes the sidebar and commits the destination workspace immediately at t=0", async () => {
    const h = await mountSwitchNavigationHarness();

    act(() => {
      h.openWorkspace("ws-2");
    });

    // close() ran before navigateToWorkspace(), so showMobileAgent() was a no-op preserving the flag.
    expect(usePanelStore.getState().mobilePanel).toEqual({
      target: "agent",
      revision: 2,
      closingWorkspaceSidebar: true,
    });
    expect(selectPresentedMobilePanel(usePanelStore.getState())).toBe("agent-list");
    expect(h.openedDestinations).toEqual([{ serverId: SERVER_ID, workspaceId: "ws-2" }]);
    expect(getFocusedWorkspaceSelection()).toEqual({ serverId: SERVER_ID, workspaceId: "ws-2" });
    expect(h.getController().getSnapshot()?.destination).toEqual({
      serverId: SERVER_ID,
      workspaceId: "ws-2",
    });

    await expect.poll(() => getComputedStyle(h.maskHost()).opacity).toBe("1");
    await expect.poll(() => getComputedStyle(h.indicatorHost()).opacity).toBe("1");
  });

  it.each([
    {
      label: "another workspace (ws-3)",
      dispatch: (navRef: ReturnType<typeof createNavigationContainerRef>) =>
        dispatchWorkspaceRoute(navRef, buildHostWorkspaceRoute(SERVER_ID, "ws-3")),
      expectedFocused: { serverId: SERVER_ID, workspaceId: "ws-3" },
    },
    {
      label: "the outgoing workspace (ws-1)",
      dispatch: (navRef: ReturnType<typeof createNavigationContainerRef>) =>
        dispatchWorkspaceRoute(navRef, buildHostWorkspaceRoute(SERVER_ID, "ws-1")),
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
        h.openWorkspace("ws-2");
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

  it("covers at once and arms the spinner only after the delay", async () => {
    const h = await mountSwitchNavigationHarness();
    freezeAnimationClock();

    act(() => {
      h.openWorkspace("ws-2");
    });

    await advanceFrames(SWITCH_SPINNER_DELAY_MS - 1);
    expect(opacityOf(h.maskHost())).toBe("1");
    expect(opacityOf(h.indicatorHost())).toBe("0");

    await advanceFrames(3 * FRAME_MS);
    expect(opacityOf(h.indicatorHost())).toBe("1");
  });

  it("keeps the cover and its running spinner delay when a second tap replaces a ready switch", async () => {
    const h = await mountSwitchNavigationHarness();
    freezeAnimationClock();

    act(() => {
      h.openWorkspace("ws-2");
    });
    await advanceFrames(SWITCH_SPINNER_DELAY_MS / 2);
    expect(opacityOf(h.maskHost())).toBe("1");

    act(() => {
      h.laidOut("ws-2");
      h.present("ws-2", { kind: "fallthrough", view: "chat" });
      h.openWorkspace("ws-3");
    });

    // The lift ws-2 asked for must not reveal ws-3.
    await advanceFrames(SWITCH_SPINNER_DELAY_MS / 2 - FRAME_MS);
    expect(opacityOf(h.maskHost())).toBe("1");
    expect(opacityOf(h.indicatorHost())).toBe("0");

    await advanceFrames(4 * FRAME_MS);
    expect(opacityOf(h.maskHost())).toBe("1");
    expect(opacityOf(h.indicatorHost())).toBe("1");
  });

  it("never arms the spinner when the destination is ready before the delay", async () => {
    const h = await mountSwitchNavigationHarness();
    freezeAnimationClock();

    act(() => {
      h.openWorkspace("ws-2");
    });
    await advanceFrames(SWITCH_SPINNER_DELAY_MS / 2);
    act(() => {
      h.laidOut("ws-2");
      h.present("ws-2", { kind: "fallthrough", view: "chat" });
    });

    await advanceFrames(SWITCH_SPINNER_DELAY_MS);
    expect(opacityOf(h.maskHost())).toBe("0");
    expect(opacityOf(h.indicatorHost())).toBe("0");
  });

  it("keeps the whole screen covered at layout and lifts it in one step with the content", async () => {
    const h = await mountSwitchNavigationHarness({ autoLayoutWorkspace: "ws-2" });

    act(() => {
      h.openWorkspace("ws-2");
    });
    await expect.poll(() => opacityOf(h.indicatorHost())).toBe("1");
    expect(opacityOf(h.maskHost())).toBe("1");

    act(() => {
      h.present("ws-2", { kind: "fallthrough", view: "host-wait" });
    });

    await expect.poll(() => opacityOf(h.maskHost())).toBe("0");
    expect(opacityOf(h.indicatorHost())).toBe("0");
    expect(h.getController().getSnapshot()).toBeNull();
  });

  it("clears closingWorkspaceSidebar through MobilePanelsProvider arrival while local placement keeps the cover up", async () => {
    const h = await mountSwitchNavigationHarness({ autoLayoutWorkspace: "ws-2" });

    act(() => {
      h.openWorkspace("ws-2");
    });

    const closingRevision = usePanelStore.getState().mobilePanel.revision;
    expect(usePanelStore.getState().mobilePanel.closingWorkspaceSidebar).toBe(true);
    await expect.poll(() => getComputedStyle(h.indicatorHost()).opacity).toBe("1");
    expect(getComputedStyle(h.maskHost()).opacity).toBe("1");

    // Wait for MobilePanelsProvider's real drawer slide to arrive and clear closingWorkspaceSidebar.
    await expect
      .poll(() => usePanelStore.getState().mobilePanel, { timeout: 2000 })
      .toEqual({ target: "agent", revision: closingRevision });
    await expect.poll(() => h.getSettledPanel().target).toBe("agent");
    expect(selectPresentedMobilePanel(usePanelStore.getState())).toBe("agent");
    expect(h.getController().getSnapshot()).not.toBeNull();
    await expect.poll(() => getComputedStyle(h.indicatorHost()).opacity).toBe("1");
  });

  it("consumes Back throughout the entire close slide without cancelling the cover or popping the stack", async () => {
    const backSource = createFakeBackPressSource();
    const h = await mountSwitchNavigationHarness({ backPressSource: backSource });

    // 1. While covered: Back is consumed without ripping off the cover
    //    or releasing the prepareHistory lease while the drawer slides shut onto ws-2.
    act(() => {
      h.openWorkspace("ws-2");
    });
    expect(getFocusedWorkspaceSelection()).toEqual({ serverId: SERVER_ID, workspaceId: "ws-2" });
    expect(usePanelStore.getState().mobilePanel.closingWorkspaceSidebar).toBe(true);

    let consumed = false;
    act(() => {
      consumed = backSource.pressBack();
    });
    expect(consumed).toBe(true);
    expect(h.closeSidebar).not.toHaveBeenCalled();
    expect(h.releasedLeases).toEqual([]);
    expect(getFocusedWorkspaceSelection()).toEqual({ serverId: SERVER_ID, workspaceId: "ws-2" });
    await expect.poll(() => getComputedStyle(h.maskHost()).opacity).toBe("1");
    await expect.poll(() => getComputedStyle(h.indicatorHost()).opacity).toBe("1");

    // 2. Wait for drawer close to settle, reopen sidebar, open ws-3, lift the cover, and press Back
    //    synchronously after commit (uncovered while closingWorkspaceSidebar === true).
    await expect
      .poll(() => usePanelStore.getState().mobilePanel.closingWorkspaceSidebar, { timeout: 2000 })
      .toBeFalsy();
    act(() => {
      usePanelStore.getState().snapMobileAgentList();
    });
    await expect.poll(() => h.getSettledPanel().target).toBe("agent-list");

    act(() => {
      h.openWorkspace("ws-3");
    });
    expect(getFocusedWorkspaceSelection()).toEqual({ serverId: SERVER_ID, workspaceId: "ws-3" });
    act(() => {
      h.laidOut("ws-3");
      h.present("ws-3", { kind: "fallthrough", view: "chat" });
    });
    expect(usePanelStore.getState().mobilePanel.closingWorkspaceSidebar).toBe(true);
    await expect.poll(() => opacityOf(h.maskHost())).toBe("0");

    consumed = false;
    act(() => {
      consumed = backSource.pressBack();
    });
    expect(consumed).toBe(true);
    expect(h.closeSidebar).not.toHaveBeenCalled();
    expect(getFocusedWorkspaceSelection()).toEqual({ serverId: SERVER_ID, workspaceId: "ws-3" });
    await expect.poll(() => getComputedStyle(h.maskHost()).opacity).toBe("0");
    await expect.poll(() => getComputedStyle(h.indicatorHost()).opacity).toBe("0");

    // 3. Wait for drawer close to settle, then reopen normally: Back is no longer consumed.
    await expect
      .poll(() => usePanelStore.getState().mobilePanel.closingWorkspaceSidebar, { timeout: 2000 })
      .toBeFalsy();
    act(() => {
      usePanelStore.getState().snapMobileAgentList();
    });
    await expect.poll(() => h.getSettledPanel().target).toBe("agent-list");
    act(() => {
      consumed = backSource.pressBack();
    });
    expect(consumed).toBe(false);
    expect(h.closeSidebar).not.toHaveBeenCalled();
  });
});

describe("Android Back in a compact workspace", () => {
  async function mountOnChat() {
    const backSource = createFakeBackPressSource();
    const h = await mountSwitchNavigationHarness({ backPressSource: backSource });
    act(() => {
      usePanelStore.getState().showMobileAgent();
    });
    await expect.poll(() => h.getSettledPanel().target).toBe("agent");
    return {
      ...h,
      backSource,
      /** True when Paseo claimed the press, false when Android gets it and leaves the app. */
      pressBack() {
        let consumed = false;
        act(() => {
          consumed = backSource.pressBack();
        });
        return consumed;
      },
      panel: () => usePanelStore.getState().mobilePanel.target,
    };
  }

  it("opens the workspace list from a chat, then leaves the app from the list", async () => {
    const h = await mountOnChat();

    expect(h.pressBack()).toBe(true);
    await expect.poll(() => h.getSettledPanel().target).toBe("agent-list");

    expect(h.pressBack()).toBe(false);
    expect(h.panel()).toBe("agent-list");
    expect(h.closeSidebar).not.toHaveBeenCalled();
  });

  it("leaves Back to an open file explorer", async () => {
    const h = await mountOnChat();
    act(() => {
      usePanelStore.getState().showMobileFileExplorer();
    });

    expect(h.pressBack()).toBe(false);
    expect(h.panel()).toBe("file-explorer");
  });

  it("leaves Back to Settings, and closes a list opened over it", async () => {
    const h = await mountOnChat();
    act(() => {
      h.navRef.dispatch(StackActions.push("settings/[section]", { section: "general" }));
    });

    expect(h.pressBack()).toBe(false);
    expect(h.panel()).toBe("agent");

    act(() => {
      usePanelStore.getState().showMobileAgentList();
    });
    await expect.poll(() => h.getSettledPanel().target).toBe("agent-list");
    expect(h.pressBack()).toBe(true);
    expect(h.closeSidebar).toHaveBeenCalledTimes(1);
    expect(h.panel()).toBe("agent");
  });

  it("lets an open overlay close first, also after the phone unfolds and folds again", async () => {
    const h = await mountOnChat();
    const closeOverlay = vi.fn(() => {
      removeOverlay();
      return true;
    });
    const removeOverlay = h.backSource.subscribe(closeOverlay);
    h.setCompact(false);
    h.setCompact(true);

    expect(h.pressBack()).toBe(true);
    expect(closeOverlay).toHaveBeenCalledTimes(1);
    expect(h.panel()).toBe("agent");

    h.setCompact(false);
    expect(h.pressBack()).toBe(false);
    h.setCompact(true);
    expect(h.pressBack()).toBe(true);
    expect(h.panel()).toBe("agent-list");
  });
});

it("ignores delayed readiness from a replaced tab within the same switch", () => {
  const presented: FirstContent[] = [];
  const parent: SwitchDestination = {
    id: 1,
    laidOut() {},
    present: (content) => presented.push(content),
    relinquish() {},
  };
  const handles: SwitchDestination[] = [];
  function Tab({ tab }: { tab: string }) {
    const destination = useScopedSwitchDestination(parent, tab);
    useLayoutEffect(() => {
      if (destination) handles.push(destination);
    }, [destination]);
    return null;
  }
  root = createRoot(document.createElement("div"));
  act(() => root!.render(<Tab tab="a" />));
  act(() => root!.render(<Tab tab="b" />));
  handles[0]!.present({ kind: "fallthrough", view: "error" });
  handles[1]!.present({ kind: "fallthrough", view: "chat" });
  expect(presented).toEqual([{ kind: "fallthrough", view: "chat" }]);
});
