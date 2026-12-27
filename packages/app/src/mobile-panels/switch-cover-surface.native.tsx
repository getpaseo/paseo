import { requireNativeModule, requireNativeView } from "expo";
import type { ReactNode } from "react";
import { StyleSheet as RNStyleSheet, View, type ViewProps } from "react-native";
import { withUnistyles } from "react-native-unistyles";
import type { Theme } from "@/styles/theme";
import type { SwitchCoverCommand, SwitchPresentation } from "./workspace-switch";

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

export interface SwitchCoverSurfaceState {
  readonly native: true;
}

export interface SwitchCoverSurfaceDriver {
  state: SwitchCoverSurfaceState;
  present(next: SwitchPresentation): void;
  onCoverCommand(command: SwitchCoverCommand): void;
}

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

const NATIVE_SURFACE_DRIVER: SwitchCoverSurfaceDriver = {
  state: { native: true },
  present() {
    // Native cover visibility is driven by `onCoverCommand` and synchronized with Fabric mount.
  },
  onCoverCommand(command) {
    if (command.kind === "cover") {
      nativeSwitchCover.cover(command.switchId);
      return;
    }
    nativeSwitchCover.requestUncover(command.switchId, command.force);
  },
};

export function useSwitchCoverSurfaceDriver(): SwitchCoverSurfaceDriver {
  return NATIVE_SURFACE_DRIVER;
}

export function SwitchCoverDeckView({
  children,
}: {
  state: SwitchCoverSurfaceState;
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
