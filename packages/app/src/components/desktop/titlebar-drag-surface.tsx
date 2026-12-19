import { View } from "react-native";
import type { TitlebarDragSurfaceProps } from "./titlebar-drag-surface.types";

export type { TitlebarDragSurfaceProps } from "./titlebar-drag-surface.types";

export function TitlebarDragSurface({
  draggable: _draggable = true,
  ...props
}: TitlebarDragSurfaceProps) {
  return <View {...props} />;
}
