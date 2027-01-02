import { fireEvent, waitFor } from "@testing-library/react";
import X from "lucide-react-native/icons/x";
import React, { act, forwardRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text, View, type ViewStyle } from "react-native";
import { UnistylesRuntime } from "react-native-unistyles";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { darkPureBlackTheme, darkTheme, lightTheme } from "@/styles/theme";
import { FloatingActionButton, FloatingButton, FloatingCapsule } from "./floating-action-button";
import {
  FLOATING_CHROME_BORDER_WIDTH,
  FLOATING_CONTROL_SIZE,
  FLOATING_GAP,
  FLOATING_RAIL,
} from "./floating-control";
import { getPillMaterial, PillGroup, PillSurface } from "./pill-surface";
import {
  createGlassPillSurface,
  type GlassContainerAdapterProps,
  type GlassSurfaceAdapter,
  type GlassViewAdapterProps,
} from "./pill-surface.glass";

type WithUnistylesFactory = (component: unknown, mapping?: unknown) => unknown;

const glassTestHooks = vi.hoisted(() => ({
  withUnistylesWrapper: null as ((original: WithUnistylesFactory) => WithUnistylesFactory) | null,
  pillSurfaceOverride: null as {
    PillSurface?: unknown;
    PillGroup?: unknown;
  } | null,
}));

vi.mock("react-native-unistyles", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-native-unistyles")>();
  return {
    ...actual,
    withUnistyles: ((component: unknown, mapping?: unknown) => {
      const factory = glassTestHooks.withUnistylesWrapper
        ? glassTestHooks.withUnistylesWrapper(actual.withUnistyles as WithUnistylesFactory)
        : (actual.withUnistyles as WithUnistylesFactory);
      return factory(component, mapping);
    }) as typeof actual.withUnistyles,
  };
});

vi.mock("./pill-surface", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./pill-surface")>();
  const { createElement, forwardRef: reactForwardRef } = await import("react");
  return {
    ...actual,
    PillSurface: reactForwardRef<View, Record<string, unknown>>(
      function MockedPillSurface(props, ref) {
        const Impl = (glassTestHooks.pillSurfaceOverride?.PillSurface ??
          actual.PillSurface) as React.ComponentType<Record<string, unknown>>;
        return createElement(Impl, { ...props, ref });
      },
    ),
    PillGroup: reactForwardRef<View, Record<string, unknown>>(function MockedPillGroup(props, ref) {
      const Impl = (glassTestHooks.pillSurfaceOverride?.PillGroup ??
        actual.PillGroup) as React.ComponentType<Record<string, unknown>>;
      return createElement(Impl, { ...props, ref });
    }),
  };
});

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

interface CapturedNativeStyle {
  kind: "glass-view" | "glass-container";
  testID: string | undefined;
  resolvedStyle: Record<string, unknown>;
  dependencies: string[];
  maxUnistylesKeysPerEntry: number;
}

/**
 * Mirrors `withUnistyles.native.tsx`'s `getSecrets`: flattens only one array level
 * (`styleProps.flat()`), resolves at most the first `unistyles_*` key per entry, and
 * `Object.assign`s the result so nested arrays become ignored numeric keys (`"0"`, `"1"`, ...).
 */
function resolveNativeWithUnistylesStyle(styleProps: unknown): {
  resolvedStyle: Record<string, unknown>;
  dependencies: string[];
  maxUnistylesKeysPerEntry: number;
} {
  const entries = Array.isArray(styleProps) ? styleProps.flat() : [styleProps];
  const resolvedStyle: Record<string, unknown> = {};
  const dependencies: string[] = [];
  let maxUnistylesKeysPerEntry = 0;

  for (const entry of entries.filter(Boolean)) {
    if (typeof entry !== "object" || entry === null) {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const unistylesKeys = Object.keys(record).filter((key) => key.startsWith("unistyles_"));
    maxUnistylesKeysPerEntry = Math.max(maxUnistylesKeysPerEntry, unistylesKeys.length);

    if (unistylesKeys.length > 0) {
      const secret = record[unistylesKeys[0]] as {
        uni__getStyles: () => Record<string, unknown>;
        uni__dependencies: string[];
      };
      Object.assign(resolvedStyle, secret.uni__getStyles());
      dependencies.push(...secret.uni__dependencies);
    } else {
      Object.assign(resolvedStyle, record);
    }
  }

  return { resolvedStyle, dependencies, maxUnistylesKeysPerEntry };
}

function createNativeWithUnistylesRecorder() {
  const captures: CapturedNativeStyle[] = [];

  const recordWithUnistyles =
    (originalWithUnistyles: WithUnistylesFactory): WithUnistylesFactory =>
    (component, mapping) => {
      const Wrapped = originalWithUnistyles(component, mapping) as React.ComponentType<
        Record<string, unknown>
      >;
      return forwardRef<unknown, Record<string, unknown>>(
        function NativeStyleCapturingUnistyles(props, ref) {
          const captured = resolveNativeWithUnistylesStyle(props.style);
          // `PillSurface` sets `glassEffectStyle`; `PillGroup` sets `spacing` on its container.
          const kind: CapturedNativeStyle["kind"] =
            "glassEffectStyle" in props ? "glass-view" : "glass-container";
          captures.push({
            kind,
            testID: typeof props.testID === "string" ? props.testID : undefined,
            ...captured,
          });
          // React Native silently ignores numeric keys produced by Object.assign(acc, nestedArray);
          // strip them only when forwarding to DOM so CSSStyleDeclaration doesn't throw before assertions run.
          const domSafeStyle = Object.fromEntries(
            Object.entries(captured.resolvedStyle).filter(([key]) => !/^\d+$/.test(key)),
          );
          return React.createElement(Wrapped, {
            ...props,
            style: domSafeStyle,
            ref,
          });
        },
      );
    };

  return { captures, recordWithUnistyles };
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

const hoverStageStyle = { padding: 24, gap: 16, flexDirection: "row" } as const;
const hoverOutsideStyle = { width: 24, height: 24 } as const;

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

  it("updates FloatingButton surface fill on hover for raised and primary tones and ignores hover when disabled", async () => {
    act(() => {
      UnistylesRuntime.setTheme("darkPureBlack");
      root.render(
        <View style={hoverStageStyle}>
          <View testID="outside" style={hoverOutsideStyle} />
          <FloatingButton
            icon={X}
            accessibilityLabel="Raised"
            onPress={vi.fn()}
            testID="floating-raised"
          />
          <FloatingButton
            icon={X}
            tone="primary"
            accessibilityLabel="Primary"
            onPress={vi.fn()}
            testID="floating-primary"
          />
          <FloatingButton
            icon={X}
            disabled
            accessibilityLabel="Disabled"
            onPress={vi.fn()}
            testID="floating-disabled"
          />
        </View>,
      );
    });

    const outside = page.getByTestId("outside");
    await outside.hover();

    for (const testID of ["floating-raised", "floating-primary"] as const) {
      const btn = host.querySelector<HTMLElement>(`[data-testid="${testID}"]`)!;
      const surface = btn.parentElement as HTMLElement;
      const restBg = getComputedStyle(surface).backgroundColor;

      await page.getByTestId(testID).hover();
      await expect.poll(() => getComputedStyle(surface).backgroundColor).not.toBe(restBg);
      const hoverBg = getComputedStyle(surface).backgroundColor;

      fireEvent.mouseDown(btn, { button: 0 });
      await expect.poll(() => getComputedStyle(surface).backgroundColor).not.toBe(hoverBg);
      fireEvent.mouseUp(btn, { button: 0 });

      await outside.hover();
      await expect.poll(() => getComputedStyle(surface).backgroundColor).toBe(restBg);
    }

    const disabledBtn = host.querySelector<HTMLElement>('[data-testid="floating-disabled"]')!;
    const disabledSurface = disabledBtn.parentElement as HTMLElement;
    const disabledRestBg = getComputedStyle(disabledSurface).backgroundColor;
    await page.getByTestId("floating-disabled").hover({ force: true });
    expect(getComputedStyle(disabledSurface).backgroundColor).toBe(disabledRestBg);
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

  it("preserves nested position styles and separate unistyles secrets through native 1-level withUnistyles", () => {
    const recorder = createNativeWithUnistylesRecorder();
    try {
      glassTestHooks.withUnistylesWrapper = recorder.recordWithUnistyles;
      const ios = createGlassPillSurface(createFakeGlassAdapter(true));
      glassTestHooks.pillSurfaceOverride = ios;

      const pillThemeFirst = {
        unistyles_pill_first: {
          uni__getStyles: () => ({ borderColor: "#123456" }),
          uni__dependencies: ["Theme"],
        },
      } as unknown as ViewStyle;
      const pillThemeSecond = {
        unistyles_pill_second: {
          uni__getStyles: () => ({ opacity: 0.75 }),
          uni__dependencies: ["AdaptiveThemes"],
        },
      } as unknown as ViewStyle;
      const groupThemeFirst = {
        unistyles_group_first: {
          uni__getStyles: () => ({ paddingHorizontal: 8 }),
          uni__dependencies: ["Theme"],
        },
      } as unknown as ViewStyle;
      const groupThemeSecond = {
        unistyles_group_second: {
          uni__getStyles: () => ({ paddingVertical: 4 }),
          uni__dependencies: ["AdaptiveThemes"],
        },
      } as unknown as ViewStyle;

      act(() =>
        root.render(
          <FloatingActionButton
            icon={X}
            accessibilityLabel="Jump to file"
            bottomInset={20}
            onPress={vi.fn()}
            testID="changes-jump-to-file"
          />,
        ),
      );

      const fabCaptures = recorder.captures.filter((entry) => entry.kind === "glass-view");
      expect(fabCaptures).toHaveLength(1);
      expect(fabCaptures[0].resolvedStyle).toMatchObject({
        position: "absolute",
        right: FLOATING_RAIL,
        bottom: FLOATING_GAP + 20,
        width: FLOATING_CONTROL_SIZE,
        height: FLOATING_CONTROL_SIZE,
        borderRadius: FLOATING_CONTROL_SIZE / 2,
        borderWidth: FLOATING_CHROME_BORDER_WIDTH,
      });
      expect(fabCaptures[0].maxUnistylesKeysPerEntry).toBeLessThanOrEqual(1);

      recorder.captures.length = 0;

      act(() =>
        root.render(
          <ios.PillGroup
            testID="ios-nested-group"
            style={[
              { flexDirection: "row", alignItems: "center" },
              [{ gap: FLOATING_GAP }, [{ marginBottom: 10 }, groupThemeFirst, groupThemeSecond]],
            ]}
          >
            <FloatingCapsule
              testID="ios-nested-capsule"
              style={[[{ marginTop: 6 }, pillThemeFirst, pillThemeSecond]]}
            >
              <Text>Capsule</Text>
            </FloatingCapsule>
          </ios.PillGroup>,
        ),
      );

      const capsuleCapture = recorder.captures.find(
        (entry) => entry.kind === "glass-view" && entry.testID === "ios-nested-capsule",
      );
      expect(capsuleCapture).toBeDefined();
      expect(capsuleCapture!.resolvedStyle).toMatchObject({
        height: FLOATING_CONTROL_SIZE,
        flexDirection: "row",
        alignItems: "center",
        marginTop: 6,
        borderColor: "#123456",
        opacity: 0.75,
      });
      expect(capsuleCapture!.dependencies).toEqual(
        expect.arrayContaining(["Theme", "AdaptiveThemes"]),
      );
      expect(capsuleCapture!.maxUnistylesKeysPerEntry).toBe(1);

      const groupCapture = recorder.captures.find(
        (entry) => entry.kind === "glass-container" && entry.testID === "ios-nested-group",
      );
      expect(groupCapture).toBeDefined();
      expect(groupCapture!.resolvedStyle).toMatchObject({
        flexDirection: "row",
        alignItems: "center",
        gap: FLOATING_GAP,
        marginBottom: 10,
        paddingHorizontal: 8,
        paddingVertical: 4,
      });
      expect(groupCapture!.dependencies).toEqual(
        expect.arrayContaining(["Theme", "AdaptiveThemes"]),
      );
      expect(groupCapture!.maxUnistylesKeysPerEntry).toBe(1);
    } finally {
      glassTestHooks.pillSurfaceOverride = null;
      glassTestHooks.withUnistylesWrapper = null;
    }
  });
});
