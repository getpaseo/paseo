import type { ReactNode, RefObject } from "react";
import type { LayoutChangeEvent, NativeScrollEvent, NativeSyntheticEvent } from "react-native";

/** Scroll callbacks composed by `ViewportWindow` onto the hosted scroll view. */
export interface ViewportWindowScrollProps {
  onScroll?: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  onLayout?: (event: LayoutChangeEvent) => void;
  onContentSizeChange?: (width: number, height: number) => void;
  scrollEventThrottle?: number;
}

/** Bindings returned by `ViewportWindow` so every caller wires scroll and layout together. */
export interface ViewportWindowBinding<
  T extends ViewportWindowScrollProps = ViewportWindowScrollProps,
> {
  /** Spread onto the hosted `<ScrollView>` so the window tracks scroll and viewport geometry. */
  scrollProps: T;
  /** Attach to `onLayout` of content regions whose height changes shift cells below them. */
  onContentLayout: () => void;
}

export interface ViewportWindowProps<
  T extends ViewportWindowScrollProps = ViewportWindowScrollProps,
> {
  /** The scroll container whose viewport decides which cells mount. */
  scrollRef: RefObject<unknown>;
  /** Optional scroll props (e.g. from `useDragScrollContainer`) to compose with window tracking. */
  scrollProps?: T;
  children: (binding: ViewportWindowBinding<T>) => ReactNode;
}

export interface ViewportWindowCellProps {
  /** How tall the contents will be, for a cell that has not mounted them yet. */
  estimatedHeight: number;
  children: ReactNode;
}
