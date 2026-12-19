import { useMemo } from "react";
import { createPortal } from "react-dom";
import { View } from "react-native";
import { getOverlayRoot } from "@/lib/overlay-root";
import { useElementBounds } from "@/lib/use-element-bounds";
import type { SplitDropPreviewLayerProps } from "./split-drop-preview-layer";

// Browser surfaces paint above the app root, so a preview drawn inside the pane is hidden by them.
export function SplitDropPreviewLayer({ anchor, children }: SplitDropPreviewLayerProps) {
  const bounds = useElementBounds(anchor instanceof HTMLElement ? anchor : null);
  const style = useMemo(
    () => (bounds ? [{ position: "absolute" as const }, bounds] : null),
    [bounds],
  );
  if (!style) {
    return null;
  }
  return createPortal(
    <View pointerEvents="none" style={style}>
      {children}
    </View>,
    getOverlayRoot(),
  );
}
