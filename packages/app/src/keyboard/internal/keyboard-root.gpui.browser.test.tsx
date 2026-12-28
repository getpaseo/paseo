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
  let initialThemes: Record<"darkTeal" | "light" | "darkClaude", AppTheme>;

  beforeEach(() => {
    initialThemeName = UnistylesRuntime.themeName ?? "darkTeal";
    initialThemes = {
      darkTeal: UnistylesRuntime.getTheme("darkTeal"),
      light: UnistylesRuntime.getTheme("light"),
      darkClaude: UnistylesRuntime.getTheme("darkClaude"),
    };
    UnistylesRuntime.updateTheme("darkTeal", (theme) => withRingColor(theme, "#112233"));
    UnistylesRuntime.updateTheme("light", (theme) => withRingColor(theme, "#112233"));
    UnistylesRuntime.updateTheme("darkClaude", (theme) => withRingColor(theme, "#445566"));
    UnistylesRuntime.setTheme("darkTeal");
  });

  afterEach(() => {
    cleanup();
    UnistylesRuntime.updateTheme("darkTeal", () => initialThemes.darkTeal);
    UnistylesRuntime.updateTheme("light", () => initialThemes.light);
    UnistylesRuntime.updateTheme("darkClaude", () => initialThemes.darkClaude);
    UnistylesRuntime.setTheme(initialThemeName);
  });

  it("forwards theme.colors.ring on boot and on every theme switch", () => {
    const fakeWindow = createFakeWindow();
    const applyCustomLightRing = () => {
      UnistylesRuntime.updateTheme("light", (theme) => withRingColor(theme, "#ff5500"));
      UnistylesRuntime.setTheme("light");
    };

    render(<GpuiWindowFocusRingSync windowHandle={fakeWindow.handle} />);
    expect(fakeWindow.calls).toEqual(["#112233"]);

    // Switching to another theme with the same ring color avoids redundant updates.
    act(() => {
      UnistylesRuntime.setTheme("light");
    });
    expect(fakeWindow.calls).toEqual(["#112233"]);

    // Switching to a theme with a different ring color updates the window immediately.
    act(() => {
      UnistylesRuntime.setTheme("darkClaude");
    });
    expect(fakeWindow.calls).toEqual(["#112233", "#445566"]);

    // Custom/plugin theme updates via updateTheme also propagate.
    act(applyCustomLightRing);
    expect(fakeWindow.calls).toEqual(["#112233", "#445566", "#ff5500"]);
  });
});
