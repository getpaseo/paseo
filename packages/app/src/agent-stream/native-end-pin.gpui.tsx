import { forwardRef, type ComponentType, type ReactNode, type RefAttributes } from "react";
import { Animated, type ScrollView, type ScrollViewProps } from "react-native";
import type { EndPinMode, EndPinnedScrollViewProps, InitialEndPinMode } from "./native-end-pin";

export type { EndPinMode, EndPinnedScrollViewProps, InitialEndPinMode };

export interface GpuiAnimatedScrollViewProps extends ScrollViewProps {
  pinToEnd?: boolean;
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
    return (
      <ScrollComponent
        {...rest}
        ref={ref}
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
