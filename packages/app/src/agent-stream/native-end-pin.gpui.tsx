import { forwardRef, type ComponentProps, type ComponentType, type RefAttributes } from "react";
import { Animated, type ScrollView } from "react-native";
import type { EndPinMode, EndPinnedScrollViewProps } from "./native-end-pin";

export type { EndPinMode, EndPinnedScrollViewProps };

type GpuiAnimatedScrollViewProps = ComponentProps<typeof Animated.ScrollView> & {
  pinToEnd?: boolean;
};

const GpuiAnimatedScrollView = Animated.ScrollView as unknown as ComponentType<
  GpuiAnimatedScrollViewProps & RefAttributes<ScrollView>
>;

// GPUI's native ScrollView snaps `scroll_y = max_scroll_y` synchronously during
// `ViewStore::apply_batch` before Frame 1 paints, and GPUI markdown measures synchronously
// during Yoga's first layout pass, so cached chats can render visible at the bottom on Frame 1.
export const supportsSynchronousInitialEndPin = true;

export function supportsNativeInitialEndPin(): boolean {
  return true;
}

export const EndPinnedScrollView = forwardRef<ScrollView, EndPinnedScrollViewProps>(
  function EndPinnedScrollView(
    { endPinMode, children, maintainVisibleContentPosition, ...rest },
    ref,
  ) {
    return (
      <GpuiAnimatedScrollView
        {...rest}
        ref={ref}
        pinToEnd={endPinMode !== "off"}
        maintainVisibleContentPosition={
          endPinMode === "off" ? maintainVisibleContentPosition : undefined
        }
      >
        {children}
      </GpuiAnimatedScrollView>
    );
  },
);
