// @vitest-environment jsdom
import React, { useEffect } from "react";
import { cleanup, render, screen } from "@testing-library/react";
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

const VIEWPORT_SIZE = { width: 800, height: 600 };
const CANVAS_ORIGIN = { x: 100, y: 50 };
const CONTENT_SIZE = { width: 1600, height: 1000 };
const FIT_OPTIONS = { padding: 100 };

vi.mock("react-native", async () => {
  const actual = await vi.importActual<typeof import("react-native")>("react-native");
  const MockView = React.forwardRef<
    { measureInWindow: (cb: (x: number, y: number, w: number, h: number) => void) => void },
    Record<string, unknown>
  >(function MockView({ children, ...props }, ref) {
    const onLayout = props.onLayout as
      | ((e: { nativeEvent: { layout: { width: number; height: number } } }) => void)
      | undefined;
    const onContextMenu = props.onContextMenu as
      | ((e: {
          nativeEvent: { pageX: number; pageY: number };
          preventDefault: () => void;
          stopPropagation: () => void;
        }) => void)
      | undefined;

    React.useImperativeHandle(ref, () => ({
      measureInWindow(cb) {
        cb(CANVAS_ORIGIN.x, CANVAS_ORIGIN.y, VIEWPORT_SIZE.width, VIEWPORT_SIZE.height);
      },
    }));

    useEffect(() => {
      onLayout?.({ nativeEvent: { layout: VIEWPORT_SIZE } });
    }, [onLayout]);

    const handleDomContextMenu = onContextMenu
      ? (event: React.MouseEvent<HTMLDivElement>) => {
          onContextMenu({
            nativeEvent: { pageX: event.clientX, pageY: event.clientY },
            preventDefault: () => event.preventDefault(),
            stopPropagation: () => event.stopPropagation(),
          });
        }
      : undefined;

    return React.createElement(
      "div",
      { "data-testid": props.testID, onContextMenu: handleDomContextMenu },
      children as React.ReactNode,
    );
  });
  return { ...actual, View: MockView };
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function dispatchRightClick(target: HTMLElement, pageX: number, pageY: number): MouseEvent {
  const event = new MouseEvent("contextmenu", {
    bubbles: true,
    cancelable: true,
    button: 2,
    clientX: pageX,
    clientY: pageY,
  });
  target.dispatchEvent(event);
  return event;
}

describe("ZoomableViewport (GPUI) context menu", () => {
  it("fires onContentContextMenu only when right-clicking inside the rendered image bounds", () => {
    const onContentContextMenu = vi.fn();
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

    const canvas = screen.getByTestId("vp-canvas");

    // Viewport is 800x600 at window origin (100, 50); fitted 600x375 content sits at
    // local x: 100..700, y: 112.5..487.5 => window x: 200..800, y: 162.5..537.5.
    const backdropEvent = dispatchRightClick(canvas, 150, 100);
    expect(onContentContextMenu).not.toHaveBeenCalled();
    expect(backdropEvent.defaultPrevented).toBe(false);

    const imageEvent = dispatchRightClick(canvas, 500, 350);
    expect(onContentContextMenu).toHaveBeenCalledTimes(1);
    expect(onContentContextMenu).toHaveBeenCalledWith({ pageX: 500, pageY: 350 });
    expect(imageEvent.defaultPrevented).toBe(true);
  });

  it("does not prevent default when onContentContextMenu is omitted", () => {
    render(
      <ZoomableViewport contentSize={CONTENT_SIZE} fit={FIT_OPTIONS} testID="vp">
        <div />
      </ZoomableViewport>,
    );

    const event = dispatchRightClick(screen.getByTestId("vp-canvas"), 500, 350);
    expect(event.defaultPrevented).toBe(false);
  });
});
