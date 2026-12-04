import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { useWorkspaceDeckDragStore } from "@/stores/workspace-deck-drag-store";
import type { WorkspaceSplitSide } from "@/screens/workspace/workspace-split-view";

const SIDES: readonly WorkspaceSplitSide[] = ["left", "right"];

/** Where a sidebar workspace dropped on the deck will appear, shown while the pointer is over it. */
export function WorkspaceDeckDropZones() {
  const { t } = useTranslation();
  const hoveredSide = useWorkspaceDeckDragStore((state) => state.drag?.side ?? null);
  if (!hoveredSide) return null;
  return (
    <View pointerEvents="none" style={styles.overlay} testID="workspace-deck-drop-zones">
      {SIDES.map((side) => {
        const hovered = side === hoveredSide;
        return (
          <View
            key={side}
            style={[styles.zone, hovered ? styles.zoneHovered : null]}
            testID={`workspace-deck-drop-zone-${side}${hovered ? "-hovered" : ""}`}
          >
            {hovered ? <View style={styles.zoneTint} /> : null}
            {hovered ? (
              <Text style={styles.label}>
                {side === "left"
                  ? t("sidebar.workspace.actions.dropOnLeft")
                  : t("sidebar.workspace.actions.dropOnRight")}
              </Text>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  overlay: {
    ...StyleSheet.absoluteFillObject,
    flexDirection: "row",
    gap: theme.spacing[2],
    padding: theme.spacing[2],
    zIndex: 40,
  },
  zone: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.md,
    borderWidth: 2,
    borderStyle: "dashed",
    borderColor: theme.colors.border,
  },
  zoneHovered: {
    borderStyle: "solid",
    borderColor: theme.colors.accent,
  },
  // A tint, so the workspace you are about to replace stays visible under the drop target.
  zoneTint: {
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
