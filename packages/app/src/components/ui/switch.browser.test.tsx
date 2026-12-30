import { fireEvent } from "@testing-library/react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { UnistylesRuntime } from "react-native-unistyles";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { Switch } from "./switch";

type TestTheme = "light" | "darkTeal" | "darkPureBlack";
const THEMES: readonly TestTheme[] = ["light", "darkTeal", "darkPureBlack"];

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  UnistylesRuntime.setTheme("light");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  UnistylesRuntime.setTheme("light");
});

function readTrackBackground(testID: string): string {
  const control = container.querySelector<HTMLElement>(`[data-testid="${testID}"]`);
  if (!control) throw new Error(`Expected switch "${testID}"`);
  const track = control.querySelector<HTMLElement>('[data-switch-track="true"]');
  if (!track) throw new Error(`Expected switch track inside "${testID}"`);
  return getComputedStyle(track).backgroundColor;
}

const stageStyle = { padding: 24, gap: 16, alignItems: "flex-start" } as const;
const outsideStyle = { width: 24, height: 24 } as const;

function renderHarness(themeName: TestTheme) {
  act(() => {
    UnistylesRuntime.setTheme(themeName);
    root.render(
      <View style={stageStyle}>
        <View testID="outside" style={outsideStyle} />
        <Switch value={false} onValueChange={vi.fn()} testID="switch-off" />
        <Switch value={true} onValueChange={vi.fn()} testID="switch-on" />
        <Switch value={false} disabled onValueChange={vi.fn()} testID="switch-off-disabled" />
        <Switch value={true} disabled onValueChange={vi.fn()} testID="switch-on-disabled" />
      </View>,
    );
  });
}

describe("Switch hover and disabled states", () => {
  it.each(THEMES)(
    "changes the switch track fill on hover for both off and on enabled switches in %s",
    async (themeName) => {
      renderHarness(themeName);
      const outside = page.getByTestId("outside");
      await outside.hover();

      for (const testID of ["switch-off", "switch-on"] as const) {
        const restBg = readTrackBackground(testID);

        await page.getByTestId(testID).hover();
        await expect.poll(() => readTrackBackground(testID)).not.toBe(restBg);

        await outside.hover();
        await expect.poll(() => readTrackBackground(testID)).toBe(restBg);
      }
    },
  );

  it.each(THEMES)(
    "does not change the switch track fill on hover when disabled in %s",
    async (themeName) => {
      renderHarness(themeName);
      const outside = page.getByTestId("outside");
      await outside.hover();

      for (const testID of ["switch-off-disabled", "switch-on-disabled"] as const) {
        const restBg = readTrackBackground(testID);
        await page.getByTestId(testID).hover({ force: true });
        expect(readTrackBackground(testID)).toBe(restBg);
      }
    },
  );
});

describe("Switch accessibility and toggle behavior", () => {
  it("renders role switch, accessibility label, and aria-checked state", () => {
    act(() => {
      root.render(
        <Switch value={true} accessibilityLabel="Enable Claude" testID="provider-switch" />,
      );
    });

    const el = container.querySelector<HTMLElement>('[data-testid="provider-switch"]');
    if (!el) throw new Error("Expected switch element");
    expect(el.getAttribute("role")).toBe("switch");
    expect(el.getAttribute("aria-label")).toBe("Enable Claude");
    expect(el.getAttribute("aria-checked")).toBe("true");

    act(() => {
      root.render(
        <Switch value={false} accessibilityLabel="Enable Claude" testID="provider-switch" />,
      );
    });
    expect(el.getAttribute("aria-checked")).toBe("false");
  });

  it("toggles via onValueChange when enabled and ignores presses when disabled", () => {
    const onEnabledChange = vi.fn();
    const onDisabledChange = vi.fn();
    act(() => {
      root.render(
        <View style={stageStyle}>
          <Switch value={false} onValueChange={onEnabledChange} testID="toggle-enabled" />
          <Switch
            value={false}
            disabled
            onValueChange={onDisabledChange}
            testID="toggle-disabled"
          />
        </View>,
      );
    });

    const enabled = container.querySelector<HTMLElement>('[data-testid="toggle-enabled"]')!;
    const disabled = container.querySelector<HTMLElement>('[data-testid="toggle-disabled"]')!;

    fireEvent.click(enabled);
    expect(onEnabledChange).toHaveBeenCalledTimes(1);
    expect(onEnabledChange).toHaveBeenCalledWith(true);

    fireEvent.click(disabled);
    expect(onDisabledChange).not.toHaveBeenCalled();
  });
});
