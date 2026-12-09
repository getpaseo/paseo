/**
 * @vitest-environment jsdom
 */
import { act, cleanup, render } from "@testing-library/react";
import type { ComponentProps, ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { setTestBreakpoint } from "../../test-stubs/react-native-unistyles";
import { AppRootStack } from "./root-stack";
import type { ThemedStack } from "./themed-stack";

const SETTINGS_DETAIL_SCREENS = [
  "settings/[section]",
  "settings/hosts/index",
  "settings/device-hosts/[serverId]",
  "settings/hosts/[serverId]/index",
  "settings/hosts/[serverId]/[hostSection]",
  "settings/hosts/[serverId]/plugins/[pluginId]/index",
  "settings/hosts/[serverId]/plugins/[pluginId]/[screenId]",
  "settings/hosts/[serverId]/plugin-directory/[owner]/[slug]",
  "settings/hosts/[serverId]/projects/index",
  "settings/hosts/[serverId]/projects/[projectId]",
  "settings/hosts/[serverId]/providers/[providerId]",
] as const;

const NON_DETAIL_SCREENS = [
  "index",
  "welcome",
  "settings/index",
  "new",
  "open-project",
  "sessions",
  "schedules",
  "h/[serverId]",
] as const;

let recordedStackScreenOptions: ComponentProps<typeof ThemedStack>["screenOptions"];
const recordedScreens = new Map<string, { animation?: string } | undefined>();

function RecordingStack({ screenOptions, children }: ComponentProps<typeof ThemedStack>) {
  recordedStackScreenOptions = screenOptions;
  return children;
}

function RecordingScreen({ name, options }: { name: string; options?: { animation?: string } }) {
  recordedScreens.set(name, options);
  return null;
}

function RecordingProtected({ children }: { guard: boolean; children?: ReactNode }) {
  return children;
}

afterEach(() => {
  cleanup();
  setTestBreakpoint(undefined);
  recordedStackScreenOptions = undefined;
  recordedScreens.clear();
});

function captureRootStack(breakpoint: string) {
  recordedStackScreenOptions = undefined;
  recordedScreens.clear();
  setTestBreakpoint(breakpoint);

  act(() => {
    render(
      <AppRootStack
        storeReady
        StackComponent={RecordingStack}
        ScreenComponent={RecordingScreen}
        ProtectedComponent={RecordingProtected}
      />,
    );
  });

  return { stackScreenOptions: recordedStackScreenOptions, screens: recordedScreens };
}

describe("AppRootStack settings transitions", () => {
  it("uses platform default animations on compact Settings drill-down screens only", () => {
    const { stackScreenOptions, screens } = captureRootStack("sm");

    expect(stackScreenOptions).toEqual({
      headerShown: false,
      animation: "none",
    });

    for (const screenName of SETTINGS_DETAIL_SCREENS) {
      expect(screens.get(screenName), screenName).toEqual({ animation: "default" });
    }
    for (const screenName of NON_DETAIL_SCREENS) {
      expect(screens.get(screenName), screenName).toBeUndefined();
    }
  });

  it("keeps every screen un-animated on wide layouts", () => {
    const { stackScreenOptions, screens } = captureRootStack("lg");

    expect(stackScreenOptions).toEqual({
      headerShown: false,
      animation: "none",
    });

    for (const screenName of [...SETTINGS_DETAIL_SCREENS, ...NON_DETAIL_SCREENS]) {
      expect(screens.get(screenName), screenName).toBeUndefined();
    }
  });
});
