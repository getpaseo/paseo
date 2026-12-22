import type { ViewProps } from "react-native";

export interface TitlebarDragSurfaceProps extends ViewProps {
  /** Whether empty non-interactive regions of this surface drag the window. Defaults to true. */
  draggable?: boolean;
}
