import { fireEvent, waitFor } from "@testing-library/react";
import X from "lucide-react-native/icons/x";
import React, { act, forwardRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text, View } from "react-native";
import { UnistylesRuntime } from "react-native-unistyles";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { darkPureBlackTheme, darkTheme, lightTheme } from "@/styles/theme";
import { FloatingButton } from "./floating-action-button";
import {
  FLOATING_CHROME_BORDER_WIDTH,
  FLOATING_CONTROL_SIZE,
  FLOATING_GAP,
} from "./floating-control";
import { getPillMaterial, PillGroup, PillSurface } from "./pill-surface";
import {
  createGlassPillSurface,
  type GlassContainerAdapterProps,
  type GlassSurfaceAdapter,
  type GlassViewAdapterProps,
} from "./pill-surface.glass";

function createFakeGlassAdapter(available: boolean): GlassSurfaceAdapter {
  const FakeGlassView = forwardRef<View, GlassViewAdapterProps>(function FakeGlassView(
    { glassEffectStyle, isInteractive, colorScheme, tintColor, testID, style, children, ...rest },
    ref,
  ) {
    return (
      <View
        ref={ref}
        style={style}
        testID={testID}
        {...({
          dataSet: {
            glassView: "true",
            glassStyle: glassEffectStyle ?? "",
            glassInteractive: String(Boolean(isInteractive)),
            glassColorScheme: colorScheme ?? "",
            glassTint: typeof tintColor === "string" ? tintColor : "",
          },
        } as Record<string, unknown>)}
        {...rest}
      >
        {children}
      </View>
    );
  });

  const FakeGlassContainer = forwardRef<View, GlassContainerAdapterProps>(
    function FakeGlassContainer({ spacing, testID, style, children, ...rest }, ref) {
      return (
        <View
          ref={ref}
          style={style}
          testID={testID}
          {...({
            dataSet: {
              glassContainer: "true",
              glassSpacing: String(spacing ?? ""),
            },
          } as Record<string, unknown>)}
          {...rest}
        >
          {children}
        </View>
      );
    },
  );

  return {
    isLiquidGlassAvailable: () => available,
    GlassView: FakeGlassView,
    GlassContainer: FakeGlassContainer,
  };
}

function readGlassNode(container: HTMLElement, testID: string) {
  const element = container.querySelector<HTMLElement>(`[data-testid="${testID}"]`);
  expect(element, `Expected mounted element with testID="${testID}"`).not.toBeNull();
  return {
    element: element!,
    isGlassView: element!.getAttribute("data-glass-view") === "true",
    glassEffectStyle: element!.getAttribute("data-glass-style"),
    isInteractive: element!.getAttribute("data-glass-interactive") === "true",
    colorScheme: element!.getAttribute("data-glass-color-scheme"),
    tintColor: element!.getAttribute("data-glass-tint"),
  };
}

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  UnistylesRuntime.setTheme("light");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  UnistylesRuntime.setTheme("light");
  vi.unstubAllGlobals();
});

describe("default PillSurface and PillGroup (non-iOS)", () => {
  it("resolves solid material, applies pressed feedback, and renders floatingChrome styling without GlassView", () => {
    expect(getPillMaterial()).toBe("solid");
    act(() =>
      root.render(
        <PillGroup testID="pill-group">
          <PillSurface testID="raised-pill">
            <Text>Raised</Text>
          </PillSurface>
          <PillSurface pressed testID="pressed-pill">
            <Text>Pressed</Text>
          </PillSurface>
          <PillSurface tone="primary" testID="primary-pill">
            <Text>Primary</Text>
          </PillSurface>
          <PillSurface disabled testID="disabled-pill">
            <Text>Disabled</Text>
          </PillSurface>
        </PillGroup>,
      ),
    );

    const group = host.querySelector<HTMLElement>('[data-testid="pill-group"]')!;
    const raised = host.querySelector<HTMLElement>('[data-testid="raised-pill"]')!;
    const pressed = host.querySelector<HTMLElement>('[data-testid="pressed-pill"]')!;
    const primary = host.querySelector<HTMLElement>('[data-testid="primary-pill"]')!;
    const disabled = host.querySelector<HTMLElement>('[data-testid="disabled-pill"]')!;

    expect(group.getAttribute("data-glass-container")).toBeNull();
    expect(raised.getAttribute("data-glass-view")).toBeNull();
    expect(getComputedStyle(raised).borderTopWidth).toBe(`${FLOATING_CHROME_BORDER_WIDTH}px`);
    expect(getComputedStyle(pressed).backgroundColor).not.toBe(
      getComputedStyle(raised).backgroundColor,
    );
    expect(getComputedStyle(primary).backgroundColor).not.toBe(
      getComputedStyle(raised).backgroundColor,
    );
    expect(getComputedStyle(disabled).opacity).toBe("0.5");
  });

  it("updates a mounted FloatingButton pill surface fill on press-in and restores it on press-out", async () => {
    const onPress = vi.fn();
    act(() =>
      root.render(
        <FloatingButton
          icon={X}
          accessibilityLabel="Close"
          onPress={onPress}
          testID="floating-close-btn"
        />,
      ),
    );

    const button = host.querySelector<HTMLElement>('[data-testid="floating-close-btn"]')!;
    const surface = button.parentElement as HTMLElement;
    const restingBg = getComputedStyle(surface).backgroundColor;

    fireEvent.mouseDown(button, { button: 0 });
    await waitFor(() => {
      expect(getComputedStyle(surface).backgroundColor).not.toBe(restingBg);
    });

    fireEvent.mouseUp(button, { button: 0 });
    await waitFor(() => {
      expect(getComputedStyle(surface).backgroundColor).toBe(restingBg);
    });
    fireEvent.click(button);
    expect(onPress).toHaveBeenCalledTimes(1);
  });
});

describe("iOS Liquid Glass PillSurface and PillGroup", () => {
  it("renders mounted GlassView controls with explicit theme colorScheme, accent tint, transparent box border, and live theme updates", () => {
    const ios = createGlassPillSurface(createFakeGlassAdapter(true));

    expect(ios.getPillMaterial()).toBe("glass");

    // Start from the registered light theme rather than the stub's initial pinnedTheme.
    act(() => {
      UnistylesRuntime.setTheme("darkTeal");
      UnistylesRuntime.setTheme("light");
    });

    act(() =>
      root.render(
        <ios.PillGroup testID="ios-group">
          <ios.PillSurface testID="ios-raised">
            <Text>Raised</Text>
          </ios.PillSurface>
          <ios.PillSurface tone="primary" testID="ios-primary">
            <Text>Primary</Text>
          </ios.PillSurface>
          <ios.PillSurface interactive={false} testID="ios-static">
            <Text>Static</Text>
          </ios.PillSurface>
          <ios.PillSurface disabled testID="ios-disabled">
            <Text>Disabled</Text>
          </ios.PillSurface>
        </ios.PillGroup>,
      ),
    );

    const groupEl = host.querySelector<HTMLElement>('[data-testid="ios-group"]')!;
    expect(groupEl.getAttribute("data-glass-container")).toBe("true");
    expect(groupEl.getAttribute("data-glass-spacing")).toBe(String(FLOATING_GAP));

    const raisedLight = readGlassNode(host, "ios-raised");
    expect(raisedLight.isGlassView).toBe(true);
    expect(raisedLight.glassEffectStyle).toBe("regular");
    expect(raisedLight.isInteractive).toBe(true);
    expect(raisedLight.colorScheme).toBe("light");
    expect(raisedLight.tintColor).toBe("");
    expect(getComputedStyle(raisedLight.element).borderTopLeftRadius).toBe(
      `${FLOATING_CONTROL_SIZE / 2}px`,
    );
    expect(getComputedStyle(raisedLight.element).borderTopWidth).toBe(
      `${FLOATING_CHROME_BORDER_WIDTH}px`,
    );

    const primaryLight = readGlassNode(host, "ios-primary");
    expect(primaryLight.colorScheme).toBe("light");
    expect(primaryLight.tintColor).toBe(lightTheme.colors.accent);
    expect(primaryLight.isInteractive).toBe(true);

    expect(readGlassNode(host, "ios-static").isInteractive).toBe(false);

    const disabledLight = readGlassNode(host, "ios-disabled");
    expect(disabledLight.isInteractive).toBe(false);
    expect(getComputedStyle(disabledLight.element).opacity).toBe("0.5");

    // Live theme switch updates every mounted glass node without falling back to "auto".
    act(() => {
      UnistylesRuntime.setTheme("darkTeal");
    });

    // When Paseo theme differs from OS appearance, PillGroup drops GlassContainer (which lacks a
    // colorScheme override in expo-glass-effect) while keeping explicit colorScheme on each GlassView.
    expect(
      host
        .querySelector<HTMLElement>('[data-testid="ios-group"]')
        ?.getAttribute("data-glass-container"),
    ).toBeNull();
    const raisedDark = readGlassNode(host, "ios-raised");
    expect(raisedDark.colorScheme).toBe("dark");
    expect(raisedDark.tintColor).toBe("");
    const primaryDark = readGlassNode(host, "ios-primary");
    expect(primaryDark.colorScheme).toBe("dark");
    expect(primaryDark.tintColor).toBe(darkTheme.colors.accent);

    act(() => {
      UnistylesRuntime.setTheme("darkPureBlack");
    });

    const raisedPureBlack = readGlassNode(host, "ios-raised");
    expect(raisedPureBlack.colorScheme).toBe("dark");
    expect(raisedPureBlack.tintColor).toBe("");
    const primaryPureBlack = readGlassNode(host, "ios-primary");
    expect(primaryPureBlack.colorScheme).toBe("dark");
    expect(primaryPureBlack.tintColor).toBe(darkPureBlackTheme.colors.accent);

    // Single-child groups also skip GlassContainer even when theme matches OS appearance.
    act(() => {
      UnistylesRuntime.setTheme("light");
      root.render(
        <ios.PillGroup testID="ios-single-group">
          <ios.PillSurface testID="ios-single">
            <Text>Only</Text>
          </ios.PillSurface>
        </ios.PillGroup>,
      );
    });
    expect(
      host
        .querySelector<HTMLElement>('[data-testid="ios-single-group"]')
        ?.getAttribute("data-glass-container"),
    ).toBeNull();
    expect(readGlassNode(host, "ios-single").isGlassView).toBe(true);
  });

  it("falls back to solid floatingChrome and plain View on iOS < 26 when Liquid Glass is unavailable", () => {
    const ios = createGlassPillSurface(createFakeGlassAdapter(false));

    expect(ios.getPillMaterial()).toBe("solid");

    act(() =>
      root.render(
        <ios.PillGroup spacing={16} testID="ios18-group">
          <ios.PillSurface testID="ios18-raised">
            <Text>Raised</Text>
          </ios.PillSurface>
          <ios.PillSurface tone="primary" testID="ios18-primary">
            <Text>Primary</Text>
          </ios.PillSurface>
        </ios.PillGroup>,
      ),
    );

    const groupEl = host.querySelector<HTMLElement>('[data-testid="ios18-group"]')!;
    const raisedEl = host.querySelector<HTMLElement>('[data-testid="ios18-raised"]')!;
    const primaryEl = host.querySelector<HTMLElement>('[data-testid="ios18-primary"]')!;

    expect(groupEl.getAttribute("data-glass-container")).toBeNull();
    expect(raisedEl.getAttribute("data-glass-view")).toBeNull();
    expect(primaryEl.getAttribute("data-glass-view")).toBeNull();
    expect(getComputedStyle(raisedEl).borderTopWidth).toBe(`${FLOATING_CHROME_BORDER_WIDTH}px`);
    expect(getComputedStyle(primaryEl).backgroundColor).not.toBe(
      getComputedStyle(raisedEl).backgroundColor,
    );
  });
});
