import { requireNativeModule, requireNativeView } from "expo";
import type { ReactNode } from "react";
import { StyleSheet as RNStyleSheet, View, type ViewProps } from "react-native";
import { withUnistyles } from "react-native-unistyles";
import type { Theme } from "@/styles/theme";
import type { SwitchCover } from "./workspace-switch";

/** Switches that finish sooner than this never show a spinner behind the closing drawer. */
export const SWITCH_SPINNER_DELAY_MS = 180;

interface PaseoSwitchCoverNativeModule {
  cover(switchId: number): void;
  requestUncover(switchId: number, force: boolean): void;
}

interface SwitchCoverHostNativeProps extends ViewProps {
  coverColor?: string;
  spinnerColor?: string;
  children?: ReactNode;
}

interface SwitchMountMarkerNativeProps extends ViewProps {
  switchId: number;
  liftOnMount: boolean;
}

export type SwitchCoverSurface = SwitchCover;

export interface SwitchMountMarkerProps {
  switchId: number;
  liftOnMount: boolean;
}

const nativeSwitchCover = requireNativeModule<PaseoSwitchCoverNativeModule>("PaseoSwitchCover");

const NativeSwitchCoverHost = withUnistyles(
  requireNativeView<SwitchCoverHostNativeProps>("PaseoSwitchCover", "SwitchCoverHostView"),
);

const NativeSwitchMountMarker = requireNativeView<SwitchMountMarkerNativeProps>(
  "PaseoSwitchCover",
  "SwitchMountMarker",
);

const mapCoverTheme = (theme: Theme) => ({
  coverColor: theme.colors.surface0,
  spinnerColor: theme.colors.foregroundMuted,
});

/** Native holds a lift request until the destination's `SwitchMountMarker` mounts. */
const NATIVE_SWITCH_COVER: SwitchCoverSurface = {
  show: (id) => nativeSwitchCover.cover(id),
  requestLift: (id) => nativeSwitchCover.requestUncover(id, false),
  forceLift: (id) => nativeSwitchCover.requestUncover(id, true),
};

export function useSwitchCoverSurface(): SwitchCoverSurface {
  return NATIVE_SWITCH_COVER;
}

export function SwitchCoverDeckView({
  children,
}: {
  cover: SwitchCoverSurface;
  children: ReactNode;
}) {
  return (
    <NativeSwitchCoverHost style={rnStyles.deck} collapsable={false} uniProps={mapCoverTheme}>
      <View style={rnStyles.deck} collapsable={false}>
        {children}
      </View>
    </NativeSwitchCoverHost>
  );
}

/**
 * Zero-size native Fabric marker rendered inside `WorkspaceGate` during `T_dest` commit so
 * `SwitchCoverHostView` can lift the cover atomically inside `CF`'s mount transaction before draw.
 */
export function SwitchMountMarker({ switchId, liftOnMount }: SwitchMountMarkerProps) {
  if (switchId <= 0) return null;
  return (
    <NativeSwitchMountMarker
      switchId={switchId}
      liftOnMount={liftOnMount}
      pointerEvents="none"
      collapsable={false}
      style={rnStyles.marker}
    />
  );
}

const rnStyles = RNStyleSheet.create({
  deck: { flex: 1 },
  marker: {
    position: "absolute",
    width: 0,
    height: 0,
  },
});
