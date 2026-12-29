// @vitest-environment jsdom

import { render } from "@testing-library/react";
import { createRef, forwardRef, useLayoutEffect } from "react";
import { Animated, type ScrollView, View } from "react-native";
import { describe, expect, it, vi } from "vitest";
import { EndPinnedScrollView, type EndPinMode, resolveInitialEndPinMode } from "./native-end-pin";
import {
  createGpuiEndPinnedScrollView,
  getInitialEndPinMode as getGpuiInitialEndPinMode,
  type GpuiAnimatedScrollViewProps,
} from "./native-end-pin.gpui";
import { schedulePostCommitTask } from "./post-commit-task";

const MVCP = { minIndexForVisible: 0 };

function createSpyScrollView(onCommit: (props: GpuiAnimatedScrollViewProps) => void) {
  return forwardRef<ScrollView, GpuiAnimatedScrollViewProps>(
    function SpyScrollView(props, forwardedRef) {
      useLayoutEffect(() => {
        onCommit(props);
      });
      const { pinToEnd: _pinToEnd, ...scrollProps } = props;
      return <Animated.ScrollView {...scrollProps} ref={forwardedRef} />;
    },
  );
}

describe("native-end-pin (default)", () => {
  it("reports native initial end-pinning only on Android and never synchronous", () => {
    expect(resolveInitialEndPinMode("android")).toBe("native");
    expect(resolveInitialEndPinMode("ios")).toBe("none");
    expect(resolveInitialEndPinMode("web")).toBe("none");
  });

  it("renders dummy anchor views for initial and following modes and omits them when off", () => {
    const child = <View testID="row" />;

    const { container, rerender } = render(
      <EndPinnedScrollView endPinMode="initial">{child}</EndPinnedScrollView>,
    );
    expect(container.querySelector("#paseo-initial-end-pin")).not.toBeNull();
    expect(container.querySelector("#paseo-end-pin")).toBeNull();

    rerender(<EndPinnedScrollView endPinMode="following">{child}</EndPinnedScrollView>);
    expect(container.querySelector("#paseo-end-pin")).not.toBeNull();
    expect(container.querySelector("#paseo-initial-end-pin")).toBeNull();

    rerender(<EndPinnedScrollView endPinMode="off">{child}</EndPinnedScrollView>);
    expect(container.querySelector("#paseo-initial-end-pin")).toBeNull();
    expect(container.querySelector("#paseo-end-pin")).toBeNull();
  });
});

describe("post-commit committed content size reporting", () => {
  it("runs in a post-commit microtask ahead of macrotasks and cancels cleanly", async () => {
    const order: string[] = [];
    setTimeout(() => order.push("macrotask"), 0);
    const cancelFirst = schedulePostCommitTask(() => order.push("first"));
    const cancelSecond = schedulePostCommitTask(() => order.push("second"));

    cancelFirst();
    expect(order).toEqual([]);

    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual(["second", "macrotask"]);
    cancelSecond();
  });

  it("reports committed inner content size in initial mode only and cancels on unmount", async () => {
    const onContentSizeChange = vi.fn();
    const ref = createRef<ScrollView>();
    const { rerender, unmount } = render(
      <EndPinnedScrollView ref={ref} endPinMode="initial" onContentSizeChange={onContentSizeChange}>
        <View testID="row" />
      </EndPinnedScrollView>,
    );

    const inner = (
      ref.current as unknown as { getInnerViewRef?: () => HTMLElement | null } | null
    )?.getInnerViewRef?.();
    expect(inner).not.toBeNull();
    vi.spyOn(inner!, "getBoundingClientRect").mockReturnValue({
      width: 390,
      height: 640,
      top: 0,
      left: 0,
      bottom: 640,
      right: 390,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // Not called synchronously inside commit; fires in the post-commit microtask.
    expect(onContentSizeChange).toHaveBeenCalledTimes(0);
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(onContentSizeChange).toHaveBeenCalledTimes(1);
    expect(onContentSizeChange).toHaveBeenCalledWith(390, 640);

    // Switching to following does not schedule another post-commit read.
    rerender(
      <EndPinnedScrollView
        ref={ref}
        endPinMode="following"
        onContentSizeChange={onContentSizeChange}
      >
        <View testID="row" />
      </EndPinnedScrollView>,
    );
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(onContentSizeChange).toHaveBeenCalledTimes(1);

    // Re-entering initial schedules a microtask that cancels cleanly on unmount before draining.
    rerender(
      <EndPinnedScrollView ref={ref} endPinMode="initial" onContentSizeChange={onContentSizeChange}>
        <View testID="row" />
      </EndPinnedScrollView>,
    );
    unmount();
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(onContentSizeChange).toHaveBeenCalledTimes(1);
  });
});

describe("native-end-pin (gpui)", () => {
  it("reports synchronous initial end-pinning", () => {
    expect(getGpuiInitialEndPinMode()).toBe("synchronous");
  });

  it.each<{ mode: EndPinMode; expectedPinToEnd: boolean }>([
    { mode: "initial", expectedPinToEnd: true },
    { mode: "following", expectedPinToEnd: true },
    { mode: "off", expectedPinToEnd: false },
  ])(
    "passes pinToEnd=$expectedPinToEnd for endPinMode=$mode without dummy anchor views",
    ({ mode, expectedPinToEnd }) => {
      let committedProps: GpuiAnimatedScrollViewProps | null = null;
      const ref = createRef<ScrollView>();
      const TestEndPinnedScrollView = createGpuiEndPinnedScrollView(
        createSpyScrollView((props) => {
          committedProps = props;
        }),
      );
      const child = <View testID="chat-row" />;

      const { container } = render(
        <TestEndPinnedScrollView ref={ref} endPinMode={mode} maintainVisibleContentPosition={MVCP}>
          {child}
        </TestEndPinnedScrollView>,
      );

      expect(committedProps).not.toBeNull();
      expect(committedProps!.pinToEnd).toBe(expectedPinToEnd);
      expect(committedProps!.innerViewRef).toBeDefined();
      expect(committedProps!.maintainVisibleContentPosition).toEqual(
        mode === "off" ? MVCP : undefined,
      );
      expect(ref.current).not.toBeNull();
      expect(container.querySelector("#paseo-initial-end-pin")).toBeNull();
      expect(container.querySelector("#paseo-end-pin")).toBeNull();
      expect(container.querySelector('[data-testid="chat-row"]')).not.toBeNull();
    },
  );

  it("forwards callback refs and object refs cleanly on both default and GPUI scroll views", () => {
    const defaultCallbackRef = vi.fn();
    const gpuiCallbackRef = vi.fn();
    const TestGpuiEndPinnedScrollView = createGpuiEndPinnedScrollView(
      createSpyScrollView(() => {}),
    );

    const defaultRender = render(
      <EndPinnedScrollView ref={defaultCallbackRef} endPinMode="initial">
        <View testID="default-row" />
      </EndPinnedScrollView>,
    );
    expect(defaultCallbackRef).toHaveBeenCalledWith(expect.any(Object));
    defaultRender.unmount();
    expect(defaultCallbackRef).toHaveBeenLastCalledWith(null);

    const gpuiRender = render(
      <TestGpuiEndPinnedScrollView ref={gpuiCallbackRef} endPinMode="initial">
        <View testID="gpui-row" />
      </TestGpuiEndPinnedScrollView>,
    );
    expect(gpuiCallbackRef).toHaveBeenCalledWith(expect.any(Object));
    gpuiRender.unmount();
    expect(gpuiCallbackRef).toHaveBeenLastCalledWith(null);
  });

  it("reports committed inner content size in initial mode only on GPUI and cancels on unmount", async () => {
    const onContentSizeChange = vi.fn();
    const ref = createRef<ScrollView>();
    const TestGpuiEndPinnedScrollView = createGpuiEndPinnedScrollView(
      createSpyScrollView(() => {}),
    );
    const { rerender, unmount } = render(
      <TestGpuiEndPinnedScrollView
        ref={ref}
        endPinMode="initial"
        onContentSizeChange={onContentSizeChange}
      >
        <View testID="gpui-row" />
      </TestGpuiEndPinnedScrollView>,
    );

    const inner = (
      ref.current as unknown as { getInnerViewRef?: () => HTMLElement | null } | null
    )?.getInnerViewRef?.();
    expect(inner).not.toBeNull();
    vi.spyOn(inner!, "getBoundingClientRect").mockReturnValue({
      width: 420,
      height: 780,
      top: 0,
      left: 0,
      bottom: 780,
      right: 420,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // Not called synchronously inside commit; fires in the post-commit microtask.
    expect(onContentSizeChange).toHaveBeenCalledTimes(0);
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(onContentSizeChange).toHaveBeenCalledTimes(1);
    expect(onContentSizeChange).toHaveBeenCalledWith(420, 780);

    // Switching to following does not schedule another post-commit read.
    rerender(
      <TestGpuiEndPinnedScrollView
        ref={ref}
        endPinMode="following"
        onContentSizeChange={onContentSizeChange}
      >
        <View testID="gpui-row" />
      </TestGpuiEndPinnedScrollView>,
    );
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(onContentSizeChange).toHaveBeenCalledTimes(1);

    // Re-entering initial schedules a microtask that cancels cleanly on unmount before draining.
    rerender(
      <TestGpuiEndPinnedScrollView
        ref={ref}
        endPinMode="initial"
        onContentSizeChange={onContentSizeChange}
      >
        <View testID="gpui-row" />
      </TestGpuiEndPinnedScrollView>,
    );
    unmount();
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(onContentSizeChange).toHaveBeenCalledTimes(1);
  });
});
