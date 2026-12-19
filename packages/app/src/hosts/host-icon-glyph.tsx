import type { ReactElement } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import Cloud from "lucide-react-native/icons/cloud";
import Computer from "lucide-react-native/icons/computer";
import Container from "lucide-react-native/icons/container";
import Cpu from "lucide-react-native/icons/cpu";
import Laptop from "lucide-react-native/icons/laptop";
import Monitor from "lucide-react-native/icons/monitor";
import PcCase from "lucide-react-native/icons/pc-case";
import Server from "lucide-react-native/icons/server";
import Terminal from "lucide-react-native/icons/terminal";
import { withUnistyles } from "react-native-unistyles";
import {
  IMacIcon,
  MacBookIcon,
  MacMiniIcon,
  MacProIcon,
  MacStudioIcon,
} from "@/components/icons/mac-host-icons";
import { DEFAULT_HOST_ICON, HOST_COLORS, type HostColor, type HostIcon } from "@/hosts/appearance";
import { densityIconProps, type DensityIconSize } from "@/styles/density";
import { identityForeground } from "@/styles/identity-colors";
import type { Theme } from "@/styles/theme";

const ThemedMacBook = withUnistyles(MacBookIcon);
const ThemedIMac = withUnistyles(IMacIcon);
const ThemedMacMini = withUnistyles(MacMiniIcon);
const ThemedMacStudio = withUnistyles(MacStudioIcon);
const ThemedMacPro = withUnistyles(MacProIcon);
const ThemedServer = withUnistyles(Server);
const ThemedLaptop = withUnistyles(Laptop);
const ThemedMonitor = withUnistyles(Monitor);
const ThemedComputer = withUnistyles(Computer);
const ThemedPcCase = withUnistyles(PcCase);
const ThemedCloud = withUnistyles(Cloud);
const ThemedContainer = withUnistyles(Container);
const ThemedCpu = withUnistyles(Cpu);
const ThemedTerminal = withUnistyles(Terminal);

const mutedMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const DENSITY_ICON_SIZES: readonly DensityIconSize[] = ["xs", "sm", "md", "lg"];

// One stable uniProps mapping per host color for the life of the module — a fresh identity on
// every render makes withUnistyles re-subscribe each pass. Reading `theme.colorScheme` inside the
// mapping keeps theme switches off React's render path.
const HOST_ICON_MAPPINGS: Record<HostColor, (theme: Theme) => { color: string }> = (() => {
  const byColor = {} as Record<HostColor, (theme: Theme) => { color: string }>;
  for (const color of HOST_COLORS) {
    byColor[color] =
      color === "none"
        ? mutedMapping
        : (theme: Theme) => ({ color: identityForeground(color, theme.colorScheme) });
  }
  return byColor;
})();

const DENSITY_HOST_ICON_MAPPINGS: Record<
  DensityIconSize,
  Record<HostColor, (theme: Theme, rt: { breakpoint?: string }) => { color: string; size: number }>
> = (() => {
  const bySize = {} as Record<
    DensityIconSize,
    Record<
      HostColor,
      (theme: Theme, rt: { breakpoint?: string }) => { color: string; size: number }
    >
  >;
  for (const densitySize of DENSITY_ICON_SIZES) {
    const byColor = {} as Record<
      HostColor,
      (theme: Theme, rt: { breakpoint?: string }) => { color: string; size: number }
    >;
    for (const color of HOST_COLORS) {
      byColor[color] = densityIconProps(densitySize, HOST_ICON_MAPPINGS[color]);
    }
    bySize[densitySize] = byColor;
  }
  return bySize;
})();

export function HostIconGlyph({
  icon = DEFAULT_HOST_ICON,
  color = "none",
  size = 16,
  densitySize,
  strokeWidth,
  style,
}: {
  icon?: HostIcon;
  color?: HostColor;
  size?: number;
  densitySize?: DensityIconSize;
  strokeWidth?: number;
  style?: StyleProp<ViewStyle>;
}): ReactElement {
  const uniProps = densitySize
    ? DENSITY_HOST_ICON_MAPPINGS[densitySize][color]
    : HOST_ICON_MAPPINGS[color];
  const resolvedSize = densitySize ? undefined : size;
  switch (icon) {
    case "macbook":
      return (
        <ThemedMacBook
          size={resolvedSize}
          strokeWidth={strokeWidth}
          style={style}
          uniProps={uniProps}
        />
      );
    case "imac":
      return (
        <ThemedIMac
          size={resolvedSize}
          strokeWidth={strokeWidth}
          style={style}
          uniProps={uniProps}
        />
      );
    case "mac-mini":
      return (
        <ThemedMacMini
          size={resolvedSize}
          strokeWidth={strokeWidth}
          style={style}
          uniProps={uniProps}
        />
      );
    case "mac-studio":
      return (
        <ThemedMacStudio
          size={resolvedSize}
          strokeWidth={strokeWidth}
          style={style}
          uniProps={uniProps}
        />
      );
    case "mac-pro":
      return (
        <ThemedMacPro
          size={resolvedSize}
          strokeWidth={strokeWidth}
          style={style}
          uniProps={uniProps}
        />
      );
    case "laptop":
      return (
        <ThemedLaptop
          size={resolvedSize}
          strokeWidth={strokeWidth}
          style={style}
          uniProps={uniProps}
        />
      );
    case "desktop":
      return (
        <ThemedMonitor
          size={resolvedSize}
          strokeWidth={strokeWidth}
          style={style}
          uniProps={uniProps}
        />
      );
    case "mini":
      return (
        <ThemedComputer
          size={resolvedSize}
          strokeWidth={strokeWidth}
          style={style}
          uniProps={uniProps}
        />
      );
    case "workstation":
      return (
        <ThemedPcCase
          size={resolvedSize}
          strokeWidth={strokeWidth}
          style={style}
          uniProps={uniProps}
        />
      );
    case "cloud":
      return (
        <ThemedCloud
          size={resolvedSize}
          strokeWidth={strokeWidth}
          style={style}
          uniProps={uniProps}
        />
      );
    case "container":
      return (
        <ThemedContainer
          size={resolvedSize}
          strokeWidth={strokeWidth}
          style={style}
          uniProps={uniProps}
        />
      );
    case "board":
      return (
        <ThemedCpu
          size={resolvedSize}
          strokeWidth={strokeWidth}
          style={style}
          uniProps={uniProps}
        />
      );
    case "terminal":
      return (
        <ThemedTerminal
          size={resolvedSize}
          strokeWidth={strokeWidth}
          style={style}
          uniProps={uniProps}
        />
      );
    case "server":
      return (
        <ThemedServer
          size={resolvedSize}
          strokeWidth={strokeWidth}
          style={style}
          uniProps={uniProps}
        />
      );
  }
}
