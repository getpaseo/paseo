// @vitest-environment jsdom

import { render } from "@testing-library/react";
import { createRef, forwardRef } from "react";
import { Platform, type ScrollView, View } from "react-native";
import { afterEach, describe, expect, it } from "vitest";
import { EndPinnedScrollView, type EndPinMode, getInitialEndPinMode } from "./native-end-pin";
import {
  createGpuiEndPinnedScrollView,
  EndPinnedScrollView as GpuiEndPinnedScrollView,
  getInitialEndPinMode as getGpuiInitialEndPinMode,
  type GpuiAnimatedScrollViewProps,
} from "./native-end-pin.gpui";

const MVCP = { minIndexForVisible: 0 };

describe("native-end-pin (default)", () => {
  const originalOS = Platform.OS;

  afterEach(() => {
    (Platform as { OS: string }).OS = originalOS;
  });

  it("reports native initial end-pinning only on Android and never synchronous", () => {
    (Platform as { OS: string }).OS = "android";
    expect(getInitialEndPinMode()).toBe("native");

    (Platform as { OS: string }).OS = "ios";
    expect(getInitialEndPinMode()).toBe("none");

    (Platform as { OS: string }).OS = "web";
    expect(getInitialEndPinMode()).toBe("none");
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
      const receivedProps: GpuiAnimatedScrollViewProps[] = [];
      const ref = createRef<ScrollView>();
      const fakeHandle = {} as ScrollView;
      const SpyScrollView = forwardRef<ScrollView, GpuiAnimatedScrollViewProps>(
        function SpyScrollView(props, forwardedRef) {
          receivedProps.push(props);
          if (typeof forwardedRef === "function") {
            forwardedRef(fakeHandle);
          } else if (forwardedRef) {
            forwardedRef.current = fakeHandle;
          }
          return <View testID="spy-scroll">{props.children}</View>;
        },
      );
      const TestEndPinnedScrollView = createGpuiEndPinnedScrollView(SpyScrollView);
      const child = <View testID="chat-row" />;

      const { container: spyContainer } = render(
        <TestEndPinnedScrollView ref={ref} endPinMode={mode} maintainVisibleContentPosition={MVCP}>
          {child}
        </TestEndPinnedScrollView>,
      );

      expect(receivedProps).toHaveLength(1);
      expect(receivedProps[0].pinToEnd).toBe(expectedPinToEnd);
      expect(receivedProps[0].maintainVisibleContentPosition).toEqual(
        mode === "off" ? MVCP : undefined,
      );
      expect(ref.current).toBe(fakeHandle);
      expect(spyContainer.querySelector("#paseo-initial-end-pin")).toBeNull();
      expect(spyContainer.querySelector("#paseo-end-pin")).toBeNull();
      expect(spyContainer.querySelector('[data-testid="chat-row"]')).not.toBeNull();

      const { container } = render(
        <GpuiEndPinnedScrollView endPinMode={mode} maintainVisibleContentPosition={MVCP}>
          {child}
        </GpuiEndPinnedScrollView>,
      );
      expect(container.querySelector("#paseo-initial-end-pin")).toBeNull();
      expect(container.querySelector("#paseo-end-pin")).toBeNull();
      expect(container.querySelector('[data-testid="chat-row"]')).not.toBeNull();
    },
  );
});
