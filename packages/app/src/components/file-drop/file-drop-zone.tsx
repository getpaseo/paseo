import type { RefObject } from "react";
import { useMemo } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { isWeb } from "@/constants/platform";
import { FileDropContext } from "./context";
import { FileDropBackdrop } from "./file-drop-backdrop";
import { useDropListeners } from "./use-drop-listeners";
import { useFileDropZoneController } from "./use-file-drop-zone-controller";
import type { FileDropZoneProps } from "./types";

/**
 * Defines a drag-and-drop area and renders its dim backdrop. Files are consumed by any
 * descendant calling `useFileDrop` — the drop area, the backdrop, and the consumer are
 * decoupled, so a consumer's layout can never collapse the backdrop.
 */
export function FileDropZone({ children, disabled = false, style }: FileDropZoneProps) {
  const { isDragging, suppressed, hasSink, getSink, ctx, disabledRef } = useFileDropZoneController({
    disabled,
  });

  const containerRef = useDropListeners({
    isDragging,
    suppressed,
    hasSink,
    getSink,
    disabled,
    disabledRef,
  });

  const targetStyle = useMemo(() => [styles.target, style], [style]);

  // On mobile native there is no web drag-and-drop, so skip the listeners and the backdrop —
  // but still render the styled layout View (callers use FileDropZone as their container) and
  // provide context so useFileDrop no-ops safely. GPUI desktop resolves `file-drop-zone.gpui.tsx`.
  if (!isWeb) {
    return (
      <FileDropContext.Provider value={ctx}>
        <View style={targetStyle}>{children}</View>
      </FileDropContext.Provider>
    );
  }

  return (
    <FileDropContext.Provider value={ctx}>
      <View ref={containerRef as unknown as RefObject<View>} style={targetStyle}>
        {children}
        <FileDropBackdrop />
      </View>
    </FileDropContext.Provider>
  );
}

// No default flex: the caller's `style` owns sizing (full-area surfaces pass flex:1; a dialog
// passes a content-sized style). `position` anchors the absolutely-positioned backdrop.
const styles = StyleSheet.create({
  target: {
    position: "relative",
  },
});
