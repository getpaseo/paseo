import { useMemo } from "react";
import { Text, View, type ViewStyle } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { useWorkspaceDeckDragStore } from "@/stores/workspace-deck-drag-store";
import {
  resolveWorkspaceSplitOffsets,
  type WorkspaceSplitDropTarget,
} from "@/screens/workspace/workspace-split-view";

interface Region {
  left: number;
  width: number;
}

function resolveDropRegion(drop: WorkspaceSplitDropTarget, sizes: readonly number[]): Region {
  const offset = resolveWorkspaceSplitOffsets(sizes)[drop.index] ?? 0;
  const size = sizes[drop.index] ?? 0;
  if (drop.position === "replace") return { left: offset, width: size };
  const half = size / 2;
  return { left: drop.position === "before" ? offset : offset + half, width: half };
}

function regionStyle(region: Region): ViewStyle {
  return { left: `${region.left * 100}%`, width: `${region.width * 100}%` };
}

/** Where a sidebar workspace dropped on the deck will appear, shown while the pointer is over it. */
export function WorkspaceDeckDropZones() {
  const { t } = useTranslation();
  const drag = useWorkspaceDeckDragStore((state) => state.drag);
  const drop = drag?.drop ?? null;
  const sizes = drag?.sizes;
  const sideRegions = useMemo(() => {
    if (!sizes) return [];
    const offsets = resolveWorkspaceSplitOffsets(sizes);
    return sizes.map((size, index) => ({ left: offsets[index] ?? 0, width: size }));
  }, [sizes]);
  if (!drop || !sizes) return null;
  const target = resolveDropRegion(drop, sizes);
  return (
    <View pointerEvents="none" style={styles.overlay} testID="workspace-deck-drop-zones">
      {sideRegions.map((region, index) => (
        <View
          // oxlint-disable-next-line react/no-array-index-key -- a side is its position
          key={index}
          style={[styles.region, regionStyle(region)]}
        >
          <View style={styles.side} />
        </View>
      ))}
      <View
        style={[styles.region, regionStyle(target)]}
        testID={`workspace-deck-drop-target-${drop.index}-${drop.position}`}
      >
        <View style={styles.target}>
          <View style={styles.targetTint} />
          <Text style={styles.label}>
            {drop.position === "replace"
              ? t("sidebar.workspace.actions.dropToReplace")
              : t("sidebar.workspace.actions.dropToShowHere")}
          </Text>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  overlay: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 40,
  },
  region: {
    position: "absolute",
    top: 0,
    bottom: 0,
    padding: theme.spacing[2],
  },
  side: {
    flex: 1,
    borderRadius: theme.borderRadius.md,
    borderWidth: 2,
    borderStyle: "dashed",
    borderColor: theme.colors.border,
  },
  target: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.md,
    borderWidth: 2,
    borderColor: theme.colors.accent,
  },
  // A tint, so the workspace under the drop target stays visible.
  targetTint: {
    ...StyleSheet.absoluteFillObject,
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.accent,
    opacity: 0.12,
  },
  label: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
    overflow: "hidden",
  },
}));
