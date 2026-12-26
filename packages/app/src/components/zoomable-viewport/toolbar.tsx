import React from "react";
import { Pressable, View } from "react-native";
import Scan from "lucide-react-native/icons/scan";
import ZoomIn from "lucide-react-native/icons/zoom-in";
import ZoomOut from "lucide-react-native/icons/zoom-out";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { useIsCompactFormFactor } from "@/constants/layout";
import {
  iconButtonChromeGlyphSize,
  iconButtonChromeStyle,
  isPillIconButtonChrome,
  useIconButtonChromeHitSlop,
  useIconButtonChromeScope,
  useIconButtonChromeStyle,
} from "@/components/ui/icon-button-chrome";
import {
  ToolbarCapsule,
  ToolbarGroup,
  ToolbarPill,
  useToolbarStyle,
} from "@/components/ui/toolbar-chrome";
import { FLOATING_RAIL } from "@/components/ui/floating-control";
import type { ZoomableViewportAction } from "./types";

interface ViewportToolbarProps {
  actions: ZoomableViewportAction[];
  maxScale: number;
  minScale: number;
  onReset: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  scale: number;
  visible: boolean;
}

interface ResolvedViewportAction extends ZoomableViewportAction {
  disabled: boolean;
}

export const ViewportToolbar = React.memo(function ViewportToolbar({
  actions,
  maxScale,
  minScale,
  onReset,
  onZoomIn,
  onZoomOut,
  scale,
  visible,
}: ViewportToolbarProps) {
  const { t } = useTranslation();
  const toolbarStyle = useToolbarStyle();
  const zoomActions: ResolvedViewportAction[] = [
    {
      icon: ZoomIn,
      label: t("message.diagram.zoomIn"),
      onPress: onZoomIn,
      disabled: scale >= maxScale,
      testID: "zoomable-viewport-zoom-in",
    },
    {
      icon: ZoomOut,
      label: t("message.diagram.zoomOut"),
      onPress: onZoomOut,
      disabled: scale <= minScale,
      testID: "zoomable-viewport-zoom-out",
    },
    {
      icon: Scan,
      label: t("message.diagram.resetZoom"),
      onPress: onReset,
      disabled: scale === 1,
      testID: "zoomable-viewport-reset",
    },
  ];
  const extraActions: ResolvedViewportAction[] = actions.map((action) => ({
    ...action,
    disabled: false,
  }));

  if (toolbarStyle === "pill") {
    return (
      <View
        style={[styles.clusterPill, !visible && styles.clusterHidden]}
        pointerEvents={visible ? "box-none" : "none"}
        testID="zoomable-viewport-toolbar"
      >
        <ToolbarGroup orientation="horizontal">
          <ToolbarCapsule>
            {zoomActions.map((action) => (
              <ViewportToolbarButton
                key={action.label}
                action={action}
                disabled={action.disabled}
                visible={visible}
              />
            ))}
          </ToolbarCapsule>
          {extraActions.map((action) => (
            <ToolbarPill key={action.label}>
              <ViewportToolbarButton action={action} disabled={action.disabled} visible={visible} />
            </ToolbarPill>
          ))}
        </ToolbarGroup>
      </View>
    );
  }

  const viewportActions = [...zoomActions, ...extraActions];

  return (
    <View style={styles.cluster} testID="zoomable-viewport-toolbar">
      {viewportActions.map((action) => (
        <ViewportToolbarButton
          key={action.label}
          action={action}
          disabled={action.disabled}
          visible={visible}
        />
      ))}
    </View>
  );
});

function ViewportToolbarButton({
  action,
  disabled,
  visible,
}: {
  action: ZoomableViewportAction;
  disabled: boolean;
  visible: boolean;
}) {
  const Icon = action.icon;
  const isCompact = useIsCompactFormFactor();
  const chromeScope = useIconButtonChromeScope();
  const isPill = isPillIconButtonChrome(chromeScope);
  const iconSize = iconButtonChromeGlyphSize(isPill ? "large" : "small", isCompact);
  const pillButtonStyle = useIconButtonChromeStyle({ size: "large", compact: isCompact, disabled });
  const scopedHitSlop = useIconButtonChromeHitSlop("large");
  const bareButtonStyle = React.useCallback(
    ({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) =>
      iconButtonChromeStyle({
        size: "small",
        compact: isCompact,
        state: { hovered, pressed },
        disabled,
        style: visible ? styles.button : styles.buttonHidden,
      }),
    [disabled, isCompact, visible],
  );
  const bareHitSlop = isCompact ? 6 : 4;
  return (
    <Pressable
      accessibilityLabel={action.label}
      accessibilityRole="button"
      disabled={disabled}
      hitSlop={isPill ? scopedHitSlop : bareHitSlop}
      onPress={action.onPress}
      style={isPill ? pillButtonStyle : bareButtonStyle}
      testID={action.testID}
    >
      {({ hovered }) => (
        <Icon
          size={iconSize}
          color={isPill || hovered ? styles.iconHovered.color : styles.icon.color}
        />
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create((theme) => ({
  cluster: {
    position: "absolute",
    top: theme.spacing[2],
    right: theme.spacing[2],
    zIndex: 1,
    flexDirection: "row",
    gap: theme.spacing[1],
    pointerEvents: "box-none",
  },
  clusterPill: {
    position: "absolute",
    top: FLOATING_RAIL,
    right: FLOATING_RAIL,
    zIndex: 1,
  },
  clusterHidden: {
    opacity: 0,
  },
  button: {
    backgroundColor: theme.colors.surface2,
    opacity: 1,
    pointerEvents: "auto",
  },
  buttonHidden: {
    backgroundColor: theme.colors.surface2,
    opacity: 0,
    pointerEvents: "none",
  },
  icon: { color: theme.colors.foregroundMuted },
  iconHovered: { color: theme.colors.foreground },
}));
