import { useMemo, type ReactElement } from "react";
import {
  defaultHostAppearance,
  resolveHostIcon,
  selectDetectedMachineIcon,
} from "@/hosts/appearance";
import { HostIconGlyph } from "@/hosts/host-icon-glyph";
import { useHosts } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import type { DensityIconSize } from "@/styles/density";

/**
 * A host's device icon in its color: what the user chose for it, and otherwise the kind of machine
 * the host reports.
 */
export function HostGlyph({
  serverId,
  size,
  densitySize,
  strokeWidth,
}: {
  serverId: string;
  size?: number;
  densitySize?: DensityIconSize;
  strokeWidth?: number;
}): ReactElement {
  const hosts = useHosts();
  const detectedMachineKind = useSessionStore((state) =>
    selectDetectedMachineIcon(state.sessions[serverId]?.serverInfo),
  );
  const appearance = useMemo(
    () =>
      hosts.find((candidate) => candidate.serverId === serverId)?.appearance ??
      defaultHostAppearance(),
    [hosts, serverId],
  );

  return (
    <HostIconGlyph
      icon={resolveHostIcon({ appearance, detectedMachineKind })}
      color={appearance.color}
      size={size}
      densitySize={densitySize}
      strokeWidth={strokeWidth}
    />
  );
}
