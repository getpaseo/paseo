import { useMemo } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useDropTarget } from "./gpui-tab-drag";
import { SplitDropPreview } from "./split-drop-preview";
import type { SplitDropZoneProps } from "./split-drop-zone";
import type { SplitPaneDropData } from "./workspace-tab-drag-session";

/**
 * The renderer hands drags to the topmost view under the pointer, so the zone covers the pane
 * content and takes the pointer while a tab is dragged.
 */
export function SplitDropZone({ paneId, active, preview }: SplitDropZoneProps) {
  const data = useMemo(
    () => ({ kind: "split-pane-drop", paneId }) satisfies SplitPaneDropData,
    [paneId],
  );
  const target = useDropTarget(data);

  if (!active) {
    return null;
  }

  return (
    <View {...target} style={styles.overlay} testID={`split-drop-zone-${paneId}`}>
      {preview?.paneId === paneId ? (
        <SplitDropPreview anchor={null} position={preview.position} />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create(() => ({
  overlay: {
    ...StyleSheet.absoluteFill,
    zIndex: 40,
  },
}));
