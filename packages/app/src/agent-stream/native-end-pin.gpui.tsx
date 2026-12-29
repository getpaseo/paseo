import {
  forwardRef,
  useCallback,
  useRef,
  type ComponentType,
  type ReactNode,
  type RefAttributes,
  type RefObject,
} from "react";
import { Animated, type ScrollView, type ScrollViewProps, type View } from "react-native";
import { useCommittedContentSize } from "./committed-content-size";
import type { EndPinMode, EndPinnedScrollViewProps, InitialEndPinMode } from "./native-end-pin";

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

export function createGpuiEndPinnedScrollView(ScrollComponent: GpuiScrollViewComponent) {
  return forwardRef<ScrollView, EndPinnedScrollViewProps>(function EndPinnedScrollView(
    { endPinMode, children, maintainVisibleContentPosition, ...rest },
    ref,
  ) {
    const localScrollRef = useRef<ScrollView>(null);
    const mergedRef = useCallback(
      (node: ScrollView | null) => {
        localScrollRef.current = node;
        if (typeof ref === "function") {
          ref(node);
        } else if (ref) {
          ref.current = node;
        }
      },
      [ref],
    );
    const contentRef = useCommittedContentSize(
      endPinMode === "initial",
      rest.onContentSizeChange,
      localScrollRef,
    );
    return (
      <ScrollComponent
        {...rest}
        ref={mergedRef}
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
