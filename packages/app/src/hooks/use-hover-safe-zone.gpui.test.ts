import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import type { View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HoverSafeZoneBridgeHandlers } from "./use-hover-safe-zone";
import { useHoverSafeZone as useGpuiHoverSafeZone } from "./use-hover-safe-zone.gpui";
import { useHoverSafeZone as useNativeHoverSafeZone } from "./use-hover-safe-zone";

let container: HTMLElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

describe("useHoverSafeZone (GPUI)", () => {
  it("returns pointer bridge handlers that keep the card open across the gap and close on leave", () => {
    const onEnterSafeZone = vi.fn();
    const onLeaveSafeZone = vi.fn();
    let bridgeHandlers: HoverSafeZoneBridgeHandlers | null = null;
    const triggerRef = { current: null as View | null };
    const contentRef = { current: null as View | null };

    function Harness() {
      bridgeHandlers = useGpuiHoverSafeZone({
        enabled: true,
        triggerRef,
        contentRef,
        onEnterSafeZone,
        onLeaveSafeZone,
      });
      return null;
    }

    act(() => root.render(React.createElement(Harness)));
    expect(bridgeHandlers).not.toBeNull();

    bridgeHandlers!.onPointerEnter();
    expect(onEnterSafeZone).toHaveBeenCalledTimes(1);
    expect(onLeaveSafeZone).not.toHaveBeenCalled();

    bridgeHandlers!.onPointerLeave();
    expect(onLeaveSafeZone).toHaveBeenCalledTimes(1);
  });

  it("returns null on touch-only native where no hover card bridge exists", () => {
    let bridgeHandlers: HoverSafeZoneBridgeHandlers | null = null;
    const triggerRef = { current: null as View | null };
    const contentRef = { current: null as View | null };

    function Harness() {
      bridgeHandlers = useNativeHoverSafeZone({
        enabled: true,
        triggerRef,
        contentRef,
        onEnterSafeZone: vi.fn(),
        onLeaveSafeZone: vi.fn(),
      });
      return null;
    }

    act(() => root.render(React.createElement(Harness)));
    expect(bridgeHandlers).toBeNull();
  });
});
