import type { ReactElement } from "react";
import { StyleSheet, View } from "react-native";
import { Portal } from "@gorhom/portal";
import { DEFAULT_FLOATING_PANEL_PORTAL_HOST } from "@/components/ui/floating-panel-portal";
import type { DragCursorProps } from "./drag-cursor";

export type { DragCursorProps, ResizeDragCursor } from "./drag-cursor";

/**
 * Covers the root portal host with the active resize cursor for the duration of a drag without
 * mounting a modal (which would hide accessibility and steal focus from the window).
 * GPUI routes held-button moves and releases to the original press target regardless of what
 * sits on top.
 */
export function DragCursor({ dragging, cursor }: DragCursorProps): ReactElement | null {
  if (!dragging) return null;
  return (
    <Portal hostName={DEFAULT_FLOATING_PANEL_PORTAL_HOST}>
      <View
        collapsable={false}
        testID="resize-drag-cursor"
        style={[styles.overlay, { cursor } as object]}
      />
    </Portal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    ...StyleSheet.absoluteFill,
  },
});
