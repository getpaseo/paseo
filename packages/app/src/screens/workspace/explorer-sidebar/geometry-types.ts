import type { ReactNode } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import type { SharedValue } from "react-native-reanimated";
import type { EdgeInsets } from "react-native-safe-area-context";

export interface ExplorerGeometryInput {
  width: number;
  minWidth?: number;
  containerWidth: number;
  insets: Readonly<EdgeInsets>;
  overlay: boolean;
  resizeEnabled: boolean;
  onResize: (width: number) => void;
}

export interface ExplorerGeometry {
  /** Authoritative settled (or live web-preview) dock width committed synchronously by React. */
  dockWidth: number;
  /** True only while a native Reanimated drag gesture owns the transient resize width. */
  dragging: boolean;
  /** UI-thread live width shared value used strictly while `dragging` is true on native. */
  dragWidth?: SharedValue<number>;
  panelStyle: StyleProp<ViewStyle>;
  resizeHandle: ReactNode;
}
