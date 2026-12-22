// @vitest-environment jsdom

import { render } from "@testing-library/react";
import { createRef, type ReactElement, type ReactNode, type Ref } from "react";
import { Animated, Platform, type ScrollView, View } from "react-native";
import { afterEach, describe, expect, it } from "vitest";
import {
  EndPinnedScrollView,
  type EndPinMode,
  type EndPinnedScrollViewProps,
  supportsNativeInitialEndPin,
  supportsSynchronousInitialEndPin,
} from "./native-end-pin";
import {
  EndPinnedScrollView as GpuiEndPinnedScrollView,
  supportsNativeInitialEndPin as gpuiSupportsNativeInitialEndPin,
  supportsSynchronousInitialEndPin as gpuiSupportsSynchronousInitialEndPin,
} from "./native-end-pin.gpui";

interface RenderedScrollViewProps {
  pinToEnd?: boolean;
  maintainVisibleContentPosition?: { minIndexForVisible: number };
  children?: ReactNode;
}

const MVCP = { minIndexForVisible: 0 };

interface ForwardRefComponent<Props, RefType, ResultProps> {
  render: (props: Props, ref: Ref<RefType>) => ReactElement<ResultProps>;
}

function renderForwardRefElement(
  component: unknown,
  props: EndPinnedScrollViewProps,
  ref: Ref<ScrollView> = null,
): ReactElement<RenderedScrollViewProps> {
  return (
    component as ForwardRefComponent<EndPinnedScrollViewProps, ScrollView, RenderedScrollViewProps>
  ).render(props, ref);
}

describe("native-end-pin (default)", () => {
  const originalOS = Platform.OS;

  afterEach(() => {
    (Platform as { OS: string }).OS = originalOS;
  });

  it("does not claim synchronous Frame 1 end-pinning", () => {
    expect(supportsSynchronousInitialEndPin).toBe(false);
  });

  it("enables native initial end-pinning only on Android", () => {
    (Platform as { OS: string }).OS = "android";
    expect(supportsNativeInitialEndPin()).toBe(true);

    (Platform as { OS: string }).OS = "ios";
    expect(supportsNativeInitialEndPin()).toBe(false);

    (Platform as { OS: string }).OS = "web";
    expect(supportsNativeInitialEndPin()).toBe(false);
  });

  it("renders dummy anchor views for initial and following modes and omits pinToEnd", () => {
    const child = <View testID="row" />;

    const initialElement = renderForwardRefElement(EndPinnedScrollView, {
      endPinMode: "initial",
      children: child,
    });
    expect(initialElement.type).toBe(Animated.ScrollView);
    expect(initialElement.props.pinToEnd).toBeUndefined();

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
  it("advertises synchronous Frame 1 initial end-pinning", () => {
    expect(gpuiSupportsSynchronousInitialEndPin).toBe(true);
    expect(gpuiSupportsNativeInitialEndPin()).toBe(true);
  });

  it.each<{ mode: EndPinMode; expectedPinToEnd: boolean }>([
    { mode: "initial", expectedPinToEnd: true },
    { mode: "following", expectedPinToEnd: true },
    { mode: "off", expectedPinToEnd: false },
  ])(
    "passes pinToEnd=$expectedPinToEnd for endPinMode=$mode without dummy anchor views",
    ({ mode, expectedPinToEnd }) => {
      const ref = createRef<ScrollView>();
      const child = <View testID="chat-row" />;

      const element = renderForwardRefElement(
        GpuiEndPinnedScrollView,
        {
          endPinMode: mode,
          maintainVisibleContentPosition: MVCP,
          children: child,
        },
        ref,
      );

      expect(element.type).toBe(Animated.ScrollView);
      expect(element.props.pinToEnd).toBe(expectedPinToEnd);
      expect(element.props.maintainVisibleContentPosition).toEqual(
        mode === "off" ? MVCP : undefined,
      );
      expect(element.props.children).toBe(child);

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
