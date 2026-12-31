// @vitest-environment jsdom
import React, { createRef, forwardRef } from "react";
import { cleanup, render } from "@testing-library/react";
import { LucideProvider, useLucideContext } from "lucide-react-native/context";
import { afterEach, describe, expect, test } from "vitest";
import { createLucideIconFactory } from "../lucide-icon/src/create-icon";

afterEach(cleanup);

interface CapturedCall {
  props: Record<string, unknown>;
  ref: unknown;
}

function flattenStyle(style: unknown): Record<string, unknown> | undefined {
  if (style == null || typeof style === "boolean") return undefined;
  if (Array.isArray(style)) {
    const merged: Record<string, unknown> = {};
    for (const entry of style) {
      const flat = flattenStyle(entry);
      if (flat) Object.assign(merged, flat);
    }
    return merged;
  }
  if (typeof style === "object") return style as Record<string, unknown>;
  return undefined;
}

function createHarness() {
  const calls: CapturedCall[] = [];
  const NativeIconView = forwardRef<unknown, Record<string, unknown>>(
    function FakeNativeLucideIconView(props, ref) {
      calls.push({ props, ref });
      return React.createElement("span", { "data-testid": "native-lucide-icon" });
    },
  );
  const createIcon = createLucideIconFactory({
    NativeIconView: NativeIconView as never,
    useLucideContext,
    flattenStyle,
  });
  return { calls, createIcon };
}

describe("GPUI lucide-create-icon adapter", () => {
  test("respects LucideProvider 1.5 desktop strokeWidth default and explicit overrides", () => {
    const { calls, createIcon } = createHarness();
    const Settings = createIcon({ name: "settings" });
    expect(Settings.displayName).toBe("Settings");

    render(
      React.createElement(
        LucideProvider,
        { strokeWidth: 1.5 },
        React.createElement(Settings, { size: 16, color: "#e8ecea" }),
        React.createElement(Settings, { size: 16, color: "#e8ecea", strokeWidth: 2.4 }),
      ),
    );

    expect(calls).toHaveLength(2);
    expect(calls[0].props).toMatchObject({
      iconName: "settings",
      size: 16,
      strokeColor: "#e8ecea",
      fillColor: undefined,
      strokeWidth: 1.5,
      style: { width: 16, height: 16 },
    });
    expect(calls[1].props).toMatchObject({
      iconName: "settings",
      size: 16,
      strokeWidth: 2.4,
    });
  });

  test("computes absoluteStrokeWidth as strokeWidth * 24 / size", () => {
    const { calls, createIcon } = createHarness();
    const X = createIcon({ name: "x" });

    render(
      React.createElement(X, {
        size: 12,
        strokeWidth: 1.5,
        absoluteStrokeWidth: true,
        color: "#ffffff",
      }),
    );

    expect(calls[0].props).toMatchObject({
      iconName: "x",
      size: 12,
      strokeWidth: 3,
      strokeColor: "#ffffff",
    });
  });

  test("uses style.color fallback when color prop is omitted and strips color from forwarded ViewStyle", () => {
    const { calls, createIcon } = createHarness();
    const Network = createIcon({ name: "network" });

    render(
      React.createElement(Network, {
        size: 14,
        style: [{ color: "#8a9099", marginTop: 1 }, { flexShrink: 0 }],
      }),
    );

    expect(calls[0].props.strokeColor).toBe("#8a9099");
    const flatForwarded = flattenStyle(calls[0].props.style);
    expect(flatForwarded).toEqual({ width: 14, height: 14, marginTop: 1, flexShrink: 0 });
    expect(flatForwarded).not.toHaveProperty("color");
  });

  test("handles transparent/none fill, monochrome fill, currentColor fill, and dual-color fill", () => {
    const { calls, createIcon } = createHarness();
    const CircleAlert = createIcon({ name: "circle-alert" });
    const Play = createIcon({ name: "play" });
    const Square = createIcon({ name: "square" });

    render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(Play, { size: 14, color: "#ffffff", fill: "transparent" }),
        React.createElement(Play, { size: 14, color: "#ffffff", fill: "none" }),
        React.createElement(Square, { size: 10, color: "white", fill: "white" }),
        React.createElement(CircleAlert, { size: 12, color: "#111315", fill: "#f59e0b" }),
        React.createElement(CircleAlert, { size: 12, color: "#111315", fill: "currentColor" }),
      ),
    );

    expect(calls[0].props).toMatchObject({ strokeColor: "#ffffff", fillColor: undefined });
    expect(calls[1].props).toMatchObject({ strokeColor: "#ffffff", fillColor: undefined });
    expect(calls[2].props).toMatchObject({ strokeColor: "white", fillColor: "white" });
    expect(calls[3].props).toMatchObject({ strokeColor: "#111315", fillColor: "#f59e0b" });
    expect(calls[4].props).toMatchObject({ strokeColor: "#111315", fillColor: "#111315" });
  });

  test("folds opacity prop into style and preserves transform, testID, accessibilityLabel, and ref", () => {
    const { calls, createIcon } = createHarness();
    const ChevronRight = createIcon({ name: "chevron-right" });
    const ref = createRef<unknown>();

    render(
      React.createElement(ChevronRight, {
        ref,
        size: 14,
        color: "#cccccc",
        opacity: 0.8,
        style: { transform: [{ rotate: "90deg" }] },
        testID: "setup-chevron",
        accessibilityLabel: "Expand command",
      }),
    );

    expect(calls[0].ref).toBe(ref);
    expect(calls[0].props.testID).toBe("setup-chevron");
    expect(calls[0].props.accessibilityLabel).toBe("Expand command");
    expect(flattenStyle(calls[0].props.style)).toEqual({
      width: 14,
      height: 14,
      opacity: 0.8,
      transform: [{ rotate: "90deg" }],
    });
  });

  test("works cleanly with withUnistyles wrappers", () => {
    const { calls, createIcon } = createHarness();
    const CircleAlert = createIcon({ name: "circle-alert" });

    // Simulate GPUI's withUnistyles wrapper calling the icon component with theme-derived props.
    function FakeWithUnistyles(props: {
      size?: number;
      uniProps?: (theme: { surface0: string; amber: string }) => Record<string, unknown>;
    }) {
      const theme = { surface0: "#111315", amber: "#f59e0b" };
      const { uniProps, ...rest } = props;
      const mapped = uniProps ? uniProps(theme) : {};
      return React.createElement(CircleAlert, { ...mapped, ...rest });
    }
    FakeWithUnistyles.displayName = CircleAlert.displayName;

    expect(FakeWithUnistyles.displayName).toBe("CircleAlert");
    render(
      React.createElement(FakeWithUnistyles, {
        size: 12,
        uniProps: (t) => ({ color: t.surface0, fill: t.amber }),
      }),
    );

    expect(calls[0].props).toMatchObject({
      iconName: "circle-alert",
      size: 12,
      strokeColor: "#111315",
      fillColor: "#f59e0b",
    });
  });

  test("normalizes string icon names and defaults unset colors to black", () => {
    const { calls, createIcon } = createHarness();
    const CircleAlert = createIcon("CircleAlert");
    expect(CircleAlert.displayName).toBe("CircleAlert");

    render(React.createElement(CircleAlert, {}));
    expect(calls[0].props).toMatchObject({
      iconName: "circle-alert",
      size: 24,
      strokeColor: "#000000",
      fillColor: undefined,
      strokeWidth: 2,
    });
  });
});
