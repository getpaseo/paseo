import { useCallback, useState, type Ref } from "react";
import { useDroppable } from "@dnd-kit/core";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { SplitDropZoneHover } from "./split-drop-position";
import { SplitDropPreview } from "./split-drop-preview";
import type { SplitPaneDropData } from "./workspace-tab-drag-session";

export type { SplitDropZoneHover };

export interface SplitDropZoneProps {
  paneId: string;
  active: boolean;
  preview: SplitDropZoneHover | null;
}

export function SplitDropZone({ paneId, active, preview }: SplitDropZoneProps) {
  const { setNodeRef } = useDroppable({
    id: `split-pane-drop:${paneId}`,
    disabled: !active,
    data: {
      kind: "split-pane-drop",
      paneId,
    } satisfies SplitPaneDropData,
  });

  const [anchor, setAnchor] = useState<unknown>(null);
  const anchorRef = useCallback(
    (node: unknown) => {
      setNodeRef(node as HTMLElement | null);
      setAnchor(node);
    },
    [setNodeRef],
  );

  if (!active) {
    return null;
  }

  return (
    <View ref={anchorRef as Ref<View>} style={styles.overlay} pointerEvents="none">
      {preview?.paneId === paneId ? (
        <SplitDropPreview anchor={anchor} position={preview.position} />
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
