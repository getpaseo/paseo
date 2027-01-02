import {
  forwardRef,
  type ComponentType,
  type ReactNode,
  type RefAttributes,
  type RefObject,
} from "react";
import { Animated, type ScrollView, type ScrollViewProps, type View } from "react-native";
import type { EndPinMode, EndPinnedScrollViewProps, InitialEndPinMode } from "./native-end-pin";
import { useCommittedContentSize } from "./use-committed-content-size";

export type { EndPinMode, EndPinnedScrollViewProps, InitialEndPinMode };

export interface GpuiAnimatedScrollViewProps extends ScrollViewProps {
  pinToEnd?: boolean;
  innerViewRef?: RefObject<View>;
  children?: ReactNode;
}

type GpuiScrollViewComponent = ComponentType<
  GpuiAnimatedScrollViewProps & RefAttributes<ScrollView>
>;

const GpuiAnimatedScrollView = Animated.ScrollView as unknown as GpuiScrollViewComponent;

// GPUI's native ScrollView snaps `scroll_y = max_scroll_y` synchronously during
// `ViewStore::apply_batch` before Frame 1 paints, and GPUI markdown measures synchronously
// during Yoga's first layout pass, so cached chats can render visible at the bottom on Frame 1.
export function getInitialEndPinMode(): InitialEndPinMode {
  return "synchronous";
}

// GPUI's native `pinToEnd` re-pins `scroll_y = max_scroll_y` synchronously across viewport resizes
// as well as content growth, so JS does not need to restick while already near the bottom.
export const END_PIN_FOLLOWS_VIEWPORT_RESIZE: boolean = true;

export function createGpuiEndPinnedScrollView(ScrollComponent: GpuiScrollViewComponent) {
  return forwardRef<ScrollView, EndPinnedScrollViewProps>(function EndPinnedScrollView(
    { endPinMode, children, maintainVisibleContentPosition, ...rest },
    ref,
  ) {
    const { scrollRef, contentRef } = useCommittedContentSize(
      endPinMode === "initial",
      rest.onContentSizeChange,
      ref,
    );
    return (
      <ScrollComponent
        {...rest}
        ref={scrollRef}
        innerViewRef={contentRef as RefObject<View>}
        pinToEnd={endPinMode !== "off"}
        maintainVisibleContentPosition={
          endPinMode === "off" ? maintainVisibleContentPosition : undefined
        }
      >
        {children}
      </ScrollComponent>
    );
  });
}

export const EndPinnedScrollView = createGpuiEndPinnedScrollView(GpuiAnimatedScrollView);
