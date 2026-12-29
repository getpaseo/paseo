// @vitest-environment jsdom
import React, { act } from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ZoomableViewport } from "./index.gpui";

vi.mock("react-native-unistyles", async () => {
  const { lightTheme } = await vi.importActual<typeof import("@/styles/theme")>("@/styles/theme");
  return {
    StyleSheet: {
      create: (factory: unknown) => (typeof factory === "function" ? factory(lightTheme) : factory),
    },
    useUnistyles: () => ({ theme: lightTheme }),
    withUnistyles: <T,>(Component: T) => Component,
  };
});

vi.mock("./toolbar", () => ({
  ViewportToolbar: () => null,
}));

const capturedProps: Record<string, Record<string, unknown>> = {};
let canvasWindowOrigin = { x: 100, y: 50 };

vi.mock("react-native", async () => {
  const actual = await vi.importActual<typeof import("react-native")>("react-native");
  const MockView = React.forwardRef<
    { measureInWindow: (cb: (x: number, y: number, w: number, h: number) => void) => void },
    Record<string, unknown>
  >(function MockView({ children, ...props }, ref) {
    if (typeof props.testID === "string") {
      capturedProps[props.testID] = props;
    }
    if (props.testID === "vp-canvas") {
      const handle = {
        measureInWindow(cb: (x: number, y: number, w: number, h: number) => void) {
          cb(canvasWindowOrigin.x, canvasWindowOrigin.y, 800, 600);
        },
      };
      if (typeof ref === "function") ref(handle);
      else if (ref) (ref as { current: unknown }).current = handle;
    }
    return React.createElement("div", { "data-testid": props.testID }, children as React.ReactNode);
  });
  return { ...actual, View: MockView };
});

beforeEach(() => {
  for (const key of Object.keys(capturedProps)) delete capturedProps[key];
  canvasWindowOrigin = { x: 100, y: 50 };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const CONTENT_SIZE = { width: 1600, height: 1000 };
const FIT_OPTIONS = { padding: 100 };

function renderLaidOutViewport(
  onContentContextMenu?: (event: { pageX: number; pageY: number }) => void,
) {
  render(
    <ZoomableViewport
      contentSize={CONTENT_SIZE}
      fit={FIT_OPTIONS}
      onContentContextMenu={onContentContextMenu}
      testID="vp"
    >
      <div />
    </ZoomableViewport>,
  );
  // Layout viewport to 800x600 => fitted 600x375 centered at local (400, 300)
  // => local bounds x: 100..700, y: 112.5..487.5
  // => window bounds (origin 100, 50) x: 200..800, y: 162.5..537.5
  const onLayout = capturedProps.vp.onLayout as (e: {
    nativeEvent: { layout: { width: number; height: number } };
  }) => void;
  act(() => {
    onLayout({ nativeEvent: { layout: { width: 800, height: 600 } } });
  });
}

describe("ZoomableViewport (GPUI) context menu", () => {
  it("fires onContentContextMenu only when right-clicking inside the rendered image bounds", () => {
    const onContentContextMenu = vi.fn();
    renderLaidOutViewport(onContentContextMenu);

    const onContextMenu = capturedProps["vp-canvas"].onContextMenu as (event: {
      nativeEvent: { pageX: number; pageY: number };
      preventDefault: () => void;
      stopPropagation: () => void;
    }) => void;
    expect(typeof onContextMenu).toBe("function");

    // Backdrop click in window coordinates (150, 100) -> canvas local (50, 50), outside image.
    const backdropPrevent = vi.fn();
    const backdropStop = vi.fn();
    act(() => {
      onContextMenu({
        nativeEvent: { pageX: 150, pageY: 100 },
        preventDefault: backdropPrevent,
        stopPropagation: backdropStop,
      });
    });
    expect(onContentContextMenu).not.toHaveBeenCalled();
    expect(backdropPrevent).not.toHaveBeenCalled();
    expect(backdropStop).not.toHaveBeenCalled();

    // Image click in window coordinates (500, 350) -> canvas local (400, 300), inside image.
    const imagePrevent = vi.fn();
    const imageStop = vi.fn();
    act(() => {
      onContextMenu({
        nativeEvent: { pageX: 500, pageY: 350 },
        preventDefault: imagePrevent,
        stopPropagation: imageStop,
      });
    });
    expect(onContentContextMenu).toHaveBeenCalledTimes(1);
    expect(onContentContextMenu).toHaveBeenCalledWith({ pageX: 500, pageY: 350 });
    expect(imagePrevent).toHaveBeenCalledTimes(1);
    expect(imageStop).toHaveBeenCalledTimes(1);
  });

  it("does not attach onContextMenu when onContentContextMenu is omitted", () => {
    renderLaidOutViewport(undefined);
    expect(capturedProps["vp-canvas"].onContextMenu).toBeUndefined();
  });
});
