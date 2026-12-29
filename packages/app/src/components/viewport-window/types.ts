import type { ReactNode, RefObject } from "react";
import type { ScrollViewProps } from "react-native";

export interface ViewportWindowProps {
  /** The scroll container whose viewport decides which cells mount. */
  scrollRef: RefObject<unknown>;
  children: ReactNode;
}

export interface ViewportWindowCellProps {
  /** How tall the contents will be, for a cell that has not mounted them yet. */
  estimatedHeight: number;
  children: ReactNode;
}

export type ViewportWindowScrollProps = Pick<
  ScrollViewProps,
  "onScroll" | "onLayout" | "onContentSizeChange" | "scrollEventThrottle"
>;
