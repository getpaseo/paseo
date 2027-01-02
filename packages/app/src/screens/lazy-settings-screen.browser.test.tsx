import {
  createNavigationContainerRef,
  createNavigatorFactory,
  NavigationContainer,
  NavigationContext,
  StackActions,
  StackRouter,
  useNavigationBuilder,
} from "expo-router/react-navigation";
import React, { act, useCallback, useState, type ComponentType, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Text, View } from "react-native";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { i18n } from "@/i18n/i18next";
import type { SettingsView } from "@/navigation/settings-navigation";
import { RouteLocationProvider } from "@/navigation/route-location";
import { registerWorkspaceRouteNavigationRef } from "@/navigation/workspace-route-navigation";
import { RetainedChatContent } from "@/panels/retained-chat-content.web";
import { createLazySettingsScreen, type LoadSettingsScreen } from "@/screens/lazy-settings-screen";
import type { SettingsScreenProps } from "@/screens/settings-screen";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import {
  navigateToWorkspace,
  recordCommittedWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import { usePanelStore } from "@/stores/panel-store";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import type { StreamItem } from "@/types/stream";

const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };
const TEST_NAVIGATION = {
  isFocused: () => true,
  addListener: () => () => {},
} as never;

const APPEARANCE_VIEW: SettingsView = { kind: "section", section: "appearance" };
const INITIAL_HOST_PARAMS = { serverId: "srv-exit" } as const;
const INITIAL_WORKSPACE_PARAMS = { serverId: "srv-exit", workspaceId: "ws-exit" } as const;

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
  const focused = state.routes[state.index];
  return <NavigationContent>{descriptors[focused.key].render()}</NavigationContent>;
}

const RootStack = createNavigatorFactory(TestStack)();
const HostStack = createNavigatorFactory(TestStack)();

function FakeSettingsScreen({ view }: SettingsScreenProps) {
  return <Text testID="loaded-settings-screen">{view.kind}</Text>;
}

const FailingSettingsChunk = createLazySettingsScreen(async () => {
  throw new Error("settings chunk unavailable");
});

function FailingSettingsRoute() {
  return <FailingSettingsChunk view={APPEARANCE_VIEW} />;
}

function WorkspaceStub({
  route,
}: {
  route: { params?: { serverId?: string; workspaceId?: string } };
}) {
  return (
    <Text testID="mounted-workspace-screen">
      {route.params?.serverId}:{route.params?.workspaceId}
    </Text>
  );
}

function HostRoute() {
  return (
    <HostStack.Navigator>
      <HostStack.Screen
        name="workspace/[workspaceId]/index"
        component={WorkspaceStub}
        initialParams={INITIAL_WORKSPACE_PARAMS}
      />
    </HostStack.Navigator>
  );
}

describe("LazySettingsScreen recovery", () => {
  let root: Root;
  let host: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function renderSettings(loadScreen: LoadSettingsScreen, view: SettingsView) {
    const SettingsScreen = createLazySettingsScreen(loadScreen);
    act(() =>
      root.render(
        <NavigationContext.Provider value={TEST_NAVIGATION}>
          <I18nextProvider i18n={i18n}>
            <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
              <ViewportProvider>
                <SettingsScreen view={view} />
              </ViewportProvider>
            </SafeAreaInsetsContext.Provider>
          </I18nextProvider>
        </NavigationContext.Provider>,
      ),
    );
  }

  it("shows the fallback when loading the Settings chunk fails and recovers on Retry", async () => {
    let attempts = 0;
    const loadScreen: LoadSettingsScreen = async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("settings chunk unavailable");
      }
      return FakeSettingsScreen;
    };

    renderSettings(loadScreen, { kind: "root" });

    await expect.element(page.getByTestId("settings-render-error")).toBeVisible();
    await expect.element(page.getByText("settings chunk unavailable")).toBeVisible();

    await page.getByTestId("settings-render-error-retry").click();

    await expect.element(page.getByTestId("loaded-settings-screen")).toHaveTextContent("root");
    expect(attempts).toBe(2);
  });

  it("shows the fallback when the loaded Settings screen throws while rendering and recovers on Retry", async () => {
    let loadCalls = 0;
    let throwInRender = true;
    const FailingRenderScreen: ComponentType<SettingsScreenProps> = ({ view }) => {
      if (throwInRender) {
        throw new Error("settings render crashed");
      }
      return <Text testID="loaded-settings-screen">{view.kind}</Text>;
    };
    const loadScreen: LoadSettingsScreen = async () => {
      loadCalls += 1;
      return FailingRenderScreen;
    };

    renderSettings(loadScreen, APPEARANCE_VIEW);

    await expect.element(page.getByTestId("settings-render-error")).toBeVisible();
    await expect.element(page.getByText("settings render crashed")).toBeVisible();

    throwInRender = false;
    await page.getByTestId("settings-render-error-retry").click();

    await expect.element(page.getByTestId("loaded-settings-screen")).toHaveTextContent("section");
    expect(loadCalls).toBe(1);
  });

  it("exits Settings back to the mounted workspace route when Back is pressed after a load failure", async () => {
    const initialPanelState = usePanelStore.getState();
    const initialLayoutState = useWorkspaceLayoutStore.getState();
    const navRef = createNavigationContainerRef<ReactNavigation.RootParamList>();
    const unregisterNav = registerWorkspaceRouteNavigationRef(navRef);

    try {
      act(() =>
        root.render(
          <I18nextProvider i18n={i18n}>
            <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
              <ViewportProvider>
                <NavigationContainer ref={navRef}>
                  <RouteLocationProvider
                    onCommitActiveWorkspace={recordCommittedWorkspaceSelection}
                  >
                    <RootStack.Navigator>
                      <RootStack.Screen
                        name="h/[serverId]"
                        component={HostRoute}
                        initialParams={INITIAL_HOST_PARAMS}
                      />
                      <RootStack.Screen
                        name="settings/[section]"
                        component={FailingSettingsRoute}
                      />
                    </RootStack.Navigator>
                  </RouteLocationProvider>
                </NavigationContainer>
              </ViewportProvider>
            </SafeAreaInsetsContext.Provider>
          </I18nextProvider>,
        ),
      );

      await vi.waitFor(() => {
        expect(navRef.isReady()).toBe(true);
      });

      await expect
        .element(page.getByTestId("mounted-workspace-screen"))
        .toHaveTextContent("srv-exit:ws-exit");

      act(() => {
        navigateToWorkspace(INITIAL_WORKSPACE_PARAMS);
        navRef.dispatch(StackActions.push("settings/[section]", { section: "appearance" }));
      });

      await expect.element(page.getByTestId("settings-render-error")).toBeVisible();
      expect(navRef.getRootState()?.routes.map((route) => route.name)).toEqual([
        "h/[serverId]",
        "settings/[section]",
      ]);

      await page.getByTestId("settings-render-error-back").click();

      await expect
        .element(page.getByTestId("mounted-workspace-screen"))
        .toHaveTextContent("srv-exit:ws-exit");
      expect(navRef.canGoBack()).toBe(false);
      expect(navRef.getRootState()?.routes.map((route) => route.name)).toEqual(["h/[serverId]"]);
      expect(host.querySelector('[data-testid="settings-render-error"]')).toBeNull();
    } finally {
      unregisterNav();
      usePanelStore.setState(initialPanelState);
      useWorkspaceLayoutStore.setState(initialLayoutState);
    }
  });

  it("mounts Settings while a retained chat panel is hidden and streaming updates from useSessionStore", async () => {
    const serverId = "srv-streaming-settings";
    const agentId = "agent-streaming";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null);

    let resolveChunk!: (screen: ComponentType<SettingsScreenProps>) => void;
    const SettingsScreen = createLazySettingsScreen(
      () =>
        new Promise<ComponentType<SettingsScreenProps>>((resolve) => {
          resolveChunk = resolve;
        }),
    );

    function burnRenderMs(durationMs: number) {
      const start = performance.now();
      while (performance.now() - start < durationMs) {
        // Mirror multi-section mount cost so React 19 concurrent RetryLane slices yield at 5 ms.
      }
    }

    function BusySettingsSection({ index }: { index: number }) {
      burnRenderMs(2);
      return <View testID={`settings-section-${index}`} />;
    }

    function RealisticSettingsScreen({ view }: SettingsScreenProps) {
      return (
        <View>
          {Array.from({ length: 12 }, (_, index) => (
            <BusySettingsSection key={index} index={index} />
          ))}
          <Text testID="loaded-settings-screen">{view.kind}</Text>
        </View>
      );
    }

    function RetainedStreamingChat() {
      const head = useSessionStore((state) =>
        state.sessions[serverId]?.agentStreamHead.get(agentId),
      );
      return <Text testID="chat-head-count">{head?.length ?? 0}</Text>;
    }

    function AppHarness() {
      const [settingsOpen, setSettingsOpen] = useState(false);
      const handleOpenSettings = useCallback(() => {
        setSettingsOpen(true);
      }, []);
      return (
        <NavigationContext.Provider value={TEST_NAVIGATION}>
          <I18nextProvider i18n={i18n}>
            <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
              <ViewportProvider>
                <button type="button" onClick={handleOpenSettings}>
                  Open Settings
                </button>
                <RetainedPanelActivity active={!settingsOpen}>
                  <RetainedChatContent>
                    <RetainedStreamingChat />
                  </RetainedChatContent>
                </RetainedPanelActivity>
                {settingsOpen ? <SettingsScreen view={APPEARANCE_VIEW} /> : null}
              </ViewportProvider>
            </SafeAreaInsetsContext.Provider>
          </I18nextProvider>
        </NavigationContext.Provider>
      );
    }

    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
    root.render(<AppHarness />);
    await expect.element(page.getByTestId("chat-head-count")).toHaveTextContent("0");

    let streaming = true;
    let rafId = 0;
    let seq = 0;
    const publishStreamTick = () => {
      if (!streaming) return;
      seq += 1;
      const item: StreamItem = {
        id: `msg-${seq}`,
        kind: "assistant_message",
        text: `chunk ${seq}`,
        timestamp: new Date(),
      };
      useSessionStore.getState().setAgentStreamState(serverId, agentId, {
        head: [item],
        tail: [item],
      });
      rafId = requestAnimationFrame(publishStreamTick);
    };
    rafId = requestAnimationFrame(publishStreamTick);

    try {
      await page.getByRole("button", { name: "Open Settings" }).click();
      await expect.element(page.getByTestId("settings-screen-loading")).toBeVisible();
      resolveChunk(RealisticSettingsScreen);
      await expect
        .element(page.getByTestId("loaded-settings-screen"), { timeout: 1500 })
        .toHaveTextContent("section");
    } finally {
      streaming = false;
      cancelAnimationFrame(rafId);
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      act(() => root.render(null));
      store.clearSession(serverId);
    }
  });
});
