import { View } from "react-native";
import { TitlebarDragRegion } from "@/components/desktop/titlebar-drag-region";
import type { TitlebarDragSurfaceProps } from "./titlebar-drag-surface.types";

export type { TitlebarDragSurfaceProps } from "./titlebar-drag-surface.types";

export function TitlebarDragSurface({
  draggable = true,
  children,
  ...props
}: TitlebarDragSurfaceProps) {
  return (
    <View {...props}>
      {draggable ? <TitlebarDragRegion /> : null}
      {children}
    </View>
  );
}
