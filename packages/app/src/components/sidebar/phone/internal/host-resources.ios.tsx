import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Text, View } from "react-native";
import { Icon } from "@/components/ui/icon";
import { useIsLeadingDocked } from "@/shell-layout/provider";
import { iosGroupColor } from "@/styles/ios-surfaces";
import { StyleSheet } from "react-native-unistyles";
import { useHostQuery } from "@/data/host-query";
import { useAppActivelyVisible } from "@/hooks/use-app-visible";
import { useIsMobilePanelActive } from "@/mobile-panels/provider";
import { useRouteHostId } from "@/navigation/route-location";
import { useInstalledPlugin, usePluginCatalogStatus } from "@/plugins/registry";
import { useHostRuntimeConnectionStatuses, useHosts } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import {
  parseHostMonitorResources,
  selectResourceHost,
  storageReadout,
  type HostResources,
} from "./host-resources-model";

import type { HostResourceProps } from "./host-resources";

const SAMPLE_INTERVAL_MS = 3_000;

export function PhoneHostResources({ onOpenHostSettings }: HostResourceProps) {
  const docked = useIsLeadingDocked();
  const visible = useIsMobilePanelActive("agent-list");
  const foreground = useAppActivelyVisible();
  const hosts = useHosts();
  const serverIds = useMemo(() => hosts.map((host) => host.serverId), [hosts]);
  const statuses = useHostRuntimeConnectionStatuses(serverIds);
  const host = selectResourceHost(hosts, useRouteHostId(), statuses);
  if (!host) return null;
  // The drawer can already be on screen during a swipe before its activity signal changes.
  // Keep the header laid out while hidden and only pause reads.
  return (
    <HostResourceReadout
      active={foreground && (visible || docked)}
      serverId={host.serverId}
      label={host.label}
      onOpenHostSettings={onOpenHostSettings}
    />
  );
}

function useHostResourceSample(serverId: string, active: boolean) {
  const info = useSessionStore((state) => state.sessions[serverId]?.serverInfo);
  const canRead = info && (!info.permissions || info.permissions.includes("daemon.read"));
  const builtin = info?.features?.hostResources === true;
  // COMPAT(hostResources): added in v0.23.0, remove after 2027-06-26. Use only plugins this
  // device already admitted for this host. Never probe an unknown host for an RPC.
  const monitor = useInstalledPlugin(serverId, "host-monitor");
  const catalog = usePluginCatalogStatus(serverId);
  const supported = Boolean(canRead && (builtin || monitor));
  const query = useHostQuery<HostResources | null>({
    serverId,
    queryKey: ["host-resources", serverId, builtin ? "daemon" : "host-monitor"],
    enabled: active && supported,
    read: async (client) => {
      if (builtin) return client.getHostResources();
      if (!monitor) return null;
      return parseHostMonitorResources(await monitor.invoke("host.stats", {}));
    },
    dataShape: "value",
    staleTimeMs: SAMPLE_INTERVAL_MS,
    refetchOnMount: true,
    refetchInterval: SAMPLE_INTERVAL_MS,
    retry: false,
  });
  // The host and plugin catalog may arrive in different frames. Reserve the full
  // card until the host is known to have no available source.
  return {
    show: !info || (canRead && (supported || catalog === "loading")),
    sample: supported ? query.data : null,
  };
}

function HostResourceReadout({
  active,
  serverId,
  label,
  onOpenHostSettings,
}: HostResourceProps & { active: boolean; serverId: string; label: string }) {
  const openHost = useCallback(() => onOpenHostSettings(serverId), [onOpenHostSettings, serverId]);
  const { t, i18n } = useTranslation();
  const percent = useMemo(
    () => new Intl.NumberFormat(i18n.language, { style: "percent", maximumFractionDigits: 0 }),
    [i18n.language],
  );
  const { show, sample } = useHostResourceSample(serverId, active);
  const disk = useMemo(
    () => storageReadout(sample?.storage, i18n.language),
    [sample?.storage, i18n.language],
  );
  if (!show) return null;
  const cpu = sample?.cpuPercent;
  const memory = sample?.memoryPercent;
  const cpuText = cpu == null ? "—" : percent.format(cpu / 100);
  const memoryText = memory == null ? "—" : percent.format(memory / 100);
  const diskLabel = t("sidebar.hostResources.storage");
  const diskText = disk ? percent.format(disk.percentage / 100) : "—";
  const summary = t("sidebar.hostResources.accessibility", {
    host: label,
    cpu: cpuText,
    memory: memoryText,
  });
  return (
    <PressHighlight
      style={styles.card}
      highlightStyle={styles.pressed}
      onPress={openHost}
      testID="sidebar-phone-host-resources"
      accessible
      accessibilityRole="button"
      accessibilityLabel={disk ? `${summary}, ${diskLabel} ${disk.capacity}, ${diskText}` : summary}
    >
      <View style={styles.heading}>
        <Icon name="desktopcomputer" size={19} tone="foreground" />
        <Text style={styles.host} numberOfLines={1} ellipsizeMode="middle">
          {label}
        </Text>
        <View style={styles.online} />
        <Icon name="chevron-right" size={13} tone="muted" />
      </View>
      <View style={styles.metrics}>
        <Meter label={t("sidebar.hostResources.cpu")} text={cpuText} percent={cpu} />
        <Meter label={t("sidebar.hostResources.memory")} text={memoryText} percent={memory} />
      </View>
      {/* Storage can arrive after the CPU sample or be absent on a particular poll. */}
      <Meter
        label={diskLabel}
        detail={disk?.capacity ?? ""}
        text={diskText}
        percent={disk?.percentage}
      />
    </PressHighlight>
  );
}

function Meter({
  label,
  text,
  percent,
  detail,
}: {
  label: string;
  text: string;
  percent?: number | null;
  detail?: string;
}) {
  const fill = useMemo(
    () => [
      styles.fill,
      percent != null && percent >= 90 && styles.high,
      { width: `${percent ?? 0}%` as const },
    ],
    [percent],
  );
  return (
    <View style={detail !== undefined ? styles.storage : styles.metric}>
      <View style={styles.line}>
        <Text style={styles.label} numberOfLines={1}>
          {label}
        </Text>
        {detail ? (
          <Text style={styles.capacity} numberOfLines={1}>
            {detail}
          </Text>
        ) : null}
        <Text style={styles.value} numberOfLines={1}>
          {text}
        </Text>
      </View>
      <View style={styles.track}>
        <View style={fill} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  card: {
    marginHorizontal: 16,
    marginTop: 16,
    marginBottom: 8,
    paddingHorizontal: 16,
    paddingVertical: 14,
    gap: 12,
    borderCurve: "continuous",
    borderRadius: 22,
    backgroundColor: iosGroupColor(theme),
  },
  pressed: { opacity: 0.72 },
  heading: { flexDirection: "row", alignItems: "center", gap: 10 },
  host: { flex: 1, color: theme.colors.foreground, fontWeight: "600", fontSize: 16 },
  online: { width: 7, height: 7, borderRadius: 4, backgroundColor: theme.colors.accentBright },
  metrics: { flexDirection: "row", flexWrap: "wrap", gap: 20 },
  metric: { flexGrow: 1, flexBasis: 84, gap: 6 },
  storage: { gap: 6 },
  capacity: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: 13,
    marginStart: "auto",
    marginEnd: 6,
    fontVariant: ["tabular-nums"],
  },
  line: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "baseline",
    columnGap: 4,
  },
  label: { flexShrink: 1, color: theme.colors.foregroundMuted, fontSize: 14 },
  value: {
    color: theme.colors.foreground,
    fontSize: 14,
    fontWeight: "500",
    fontVariant: ["tabular-nums"],
  },
  track: { height: 4, borderRadius: 2, overflow: "hidden", backgroundColor: theme.colors.surface3 },
  high: { backgroundColor: theme.colors.statusWarning },
  fill: { height: "100%", borderRadius: 2, backgroundColor: theme.colors.accentBright },
}));
