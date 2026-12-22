import { View, type ViewProps } from "react-native";
import type { TitlebarDragSurfaceProps } from "./titlebar-drag-surface.types";

export type { TitlebarDragSurfaceProps } from "./titlebar-drag-surface.types";

export function TitlebarDragSurface({ draggable = true, ...props }: TitlebarDragSurfaceProps) {
  const dragProps = { desktopDragRegion: draggable } as ViewProps;
  return <View {...props} {...dragProps} />;
}
