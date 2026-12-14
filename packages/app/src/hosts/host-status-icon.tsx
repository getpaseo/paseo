import { useMemo, type ReactElement } from "react";
import { View, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { defaultHostAppearance, resolveHostIcon } from "@/hosts/appearance";
import { HostIconGlyph } from "@/hosts/host-icon-glyph";
import {
  useHostRuntimeConnectionStatus,
  useHosts,
  type HostRuntimeConnectionStatus,
} from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { densityIconBox } from "@/styles/density";
import type { SurfaceBackdrop } from "@/styles/surface-backdrop";
import { ICON_SIZE } from "@/styles/theme";
import { STATUS_INDICATOR_DOT_SIZE } from "@/utils/status-indicator-geometry";

export type HostStatusIconSize = "sm" | "md";

const STATUS_DOT_OFFSET = -2;

export interface HostStatusIconProps {
  serverId: string;
  /** Icon size. `"sm"` is 14px, `"md"` is 16px (or touch-scaled when `density` is set). */
  size?: HostStatusIconSize;
  /** Follow touch/pointer density sizing (e.g. Settings sidebar rows) without `useUnistyles()`. */
  density?: boolean;
  /** Surface behind the icon so the status dot's 1px knockout ring blends cleanly. */
  backdrop?: SurfaceBackdrop;
  strokeWidth?: number;
  testID?: string;
  statusTestID?: string;
}

/**
 * A host's resolved device icon badged with its live connection status dot in the bottom-right
 * corner. Used in single-slot host selectors, triggers, and menu items so the user sees both which
 * host is selected and whether it is reachable.
 */
export function HostStatusIcon({
  serverId,
  size = "sm",
  density = false,
  backdrop = "surface0",
  strokeWidth,
  testID = "host-status-icon",
  statusTestID = "host-status-icon-dot",
}: HostStatusIconProps): ReactElement {
  const hosts = useHosts();
  const status = useHostRuntimeConnectionStatus(serverId);
  const detectedMachineKind = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.machineKind ?? null,
  );
  const appearance = useMemo(
    () =>
      hosts.find((candidate) => candidate.serverId === serverId)?.appearance ??
      defaultHostAppearance(),
    [hosts, serverId],
  );
  const resolvedIcon = resolveHostIcon({ appearance, detectedMachineKind });

  return (
    <View style={[styles.container, containerSizeStyle(size, density)]} testID={testID}>
      <HostIconGlyph
        icon={resolvedIcon}
        color={appearance.color}
        size={size === "md" ? ICON_SIZE.md : ICON_SIZE.sm}
        densitySize={density ? size : undefined}
        strokeWidth={strokeWidth}
      />
      <View
        testID={statusTestID}
        style={[styles.statusDot, statusStyle(status), backdropStyle(backdrop)]}
      />
    </View>
  );
}

function containerSizeStyle(size: HostStatusIconSize, density: boolean): ViewStyle {
  if (density) {
    return size === "md" ? styles.containerDensityMd : styles.containerDensitySm;
  }
  return size === "md" ? styles.containerMd : styles.containerSm;
}

function statusStyle(status: HostRuntimeConnectionStatus): ViewStyle {
  if (status === "online") return styles.dotOnline;
  if (status === "connecting") return styles.dotConnecting;
  return styles.dotOffline;
}

function backdropStyle(backdrop: SurfaceBackdrop): ViewStyle {
  switch (backdrop) {
    case "surface0":
      return styles.backdropSurface0;
    case "surface1":
      return styles.backdropSurface1;
    case "surface2":
      return styles.backdropSurface2;
    case "surface3":
      return styles.backdropSurface3;
    case "surfaceHover":
      return styles.backdropSurfaceHover;
    case "surfaceSelected":
      return styles.backdropSurfaceSelected;
    case "surfaceSidebar":
      return styles.backdropSurfaceSidebar;
    case "surfaceSidebarHover":
      return styles.backdropSurfaceSidebarHover;
    case "surfaceSidebarSelected":
      return styles.backdropSurfaceSidebarSelected;
  }
}

const styles = StyleSheet.create((theme) => ({
  container: {
    position: "relative",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  containerSm: {
    width: ICON_SIZE.sm,
    height: ICON_SIZE.sm,
  },
  containerMd: {
    width: ICON_SIZE.md,
    height: ICON_SIZE.md,
  },
  containerDensitySm: {
    width: densityIconBox("sm"),
    height: densityIconBox("sm"),
  },
  containerDensityMd: {
    width: densityIconBox("md"),
    height: densityIconBox("md"),
  },
  statusDot: {
    position: "absolute",
    right: STATUS_DOT_OFFSET,
    bottom: STATUS_DOT_OFFSET,
    width: STATUS_INDICATOR_DOT_SIZE,
    height: STATUS_INDICATOR_DOT_SIZE,
    borderRadius: theme.borderRadius.full,
    borderWidth: 1,
  },
  dotOnline: {
    backgroundColor: theme.colors.statusSuccess,
  },
  dotConnecting: {
    backgroundColor: theme.colors.statusWarning,
  },
  dotOffline: {
    backgroundColor: theme.colors.statusDanger,
  },
  backdropSurface0: {
    borderColor: theme.colors.surface0,
  },
  backdropSurface1: {
    borderColor: theme.colors.surface1,
  },
  backdropSurface2: {
    borderColor: theme.colors.surface2,
  },
  backdropSurface3: {
    borderColor: theme.colors.surface3,
  },
  backdropSurfaceHover: {
    borderColor: theme.colors.surfaceHover,
  },
  backdropSurfaceSelected: {
    borderColor: theme.colors.surfaceSelected,
  },
  backdropSurfaceSidebar: {
    borderColor: theme.colors.surfaceSidebar,
  },
  backdropSurfaceSidebarHover: {
    borderColor: theme.colors.surfaceSidebarHover,
  },
  backdropSurfaceSidebarSelected: {
    borderColor: theme.colors.surfaceSidebarSelected,
  },
}));
