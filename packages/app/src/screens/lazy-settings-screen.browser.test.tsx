import { router } from "expo-router";
import { NavigationContext } from "expo-router/react-navigation";
import React, { act, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Text } from "react-native";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { i18n } from "@/i18n/i18next";
import type { SettingsView } from "@/navigation/settings-navigation";
import { createLazySettingsScreen, type LoadSettingsScreen } from "@/screens/lazy-settings-screen";
import type { SettingsScreenProps } from "@/screens/settings-screen";
import { ViewportProvider } from "@/shell-layout/viewport-provider";

const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };
const TEST_NAVIGATION = {
  isFocused: () => true,
  addListener: () => () => {},
} as never;

function FakeSettingsScreen({ view }: SettingsScreenProps) {
  return <Text testID="loaded-settings-screen">{view.kind}</Text>;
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

    renderSettings(loadScreen, { kind: "section", section: "appearance" });

    await expect.element(page.getByTestId("settings-render-error")).toBeVisible();
    await expect.element(page.getByText("settings render crashed")).toBeVisible();

    throwInRender = false;
    await page.getByTestId("settings-render-error-retry").click();

    await expect.element(page.getByTestId("loaded-settings-screen")).toHaveTextContent("section");
    expect(loadCalls).toBe(1);
  });

  it("exits Settings through the default Back handler when loading Settings fails", async () => {
    vi.spyOn(router, "canDismiss").mockReturnValue(true);
    const dismissAll = vi.spyOn(router, "dismissAll").mockImplementation(() => {});
    const replace = vi.spyOn(router, "replace").mockImplementation(() => {});
    const loadScreen: LoadSettingsScreen = async () => {
      throw new Error("settings chunk unavailable");
    };

    renderSettings(loadScreen, { kind: "section", section: "appearance" });

    await expect.element(page.getByTestId("settings-render-error")).toBeVisible();
    await page.getByTestId("settings-render-error-back").click();

    expect(dismissAll).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith("/new");
  });
});
