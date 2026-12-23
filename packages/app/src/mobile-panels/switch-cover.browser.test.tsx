import {
  CommonActions,
  createNavigationContainerRef,
  NavigationContainer,
  StackActions,
} from "expo-router/react-navigation";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, useCallback, useLayoutEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Dimensions, Keyboard, Pressable, Text, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { useCompactSidebarBackHandler } from "@/components/left-sidebar";
import type { BackPressSource } from "@/components/ui/isolated-bottom-sheet-modal";
import {
  createNativePointerCapabilitiesSource,
  PointerCapabilitiesProvider,
} from "@/hooks/pointer-capabilities";
import { i18n } from "@/i18n/i18next";
import { createRealStack } from "@/navigation/route-location/testing";
import {
  getFocusedWorkspaceSelection,
  registerWorkspaceRouteNavigationRef,
} from "@/navigation/workspace-route-navigation";
import { MobilePanelsProvider, useSettledMobilePanel } from "@/mobile-panels/provider";
import {
  ChatBodyCover,
  SWITCH_SPINNER_DELAY_MS,
  useWorkspaceSwitchControllerForTest,
  useWorkspaceSwitchDestination,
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
const HEADER = { height: 56 } as const;
const COMPOSER = { height: 80 } as const;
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
  if (activeHarness) {
    activeHarness.controller = controller;
    activeHarness.settledPanel = settledPanel;
  }
  useCompactSidebarBackHandler({ enabled: true, closeSidebar, backPressSource });
  return null;
}

/** A phone's workspace frame: the header and composer around the chat body. */
function PhoneShell({ children }: { children: ReactNode }) {
  const openSidebar = useCallback(() => usePanelStore.getState().showMobileAgentList(), []);
  return (
    <View style={FILL}>
      <Pressable testID="switch-header" onPress={openSidebar} style={HEADER}>
        <Text>Menu</Text>
      </Pressable>
      <View style={FILL}>
        <ChatBodyCover>{children}</ChatBodyCover>
      </View>
      <textarea data-testid="switch-composer" style={COMPOSER} />
    </View>
  );
}

function HarnessNavigator({
  navRef,
  overrides,
  closeSidebar,
  backPressSource,
}: {
  navRef: ReturnType<typeof createNavigationContainerRef<ReactNavigation.RootParamList>>;
  overrides: {
    prepare: (dest: ActiveWorkspaceSelection) => () => void;
    navigate: (dest: ActiveWorkspaceSelection) => void;
  };
  closeSidebar: () => void;
  backPressSource?: BackPressSource;
}) {
  return (
    <NavigationContainer ref={navRef}>
      <MobilePanelsProvider>
        <WorkspaceSwitchProvider overrides={overrides}>
          <SwitchProbe closeSidebar={closeSidebar} backPressSource={backPressSource} />
          <PhoneShell>
            <RootStack.Navigator initialRouteName="h/[serverId]">
              <RootStack.Screen
                name="h/[serverId]"
                component={HostRoute}
                initialParams={INITIAL_HOST_PARAMS}
              />
              <RootStack.Screen name="settings/[section]" component={SettingsRoute} />
              <RootStack.Screen name="new" component={NewWorkspaceRoute} />
            </RootStack.Navigator>
          </PhoneShell>
        </WorkspaceSwitchProvider>
      </MobilePanelsProvider>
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

beforeEach(async () => {
  await page.viewport(390, 844);
  await expect.poll(() => Dimensions.get("window").width).toBe(390);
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
  };
  activeHarness = runtime;

  container = document.createElement("div");
  container.style.width = "390px";
  container.style.height = "844px";
  container.style.display = "flex";
  container.style.flexDirection = "column";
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
  const part = (testId: string) =>
    container!.querySelector<HTMLElement>(`[data-testid="${testId}"]`)!;

  return {
    navRef,
    command,
    closeSidebar,
    openedDestinations,
    releasedLeases,
    getController: () => runtime.controller!,
    getSettledPanel: () => runtime.settledPanel!,
    maskHost,
    indicatorHost,
    header: () => part("switch-header"),
    composer: () => part("switch-composer"),
    getDestination: (workspaceId: string) => openingDestination(runtime, workspaceId),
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

/** Whether a tap at the middle of `element` would reach it. */
function takesTaps(element: HTMLElement): boolean {
  const rect = element.getBoundingClientRect();
  const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
  return element.contains(hit);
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

  it("covers only the chat body, leaving the header and composer on screen and usable", async () => {
    const h = await mountSwitchNavigationHarness();

    act(() => {
      h.openWorkspace("ws-2");
    });
    await expect.poll(() => opacityOf(h.maskHost())).toBe("1");

    const cover = h.maskHost().getBoundingClientRect();
    expect(cover.top).toBeGreaterThanOrEqual(h.header().getBoundingClientRect().bottom);
    expect(cover.bottom).toBeLessThanOrEqual(h.composer().getBoundingClientRect().top);
    expect(cover.height).toBeGreaterThan(0);
    expect(takesTaps(h.maskHost())).toBe(true);
    expect(takesTaps(h.header())).toBe(true);
    expect(takesTaps(h.composer())).toBe(true);

    await userEvent.type(page.getByTestId("switch-composer"), "next prompt");
    await expect.element(page.getByTestId("switch-composer")).toHaveValue("next prompt");
    expect(h.getController().getPresentation()).toEqual({ covering: true });
  });

  it("drops the switch when the header opens the sidebar over the covered chat", async () => {
    const h = await mountSwitchNavigationHarness();

    act(() => {
      h.openWorkspace("ws-2");
    });
    await expect.poll(() => opacityOf(h.maskHost())).toBe("1");

    await userEvent.click(page.getByTestId("switch-header"));

    await expect.poll(() => h.getController().getSnapshot()).toBeNull();
    await expect.poll(() => opacityOf(h.maskHost())).toBe("0");
    expect(opacityOf(h.indicatorHost())).toBe("0");
    expect(h.releasedLeases).toEqual(["srv-t0:ws-2"]);
  });

  it("keeps one cover and one spinner clock through a second tap during the slide", async () => {
    const h = await mountSwitchNavigationHarness();
    freezeAnimationClock();

    act(() => {
      h.openWorkspace("ws-2");
    });
    const overtaken = h.getDestination("ws-2");
    await advanceFrames(SWITCH_SPINNER_DELAY_MS - 3 * FRAME_MS);
    act(() => {
      h.openWorkspace("ws-3");
    });
    act(() => {
      overtaken.laidOut();
      overtaken.present({ kind: "fallthrough", view: "chat" });
    });

    expect(opacityOf(h.maskHost())).toBe("1");
    expect(opacityOf(h.indicatorHost())).toBe("0");
    // Four frames past the first tap's delay: a restarted clock would still be waiting.
    await advanceFrames(4 * FRAME_MS);
    expect(opacityOf(h.indicatorHost())).toBe("1");

    act(() => {
      h.laidOut("ws-3");
      h.present("ws-3", { kind: "fallthrough", view: "chat" });
    });
    expect(opacityOf(h.maskHost())).toBe("0");
    expect(opacityOf(h.indicatorHost())).toBe("0");
  });

  it("mounts no cover in the wide layout", async () => {
    await page.viewport(1280, 800);
    await expect.poll(() => Dimensions.get("window").width).toBe(1280);
    const h = await mountSwitchNavigationHarness();

    expect(h.maskHost()).toBeNull();
    expect(h.indicatorHost()).toBeNull();
    expect(takesTaps(h.header())).toBe(true);
  });

  it("keeps the chat covered at layout and lifts it in one step with the content", async () => {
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
    expect(h.getController().getPresentation()).toEqual({ covering: true });

    let consumed = false;
    act(() => {
      consumed = backSource.pressBack();
    });
    expect(consumed).toBe(true);
    expect(h.closeSidebar).not.toHaveBeenCalled();
    expect(h.getController().getPresentation()).toEqual({ covering: true });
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
    expect(h.getController().getPresentation()).toEqual({ covering: false });

    consumed = false;
    act(() => {
      consumed = backSource.pressBack();
    });
    expect(consumed).toBe(true);
    expect(h.closeSidebar).not.toHaveBeenCalled();
    expect(getFocusedWorkspaceSelection()).toEqual({ serverId: SERVER_ID, workspaceId: "ws-3" });
    await expect.poll(() => getComputedStyle(h.maskHost()).opacity).toBe("0");
    await expect.poll(() => getComputedStyle(h.indicatorHost()).opacity).toBe("0");

    // 3. Wait for drawer close to settle, then reopen normally: Back closes the sidebar.
    await expect
      .poll(() => usePanelStore.getState().mobilePanel.closingWorkspaceSidebar, { timeout: 2000 })
      .toBeFalsy();
    act(() => {
      usePanelStore.getState().snapMobileAgentList();
    });
    await expect.poll(() => h.getSettledPanel().target).toBe("agent-list");
    consumed = false;
    act(() => {
      consumed = backSource.pressBack();
    });
    expect(consumed).toBe(true);
    expect(h.closeSidebar).toHaveBeenCalledTimes(1);
  });
});
