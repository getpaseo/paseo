import { useMemo } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { SplitDropZonePosition } from "./split-drop-position";
import { SplitDropPreviewLayer } from "./split-drop-preview-layer";

/** The part of a pane a dropped tab would take. `anchor` is the pane's drop zone. */
export function SplitDropPreview({
  anchor,
  position,
}: {
  anchor: unknown;
  position: SplitDropZonePosition;
}) {
  const previewStyles = useMemo(
    () => ({
      overlay: [styles.previewOverlay, getPreviewOverlayStyle(position)],
      frame: [styles.previewFrame, getPreviewFrameStyle(position)],
    }),
    [position],
  );

  return (
    <SplitDropPreviewLayer anchor={anchor}>
      <View testID="split-drop-preview" pointerEvents="none" style={previewStyles.overlay} />
      <View pointerEvents="none" style={previewStyles.frame} />
    </SplitDropPreviewLayer>
  );
}

function getPreviewOverlayStyle(position: SplitDropZonePosition) {
  if (position === "left") {
    return styles.previewLeft;
  }
  if (position === "right") {
    return styles.previewRight;
  }
  if (position === "top") {
    return styles.previewTop;
  }
  if (position === "bottom") {
    return styles.previewBottom;
  }
  return styles.previewCenterOverlay;
}

function getPreviewFrameStyle(position: SplitDropZonePosition) {
  if (position === "left") {
    return styles.previewLeft;
  }
  if (position === "right") {
    return styles.previewRight;
  }
  if (position === "top") {
    return styles.previewTop;
  }
  if (position === "bottom") {
    return styles.previewBottom;
  }
  return styles.previewCenterFrame;
}

const styles = StyleSheet.create((theme) => ({
  previewOverlay: {
    position: "absolute",
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.accent,
    opacity: 0.6,
  },
  previewFrame: {
    position: "absolute",
    borderRadius: theme.borderRadius.md,
    borderWidth: 2,
    borderColor: theme.colors.accent,
  },
  previewLeft: {
    left: 0,
    top: 0,
    bottom: 0,
    width: "50%",
  },
  previewRight: {
    right: 0,
    top: 0,
    bottom: 0,
    width: "50%",
  },
  previewTop: {
    left: 0,
    top: 0,
    right: 0,
    height: "50%",
  },
  previewBottom: {
    left: 0,
    right: 0,
    bottom: 0,
    height: "50%",
  },
  previewCenterOverlay: {
    left: theme.spacing[2],
    top: theme.spacing[2],
    right: theme.spacing[2],
    bottom: theme.spacing[2],
  },
  previewCenterFrame: {
    left: theme.spacing[2],
    top: theme.spacing[2],
    right: theme.spacing[2],
    bottom: theme.spacing[2],
  },
}));
