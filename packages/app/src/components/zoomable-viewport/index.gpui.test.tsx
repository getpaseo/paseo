// @vitest-environment jsdom
import React, { act } from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { theme, viewPropsByTestId } = vi.hoisted(() => ({
  theme: {
    spacing: { 1: 4, 2: 8, 3: 12, 4: 16 },
    iconSize: { sm: 14, md: 18, lg: 22 },
    borderWidth: { 1: 1 },
    opacity: { 50: 0.5 },
    borderRadius: { full: 999, md: 6, lg: 8 },
    fontSize: { xs: 11, sm: 13, base: 15 },
    fontWeight: { normal: "400" },
    colors: {
      surface1: "#111",
      surface2: "#222",
      foreground: "#fff",
      foregroundMuted: "#aaa",
      border: "#555",
      borderAccent: "#444",
      interactionHighlight: "#333",
    },
  },
  viewPropsByTestId: new Map<string, Record<string, unknown>>(),
}));

vi.mock("react-native-unistyles", () => ({
  StyleSheet: {
    create: (factory: unknown) => (typeof factory === "function" ? factory(theme) : factory),
  },
  withUnistyles: (Component: React.ComponentType<Record<string, unknown>>) => Component,
}));

vi.mock("@/constants/layout", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useIsCompactFormFactor: () => false,
  };
});

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) =>
      ({
        "message.diagram.zoomIn": "Zoom in",
        "message.diagram.zoomOut": "Zoom out",
        "message.diagram.resetZoom": "Reset zoom",
      })[key] ?? key,
  }),
}));

vi.mock("react-native", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("react-native");
  const ReactActual = await import("react");
  const View = ReactActual.forwardRef(function MockView(
    props: Record<string, unknown>,
    _ref: unknown,
  ) {
    if (typeof props.testID === "string") {
      viewPropsByTestId.set(props.testID, props);
    }
    return ReactActual.createElement(
      "div",
      { "data-testid": props.testID },
      props.children as React.ReactNode,
    );
  });
  return { ...actual, View };
});

import { ZoomableViewport } from "./index.gpui";

const CONTENT_SIZE = { width: 1600, height: 1000 };
const FIT_PADDING = { padding: 100 };

function flattenStyle(style: unknown): Record<string, unknown> {
  return Object.assign({}, ...(Array.isArray(style) ? style.filter(Boolean) : [style ?? {}]));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  viewPropsByTestId.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("GPUI ZoomableViewport seam", () => {
  it("zooms via wheel, updates grab cursor on drag, resets on double-click, and dismisses only on outside clicks", () => {
    const onOutside = vi.fn();
    const { getByTestId } = render(
      <ZoomableViewport
        contentSize={CONTENT_SIZE}
        fit={FIT_PADDING}
        onPressOutsideContent={onOutside}
        testID="vp"
        wheelActivation="always"
      >
        <div data-testid="vp-child" />
      </ZoomableViewport>,
    );

    const rootProps = viewPropsByTestId.get("vp");
    expect(rootProps?.onLayout).toBeTypeOf("function");
    act(() => {
      (rootProps!.onLayout as (event: unknown) => void)({
        nativeEvent: { layout: { width: 800, height: 600 } },
      });
    });

    const getCanvas = () => viewPropsByTestId.get("vp-canvas")!;
    const canvasCursor = () => flattenStyle(getCanvas().style).cursor;
    const isResetDisabled = () =>
      getByTestId("zoomable-viewport-reset").getAttribute("aria-disabled") === "true";

    // Fitted 600x375 centered at (400, 300) => x: 100..700, y: 112.5..487.5.
    expect(canvasCursor()).toBe("default");
    expect(isResetDisabled()).toBe(true);

    // Click inside the image does not dismiss.
    act(() => {
      (getCanvas().onPointerDown as (e: unknown) => void)({
        nativeEvent: { button: 0, pageX: 400, pageY: 300, offsetX: 400, offsetY: 300 },
      });
      (getCanvas().onPointerUp as (e: unknown) => void)({
        nativeEvent: { button: 0, pageX: 400, pageY: 300, offsetX: 400, offsetY: 300 },
      });
    });
    expect(onOutside).not.toHaveBeenCalled();

    // Click outside the image dismisses.
    act(() => {
      (getCanvas().onPointerDown as (e: unknown) => void)({
        nativeEvent: { button: 0, pageX: 20, pageY: 20, offsetX: 20, offsetY: 20 },
      });
      (getCanvas().onPointerUp as (e: unknown) => void)({
        nativeEvent: { button: 0, pageX: 20, pageY: 20, offsetX: 20, offsetY: 20 },
      });
    });
    expect(onOutside).toHaveBeenCalledTimes(1);

    // Wheel zooms in twice until content overflows viewport -> reset enables and cursor becomes grab.
    const preventDefault = vi.fn();
    for (let i = 0; i < 2; i += 1) {
      act(() => {
        (getCanvas().onWheel as (e: unknown) => void)({
          preventDefault,
          nativeEvent: {
            deltaY: -100,
            deltaMode: 0,
            ctrlKey: false,
            metaKey: false,
            isPinch: false,
            offsetX: 400,
            offsetY: 300,
          },
        });
      });
    }
    expect(preventDefault).toHaveBeenCalledTimes(2);
    expect(isResetDisabled()).toBe(false);
    expect(canvasCursor()).toBe("grab");

    // Dragging updates cursor to grabbing and never triggers outside dismissal even when releasing near the edge.
    act(() => {
      (getCanvas().onPointerDown as (e: unknown) => void)({
        nativeEvent: { button: 0, pageX: 400, pageY: 300, offsetX: 400, offsetY: 300 },
      });
    });
    expect(canvasCursor()).toBe("grabbing");
    act(() => {
      (getCanvas().onPointerMove as (e: unknown) => void)({
        nativeEvent: { pageX: 440, pageY: 310, offsetX: 440, offsetY: 310 },
      });
      (getCanvas().onPointerUp as (e: unknown) => void)({
        nativeEvent: { button: 0, pageX: 20, pageY: 20, offsetX: 20, offsetY: 20 },
      });
    });
    expect(canvasCursor()).toBe("grab");
    expect(onOutside).toHaveBeenCalledTimes(1);

    // Double-click inside resets zoom back to fit.
    act(() => {
      (getCanvas().onPointerDown as (e: unknown) => void)({
        nativeEvent: { button: 0, pageX: 400, pageY: 300, offsetX: 400, offsetY: 300 },
      });
      (getCanvas().onPointerUp as (e: unknown) => void)({
        nativeEvent: { button: 0, pageX: 400, pageY: 300, offsetX: 400, offsetY: 300 },
      });
      (getCanvas().onPointerDown as (e: unknown) => void)({
        nativeEvent: { button: 0, pageX: 400, pageY: 300, offsetX: 400, offsetY: 300 },
      });
      (getCanvas().onPointerUp as (e: unknown) => void)({
        nativeEvent: { button: 0, pageX: 400, pageY: 300, offsetX: 400, offsetY: 300 },
      });
    });
    expect(canvasCursor()).toBe("default");
    expect(isResetDisabled()).toBe(true);
  });

  it("ignores unmodified wheel events when wheelActivation is modifier, but accepts pinch", () => {
    const { getByTestId } = render(
      <ZoomableViewport contentSize={CONTENT_SIZE} fit={FIT_PADDING} testID="vp">
        <div data-testid="vp-child" />
      </ZoomableViewport>,
    );

    act(() => {
      (viewPropsByTestId.get("vp")!.onLayout as (event: unknown) => void)({
        nativeEvent: { layout: { width: 800, height: 600 } },
      });
    });

    const getCanvas = () => viewPropsByTestId.get("vp-canvas")!;
    const preventDefault = vi.fn();

    act(() => {
      (getCanvas().onWheel as (e: unknown) => void)({
        preventDefault,
        nativeEvent: {
          deltaY: -100,
          deltaMode: 0,
          ctrlKey: false,
          metaKey: false,
          isPinch: false,
          offsetX: 400,
          offsetY: 300,
        },
      });
    });
    expect(preventDefault).not.toHaveBeenCalled();
    expect(getByTestId("zoomable-viewport-reset").getAttribute("aria-disabled")).toBe("true");

    act(() => {
      (getCanvas().onWheel as (e: unknown) => void)({
        preventDefault,
        nativeEvent: {
          deltaY: -100,
          deltaMode: 0,
          ctrlKey: false,
          metaKey: false,
          isPinch: true,
          offsetX: 400,
          offsetY: 300,
        },
      });
    });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(getByTestId("zoomable-viewport-reset").getAttribute("aria-disabled")).not.toBe("true");
  });
});
