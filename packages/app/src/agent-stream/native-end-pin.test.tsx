// @vitest-environment jsdom

import { render } from "@testing-library/react";
import { createRef, forwardRef, useLayoutEffect } from "react";
import { Animated, type ScrollView, View } from "react-native";
import { describe, expect, it } from "vitest";
import { EndPinnedScrollView, type EndPinMode, resolveInitialEndPinMode } from "./native-end-pin";
import {
  createGpuiEndPinnedScrollView,
  getInitialEndPinMode as getGpuiInitialEndPinMode,
  type GpuiAnimatedScrollViewProps,
} from "./native-end-pin.gpui";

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
