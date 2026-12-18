import { NavigationContext } from "expo-router/react-navigation";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Text } from "react-native";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { i18n } from "@/i18n/i18next";
import type { SettingsView } from "@/navigation/settings-navigation";
import { LazySettingsScreen } from "@/screens/lazy-settings-screen";
import type { SettingsScreenProps } from "@/screens/settings-screen";
import { ViewportProvider } from "@/shell-layout/viewport-provider";

const mockRouter = vi.hoisted(() => ({
  back: vi.fn(),
  canDismiss: vi.fn(() => true),
  canGoBack: vi.fn(() => false),
  dismissAll: vi.fn(),
  dismissTo: vi.fn(),
  navigate: vi.fn(),
  push: vi.fn(),
  replace: vi.fn(),
  setParams: vi.fn(),
}));

let failSettings = false;

vi.mock("expo-router", () => ({
  router: mockRouter,
  usePathname: vi.fn(() => "/settings"),
  useRootNavigationState: vi.fn(() => ({ key: "root" })),
  useRouter: vi.fn(() => mockRouter),
}));

vi.mock("@/screens/settings-screen", () => ({
  default: function MockSettingsScreen({ view }: SettingsScreenProps) {
    if (failSettings) {
      throw new Error("settings unavailable");
    }
    return <Text testID="loaded-settings-screen">{view.kind}</Text>;
  },
}));

const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };
const TEST_NAVIGATION = {
  isFocused: () => true,
  addListener: () => () => {},
} as never;

describe("LazySettingsScreen recovery", () => {
  let root: Root;
  let host: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    failSettings = false;
    mockRouter.canDismiss.mockReturnValue(true);
    mockRouter.dismissAll.mockClear();
    mockRouter.replace.mockClear();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  function renderSettings(view: SettingsView) {
    act(() =>
      root.render(
        <NavigationContext.Provider value={TEST_NAVIGATION}>
          <I18nextProvider i18n={i18n}>
            <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
              <ViewportProvider>
                <LazySettingsScreen view={view} />
              </ViewportProvider>
            </SafeAreaInsetsContext.Provider>
          </I18nextProvider>
        </NavigationContext.Provider>,
      ),
    );
  }

  it("shows the fallback when Settings throws and mounts after Retry", async () => {
    failSettings = true;
    renderSettings({ kind: "root" });

    await expect.element(page.getByTestId("settings-render-error")).toBeVisible();
    await expect.element(page.getByText("settings unavailable")).toBeVisible();

    failSettings = false;
    await page.getByTestId("settings-render-error-retry").click();

    await expect.element(page.getByTestId("loaded-settings-screen")).toHaveTextContent("root");
  });

  it("exits Settings through Back when Settings fails", async () => {
    failSettings = true;
    renderSettings({ kind: "section", section: "appearance" });

    await expect.element(page.getByTestId("settings-render-error")).toBeVisible();
    await page.getByTestId("settings-render-error-back").click();

    expect(mockRouter.dismissAll).toHaveBeenCalledTimes(1);
    expect(mockRouter.replace).toHaveBeenCalledWith("/new");
  });
});
