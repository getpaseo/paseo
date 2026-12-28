import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { UnistylesRuntime, type UnistylesThemes } from "react-native-unistyles";
import { GpuiWindowFocusRingSync } from "./keyboard-root.gpui";

type ThemeName = keyof UnistylesThemes;
type AppTheme = UnistylesThemes[ThemeName];

function withRingColor(theme: AppTheme, ring: string): AppTheme {
  return { ...theme, colors: { ...theme.colors, ring } } as AppTheme;
}

function createFakeWindow() {
  const calls: Array<string | null> = [];
  return {
    calls,
    handle: {
      async setFocusRingColor(color: string | null) {
        calls.push(color);
      },
    },
  };
}

describe("GpuiWindowFocusRingSync", () => {
  let initialThemeName: ThemeName;
  let initialDarkTheme: AppTheme;
  let initialLightTheme: AppTheme;

  beforeEach(() => {
    initialThemeName = UnistylesRuntime.themeName ?? "darkTeal";
    initialDarkTheme = UnistylesRuntime.getTheme(initialThemeName);
    initialLightTheme = UnistylesRuntime.getTheme("light");
    UnistylesRuntime.setTheme("darkTeal");
  });

  afterEach(() => {
    cleanup();
    UnistylesRuntime.updateTheme("light", () => initialLightTheme);
    UnistylesRuntime.updateTheme(initialThemeName, () => initialDarkTheme);
    UnistylesRuntime.setTheme(initialThemeName);
  });

  it("forwards theme.colors.ring on boot and on every theme switch", () => {
    const fakeWindow = createFakeWindow();
    const applyCustomLightRing = () => {
      UnistylesRuntime.updateTheme("light", (theme) => withRingColor(theme, "#ff5500"));
      UnistylesRuntime.setTheme("light");
    };

    render(<GpuiWindowFocusRingSync windowHandle={fakeWindow.handle} />);
    const darkTealRing = UnistylesRuntime.getTheme("darkTeal").colors.ring;
    expect(fakeWindow.calls).toEqual([darkTealRing]);

    // Switching to another theme with the same ring color avoids redundant updates.
    act(() => {
      UnistylesRuntime.setTheme("light");
    });
    expect(fakeWindow.calls).toEqual([darkTealRing]);

    // Switching to a theme with a different ring color updates the window immediately.
    act(() => {
      UnistylesRuntime.setTheme("darkClaude");
    });
    const claudeRing = UnistylesRuntime.getTheme("darkClaude").colors.ring;
    expect(claudeRing).not.toBe(darkTealRing);
    expect(fakeWindow.calls).toEqual([darkTealRing, claudeRing]);

    // Custom/plugin theme updates via updateTheme also propagate.
    act(applyCustomLightRing);
    expect(fakeWindow.calls).toEqual([darkTealRing, claudeRing, "#ff5500"]);
  });
});
