/**
 * @vitest-environment jsdom
 */
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Animated, type View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TimelineStickyScroll } from "@getpaseo/plugin/client/ui";
import {
  attachNativeScrollY,
  createTimelineScrollListeners,
  locateInDomScrollContent,
  locateInScrollContent,
  TimelineStickyScrollContext,
  useTimelineScroll,
  type NativeScrollHost,
  type TimelineStickyScrollContextValue,
} from "./timeline-scroll";

describe("timeline-scroll", () => {
  let container: HTMLDivElement;
  let root: Root;
  let latest: TimelineStickyScroll | null = null;

  function Consumer() {
    latest = useTimelineScroll();
    return null;
  }

  function render(node: ReactNode) {
    act(() => root.render(node));
  }

  beforeEach(() => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    latest = null;
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("returns null outside a timeline viewport", () => {
    render(<Consumer />);
    expect(latest).toBeNull();
  });

  function renderWithScroll(value: TimelineStickyScrollContextValue) {
    render(
      <TimelineStickyScrollContext.Provider value={value}>
        <Consumer />
      </TimelineStickyScrollContext.Provider>,
    );
  }

  it("exposes the timeline scroll context inside a provider", () => {
    const listeners = createTimelineScrollListeners();
    const scrollY = new Animated.Value(0);
    const locate = vi.fn();
    const value: TimelineStickyScrollContextValue = {
      scrollY,
      topInset: 56,
      locate,
      subscribe: listeners.subscribe,
    };
    renderWithScroll(value);
    expect(latest).toBe(value);
    expect(latest?.scrollY).toBe(scrollY);
    expect(latest?.topInset).toBe(56);
  });

  it("notifies subscribed listeners and honors unsubscribe", () => {
    const listeners = createTimelineScrollListeners();
    const a = vi.fn();
    const b = vi.fn();
    const offA = listeners.subscribe(a);
    listeners.subscribe(b);

    listeners.notify();
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);

    offA();
    listeners.notify();
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);
  });

  it("attaches Animated.attachNativeEvent to the inner native scroll ref", () => {
    const detach = vi.fn();
    const attachNativeEvent = vi.fn(() => ({ detach }));
    const scrollY = new Animated.Value(0);
    const nativeNode = { tag: 42 };
    const scrollView: NativeScrollHost = { getNativeScrollRef: () => nativeNode };

    const handle = attachNativeScrollY({ attachNativeEvent }, scrollView, scrollY);
    expect(attachNativeEvent).toHaveBeenCalledWith(nativeNode, "onScroll", [
      { nativeEvent: { contentOffset: { y: scrollY } } },
    ]);
    handle?.detach();
    expect(detach).toHaveBeenCalledTimes(1);
  });

  it("returns null when attachNativeEvent or scrollView is absent", () => {
    const scrollY = new Animated.Value(0);
    expect(attachNativeScrollY({}, { getNativeScrollRef: () => ({}) }, scrollY)).toBeNull();
    expect(attachNativeScrollY({ attachNativeEvent: vi.fn() }, null, scrollY)).toBeNull();
  });

  it("locates a native view relative to the scroll view inner content node", () => {
    const inner = { tag: 99 };
    const scrollView: NativeScrollHost = { getInnerViewRef: () => inner };
    const measureLayout = vi.fn(
      (_relative: unknown, onSuccess: (x: number, y: number, w: number, h: number) => void) => {
        onSuccess(12, 340, 300, 180);
      },
    );
    const node = { measureLayout } as unknown as View;
    const done = vi.fn();

    locateInScrollContent(scrollView, node, done);
    expect(measureLayout).toHaveBeenCalledWith(inner, expect.any(Function), expect.any(Function));
    expect(done).toHaveBeenCalledWith(340);
  });

  it("locates a DOM element in scroll-content coordinates", () => {
    const rect = (x: number, y: number, width: number, height: number): DOMRect => ({
      x,
      y,
      width,
      height,
      top: y,
      left: x,
      right: x + width,
      bottom: y + height,
      toJSON: () => ({}),
    });
    const scrollContainer = document.createElement("div");
    Object.defineProperty(scrollContainer, "scrollTop", { value: 250, configurable: true });
    scrollContainer.getBoundingClientRect = () => rect(0, 100, 400, 600);
    const node = document.createElement("div");
    node.getBoundingClientRect = () => rect(16, 220, 360, 200);
    const done = vi.fn();

    locateInDomScrollContent(scrollContainer, node, done);
    // 220 - 100 + 250 = 370
    expect(done).toHaveBeenCalledWith(370);
  });
});
