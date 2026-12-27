import { useMemo, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import Globe from "lucide-react-native/icons/globe";
import Monitor from "lucide-react-native/icons/monitor";
import Network from "lucide-react-native/icons/network";
import Terminal from "lucide-react-native/icons/terminal";
import Waypoints from "lucide-react-native/icons/waypoints";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { TailscaleIcon } from "@/components/icons/tailscale-icon";
import { describeDisplayedConnection, type HostConnectionKind } from "@/hosts/connection-display";
import { HostIconGlyph } from "@/hosts/host-icon-glyph";
import { resolveHostRefusal } from "@/hosts/host-refusal";
import { HostStatusIcon } from "@/hosts/host-status-icon";
import { useLocalDaemonServerId } from "@/hooks/use-is-local-daemon";
import { useHostRuntimeSnapshot, useHosts } from "@/runtime/host-runtime";
import type { Theme } from "@/styles/theme";
import { formatLatency } from "@/utils/latency";
import { isIOS } from "@/constants/platform";

export { HostIconGlyph, HostStatusIcon };

const CONNECTION_GLYPH_SIZE = 11;

const ThemedMonitor = withUnistyles(Monitor);
const ThemedTerminal = withUnistyles(Terminal);
const ThemedGlobe = withUnistyles(Globe);
const ThemedNetwork = withUnistyles(Network);
const ThemedWaypoints = withUnistyles(Waypoints);
const ThemedTailscale = withUnistyles(TailscaleIcon);

const extraMutedMapping = (theme: Theme) => ({ color: theme.colors.foregroundExtraMuted });

function ConnectionKindGlyph({ kind }: { kind: HostConnectionKind }): ReactElement {
  switch (kind) {
    case "local":
      return (
        <ThemedMonitor
          size={CONNECTION_GLYPH_SIZE}
          style={styles.linkIcon}
          uniProps={extraMutedMapping}
        />
      );
    case "relay":
      return (
        <ThemedGlobe
          size={CONNECTION_GLYPH_SIZE}
          style={styles.linkIcon}
          uniProps={extraMutedMapping}
        />
      );
    case "tailscale":
      return <ThemedTailscale size={CONNECTION_GLYPH_SIZE} uniProps={extraMutedMapping} />;
    case "ssh":
      return (
        <ThemedTerminal
          size={CONNECTION_GLYPH_SIZE}
          style={styles.linkIcon}
          uniProps={extraMutedMapping}
        />
      );
    case "routed":
      return (
        <ThemedWaypoints
          size={CONNECTION_GLYPH_SIZE}
          style={styles.linkIcon}
          uniProps={extraMutedMapping}
        />
      );
    case "direct":
      return (
        <ThemedNetwork
          size={CONNECTION_GLYPH_SIZE}
          style={styles.linkIcon}
          uniProps={extraMutedMapping}
        />
      );
  }
}

export function HostConnectionLine({ serverId }: { serverId: string }): ReactElement | null {
  const { t } = useTranslation();
  const snapshot = useHostRuntimeSnapshot(serverId);
  const localServerId = useLocalDaemonServerId();
  const hosts = useHosts();
  const hostProfile = useMemo(
    () => hosts.find((candidate) => candidate.serverId === serverId),
    [hosts, serverId],
  );
  const activeConnection = snapshot?.activeConnection ?? null;

  const described = useMemo(
    () =>
      describeDisplayedConnection({
        host: hostProfile,
        activeConnection,
        isLocalHost: serverId === localServerId,
        hosts,
      })?.compact ?? null,
    [activeConnection, hostProfile, hosts, localServerId, serverId],
  );

  if (!described) {
    return null;
  }

  return (
    <View style={styles.connectionRow}>
      <View style={styles.linkIconSlot}>
        <ConnectionKindGlyph kind={described.kind} />
      </View>
      <Text style={styles.connectionKind} numberOfLines={1}>
        {t(`settings.host.connectionKinds.${described.kind}`)}
      </Text>
      {"endpoint" in described ? (
        <Text style={styles.connectionEndpoint} numberOfLines={1}>
          {described.endpoint}
        </Text>
      ) : null}
    </View>
  );
}

export function HostLatencyLabel({ serverId }: { serverId: string }): ReactElement | null {
  const { t } = useTranslation();
  const snapshot = useHostRuntimeSnapshot(serverId);
  const status = snapshot?.connectionStatus;
  const activeConnectionId = snapshot?.activeConnectionId;
  const activeProbe = activeConnectionId
    ? snapshot?.probeByConnectionId.get(activeConnectionId)
    : undefined;
  const latencyMs =
    status === "online" && activeProbe?.status === "available" ? activeProbe.latencyMs : null;

  if (latencyMs !== null) {
    return (
      <Text style={styles.latency} numberOfLines={1}>
        {formatLatency(latencyMs)}
      </Text>
    );
  }

  if (status === "offline" || status === "error") {
    const label = snapshot?.helloRejection
      ? resolveHostRefusal({
          rejection: snapshot.helloRejection,
          hostName: serverId,
          t,
        }).shortStatus
      : t("common.connectionStatus.offline");
    return (
      <Text style={styles.statusText} numberOfLines={1}>
        {label}
      </Text>
    );
  }

  return null;
}

const styles = StyleSheet.create((theme) => ({
  connectionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
  },
  // Match the host icon above so connection text aligns on the same rail.
  linkIconSlot: {
    width: isIOS ? theme.iconSize.md : 14,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  linkIcon: {
    flexShrink: 0,
  },
  connectionKind: {
    fontSize: theme.fontSize.sm,
    lineHeight: isIOS ? theme.fontSize.sm + 5 : 16,
    color: theme.colors.foregroundMuted,
    flexShrink: 0,
  },
  connectionEndpoint: {
    fontSize: theme.fontSize.sm,
    lineHeight: isIOS ? theme.fontSize.sm + 5 : 16,
    color: isIOS ? theme.colors.foregroundMuted : theme.colors.foregroundExtraMuted,
    flexShrink: 1,
    minWidth: 0,
  },
  latency: {
    fontSize: theme.fontSize.sm,
    lineHeight: isIOS ? theme.fontSize.sm + 5 : 16,
    color: theme.colors.foregroundMuted,
    fontVariant: ["tabular-nums"],
    flexShrink: 0,
  },
  statusText: {
    fontSize: theme.fontSize.sm,
    lineHeight: isIOS ? theme.fontSize.sm + 5 : 16,
    color: isIOS ? theme.colors.foregroundMuted : theme.colors.foregroundExtraMuted,
    flexShrink: isIOS ? 1 : 0,
  },
}));
