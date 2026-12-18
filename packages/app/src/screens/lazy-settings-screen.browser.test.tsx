import type { Href } from "expo-router";
import { NavigationContext } from "expo-router/react-navigation";
import React, { act, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Text } from "react-native";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { i18n } from "@/i18n/i18next";
import { returnFromSettings, type SettingsView } from "@/navigation/settings-navigation";
import {
  createLazySettingsScreen,
  type LazySettingsScreenDeps,
} from "@/screens/lazy-settings-screen";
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
    vi.unstubAllGlobals();
  });

  function renderSettings(deps: LazySettingsScreenDeps, view: SettingsView) {
    const SettingsScreen = createLazySettingsScreen(deps);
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
    const loadScreen = async (): Promise<ComponentType<SettingsScreenProps>> => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("settings chunk unavailable");
      }
      return FakeSettingsScreen;
    };

    renderSettings({ loadScreen }, { kind: "root" });

    await expect.element(page.getByTestId("settings-render-error")).toBeVisible();
    await expect.element(page.getByText("settings chunk unavailable")).toBeVisible();

    await page.getByTestId("settings-render-error-retry").click();

    await expect.element(page.getByTestId("loaded-settings-screen")).toHaveTextContent("root");
    expect(attempts).toBe(2);
  });

  it("exits Settings to the workspace route when Back is pressed after a load failure", async () => {
    let dismissed = false;
    let landedRoute: Href | null = null;

    const loadScreen = async (): Promise<ComponentType<SettingsScreenProps>> => {
      throw new Error("settings chunk unavailable");
    };
    const onBackToWorkspace = () =>
      returnFromSettings(
        { kind: "root" },
        {
          canOpenSidebar: false,
          navigateToLastWorkspace: () => false,
          canDismiss: () => true,
          dismissAll: () => {
            dismissed = true;
          },
          replace: (route) => {
            landedRoute = route;
          },
        },
      );

    renderSettings({ loadScreen, onBackToWorkspace }, { kind: "section", section: "appearance" });

    await expect.element(page.getByTestId("settings-render-error")).toBeVisible();
    await page.getByTestId("settings-render-error-back").click();

    expect(dismissed).toBe(true);
    expect(landedRoute).toBe("/new");
  });
});
