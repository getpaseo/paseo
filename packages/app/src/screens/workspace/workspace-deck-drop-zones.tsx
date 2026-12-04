import { View, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useWorkspaceDeckDragStore } from "@/stores/workspace-deck-drag-store";
import {
  resolveWorkspaceSplitOffsets,
  type WorkspaceSplitDropTarget,
} from "@/screens/workspace/workspace-split-view";

function resolveDropRegionStyle(
  drop: WorkspaceSplitDropTarget,
  sizes: readonly number[],
): ViewStyle {
  const offset = resolveWorkspaceSplitOffsets(sizes)[drop.index] ?? 0;
  const size = sizes[drop.index] ?? 0;
  if (drop.position === "replace") {
    return { left: `${offset * 100}%`, width: `${size * 100}%` };
  }
  const half = size / 2;
  const left = drop.position === "before" ? offset : offset + half;
  return { left: `${left * 100}%`, width: `${half * 100}%` };
}

/**
 * Where a sidebar workspace dropped on the deck will appear. Matches the pane drop preview in
 * `split-drop-zone.tsx`, so dropping a workspace reads the same as dropping a tab.
 */
export function WorkspaceDeckDropZones() {
  const drop = useWorkspaceDeckDragStore((state) => state.drag?.drop ?? null);
  const sizes = useWorkspaceDeckDragStore((state) => state.drag?.sizes ?? null);
  if (!drop || !sizes) return null;
  return (
    <View pointerEvents="none" style={styles.overlay} testID="workspace-deck-drop-zones">
      <View
        style={[styles.target, resolveDropRegionStyle(drop, sizes)]}
        testID={`workspace-deck-drop-target-${drop.index}-${drop.position}`}
      >
        <View style={styles.targetFill} />
        <View style={styles.targetFrame} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  overlay: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 40,
  },
  target: {
    position: "absolute",
    top: 0,
    bottom: 0,
  },
  targetFill: {
    ...StyleSheet.absoluteFillObject,
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.accent,
    opacity: theme.opacity[50],
  },
  targetFrame: {
    ...StyleSheet.absoluteFillObject,
    borderRadius: theme.borderRadius.md,
    borderWidth: 2,
    borderColor: theme.colors.accent,
  },
}));
