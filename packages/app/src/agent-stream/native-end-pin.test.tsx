// @vitest-environment jsdom

import { render } from "@testing-library/react";
import { createRef, forwardRef, useLayoutEffect } from "react";
import { Animated, type ScrollView, View } from "react-native";
import { afterEach, describe, expect, it, vi } from "vitest";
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
  const originalRuntimeScheduler = (globalThis as { nativeRuntimeScheduler?: unknown })
    .nativeRuntimeScheduler;

  afterEach(() => {
    vi.useRealTimers();
    if (originalRuntimeScheduler === undefined) {
      delete (globalThis as { nativeRuntimeScheduler?: unknown }).nativeRuntimeScheduler;
    } else {
      (globalThis as { nativeRuntimeScheduler?: unknown }).nativeRuntimeScheduler =
        originalRuntimeScheduler;
    }
  });

  it("uses nativeRuntimeScheduler at ImmediatePriority and cancels cleanly", () => {
    const scheduled: Array<{ priority: number; callback: () => unknown; cancelled: boolean }> = [];
    (globalThis as { nativeRuntimeScheduler?: unknown }).nativeRuntimeScheduler = {
      unstable_ImmediatePriority: 1,
      unstable_scheduleCallback: (priority: number, callback: () => unknown) => {
        const task = { priority, callback, cancelled: false };
        scheduled.push(task);
        return task;
      },
      unstable_cancelCallback: (task: { cancelled: boolean }) => {
        task.cancelled = true;
      },
    };

    const ran: string[] = [];
    const cancelFirst = schedulePostCommitTask(() => ran.push("first"));
    const cancelSecond = schedulePostCommitTask(() => ran.push("second"));
    expect(scheduled).toHaveLength(2);
    expect(scheduled[0]!.priority).toBe(1);
    expect(scheduled[1]!.priority).toBe(1);

    cancelFirst();
    expect(scheduled[0]!.cancelled).toBe(true);
    expect(scheduled[1]!.cancelled).toBe(false);

    scheduled[1]!.callback();
    expect(ran).toEqual(["second"]);
    cancelSecond();
  });

  it("reports committed inner content size in initial mode only and cancels on unmount", () => {
    const queued: Array<{ callback: () => unknown; cancelled: boolean }> = [];
    (globalThis as { nativeRuntimeScheduler?: unknown }).nativeRuntimeScheduler = {
      unstable_ImmediatePriority: 1,
      unstable_scheduleCallback: (_priority: number, callback: () => unknown) => {
        const task = { callback, cancelled: false };
        queued.push(task);
        return task;
      },
      unstable_cancelCallback: (task: { cancelled: boolean }) => {
        task.cancelled = true;
      },
    };

    const onContentSizeChange = vi.fn();
    const ref = createRef<ScrollView>();
    const { rerender, unmount } = render(
      <EndPinnedScrollView ref={ref} endPinMode="initial" onContentSizeChange={onContentSizeChange}>
        <View testID="row" />
      </EndPinnedScrollView>,
    );

    expect(queued).toHaveLength(1);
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

    queued[0]!.callback();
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
    expect(queued).toHaveLength(1);

    // Re-entering initial schedules a task that cancels cleanly on unmount.
    rerender(
      <EndPinnedScrollView ref={ref} endPinMode="initial" onContentSizeChange={onContentSizeChange}>
        <View testID="row" />
      </EndPinnedScrollView>,
    );
    expect(queued).toHaveLength(2);
    unmount();
    expect(queued[1]!.cancelled).toBe(true);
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
      expect(committedProps!.maintainVisibleContentPosition).toEqual(
        mode === "off" ? MVCP : undefined,
      );
      expect(ref.current).not.toBeNull();
      expect(container.querySelector("#paseo-initial-end-pin")).toBeNull();
      expect(container.querySelector("#paseo-end-pin")).toBeNull();
      expect(container.querySelector('[data-testid="chat-row"]')).not.toBeNull();
    },
  );
});
