import React, { act, forwardRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text, View } from "react-native";
import { UnistylesRuntime } from "react-native-unistyles";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { darkPureBlackTheme, darkTheme, lightTheme } from "@/styles/theme";
import { FLOATING_CONTROL_SIZE, FLOATING_GAP } from "./floating-control";
import { getPillMaterial, PillGroup, PillSurface } from "./pill-surface";
import {
  createGlassPillSurface,
  type GlassContainerAdapterProps,
  type GlassViewAdapterProps,
} from "./pill-surface.glass";

interface RecordedGlassViewRender {
  glassEffectStyle: GlassViewAdapterProps["glassEffectStyle"];
  isInteractive: GlassViewAdapterProps["isInteractive"];
  colorScheme: GlassViewAdapterProps["colorScheme"];
  tintColor: GlassViewAdapterProps["tintColor"];
  testID: GlassViewAdapterProps["testID"];
}

interface RecordedGlassContainerRender {
  spacing: GlassContainerAdapterProps["spacing"];
  testID: GlassContainerAdapterProps["testID"];
}

function createFakeGlassAdapter(available: boolean) {
  const viewRenders: RecordedGlassViewRender[] = [];
  const containerRenders: RecordedGlassContainerRender[] = [];

  const FakeGlassView = forwardRef<View, GlassViewAdapterProps>(function FakeGlassView(
    { glassEffectStyle, isInteractive, colorScheme, tintColor, testID, style, children, ...rest },
    ref,
  ) {
    viewRenders.push({ glassEffectStyle, isInteractive, colorScheme, tintColor, testID });
    return (
      <View
        ref={ref}
        style={style}
        testID={testID}
        data-glass-view="true"
        data-glass-style={glassEffectStyle}
        data-glass-interactive={String(Boolean(isInteractive))}
        data-glass-color-scheme={colorScheme ?? ""}
        data-glass-tint={typeof tintColor === "string" ? tintColor : ""}
        {...rest}
      >
        {children}
      </View>
    );
  });

  const FakeGlassContainer = forwardRef<View, GlassContainerAdapterProps>(
    function FakeGlassContainer({ spacing, testID, style, children, ...rest }, ref) {
      containerRenders.push({ spacing, testID });
      return (
        <View
          ref={ref}
          style={style}
          testID={testID}
          data-glass-container="true"
          data-glass-spacing={String(spacing ?? "")}
          {...rest}
        >
          {children}
        </View>
      );
    },
  );

  return {
    viewRenders,
    containerRenders,
    adapter: {
      isLiquidGlassAvailable: () => available,
      GlassView: FakeGlassView,
      GlassContainer: FakeGlassContainer,
    },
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
  it("resolves solid material and renders floatingChrome styling without GlassView", () => {
    expect(getPillMaterial()).toBe("solid");
    act(() =>
      root.render(
        <PillGroup testID="pill-group">
          <PillSurface testID="raised-pill">
            <Text>Raised</Text>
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
    const primary = host.querySelector<HTMLElement>('[data-testid="primary-pill"]')!;
    const disabled = host.querySelector<HTMLElement>('[data-testid="disabled-pill"]')!;

    expect(group.getAttribute("data-glass-container")).toBeNull();
    expect(raised.getAttribute("data-glass-view")).toBeNull();
    expect(getComputedStyle(raised).borderTopWidth).toBe("1px");
    expect(getComputedStyle(primary).backgroundColor).not.toBe(
      getComputedStyle(raised).backgroundColor,
    );
    expect(getComputedStyle(disabled).opacity).toBe("0.5");
  });
});

describe("iOS Liquid Glass PillSurface and PillGroup", () => {
  it("renders GlassView with regular style, explicit theme colorScheme, accent tint for primary, and GlassContainer spacing when available", () => {
    const fake = createFakeGlassAdapter(true);
    const ios = createGlassPillSurface(fake.adapter);

    expect(ios.getPillMaterial()).toBe("glass");

    // Start from the registered light theme rather than the stub's initial pinnedTheme.
    act(() => {
      UnistylesRuntime.setTheme("darkTeal");
      UnistylesRuntime.setTheme("light");
    });
    fake.viewRenders.length = 0;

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

    expect(fake.containerRenders.at(-1)).toEqual({
      spacing: FLOATING_GAP,
      testID: "ios-group",
    });

    const latestByTestID = new Map(fake.viewRenders.map((entry) => [entry.testID, entry]));
    expect(latestByTestID.get("ios-raised")).toEqual({
      glassEffectStyle: "regular",
      isInteractive: true,
      colorScheme: "light",
      tintColor: undefined,
      testID: "ios-raised",
    });
    expect(latestByTestID.get("ios-primary")).toEqual({
      glassEffectStyle: "regular",
      isInteractive: true,
      colorScheme: "light",
      tintColor: lightTheme.colors.accent,
      testID: "ios-primary",
    });
    expect(latestByTestID.get("ios-static")?.isInteractive).toBe(false);
    expect(latestByTestID.get("ios-disabled")?.isInteractive).toBe(false);

    const raisedEl = host.querySelector<HTMLElement>('[data-testid="ios-raised"]')!;
    expect(getComputedStyle(raisedEl).borderTopLeftRadius).toBe(`${FLOATING_CONTROL_SIZE / 2}px`);
    const disabledEl = host.querySelector<HTMLElement>('[data-testid="ios-disabled"]')!;
    expect(getComputedStyle(disabledEl).opacity).toBe("0.5");

    // Live theme switch updates explicit colorScheme and primary tintColor without falling back to "auto".
    fake.viewRenders.length = 0;
    act(() => {
      UnistylesRuntime.setTheme("darkTeal");
    });

    const afterDark = new Map(fake.viewRenders.map((entry) => [entry.testID, entry]));
    expect(afterDark.get("ios-raised")).toEqual({
      glassEffectStyle: "regular",
      isInteractive: true,
      colorScheme: "dark",
      tintColor: undefined,
      testID: "ios-raised",
    });
    expect(afterDark.get("ios-primary")).toEqual({
      glassEffectStyle: "regular",
      isInteractive: true,
      colorScheme: "dark",
      tintColor: darkTheme.colors.accent,
      testID: "ios-primary",
    });

    fake.viewRenders.length = 0;
    act(() => {
      UnistylesRuntime.setTheme("darkPureBlack");
    });
    const afterPureBlack = new Map(fake.viewRenders.map((entry) => [entry.testID, entry]));
    expect(afterPureBlack.get("ios-primary")).toEqual({
      glassEffectStyle: "regular",
      isInteractive: true,
      colorScheme: "dark",
      tintColor: darkPureBlackTheme.colors.accent,
      testID: "ios-primary",
    });
  });

  it("falls back to solid floatingChrome and plain View on iOS < 26 when Liquid Glass is unavailable", () => {
    const fake = createFakeGlassAdapter(false);
    const ios = createGlassPillSurface(fake.adapter);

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

    expect(fake.viewRenders).toEqual([]);
    expect(fake.containerRenders).toEqual([]);

    const raisedEl = host.querySelector<HTMLElement>('[data-testid="ios18-raised"]')!;
    const primaryEl = host.querySelector<HTMLElement>('[data-testid="ios18-primary"]')!;
    expect(getComputedStyle(raisedEl).borderTopWidth).toBe("1px");
    expect(getComputedStyle(primaryEl).backgroundColor).not.toBe(
      getComputedStyle(raisedEl).backgroundColor,
    );
  });
});
