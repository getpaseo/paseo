import { isIOS } from "@/constants/platform";
import type { ReactNode } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { bySizing } from "@/components/ui/control-geometry";
import { HostStatusIcon } from "@/hosts/host-status-icon";

/**
 * One host and how a plugin stands there: icon, name, a line of status, and one control at the end.
 * Every state has the same height and rails. The container owns the horizontal inset.
 */
export function PluginHostRow({
  serverId,
  label,
  detail,
  status,
  tone,
  highlighted = false,
  children,
}: {
  serverId: string;
  label: string;
  /** What the host has, such as a version. Comes before the status. */
  detail?: string;
  status: string;
  tone?: "attention" | "danger";
  /** The row is filled, because its menu is open. */
  highlighted?: boolean;
  /** The control. */
  children?: ReactNode;
}) {
  return (
    <View style={styles.row}>
      <View style={styles.icon}>
        <HostStatusIcon serverId={serverId} backdrop={highlighted ? "surface2" : "surface1"} />
      </View>
      <View style={styles.text}>
        <Text style={styles.name} numberOfLines={1}>
          {label}
        </Text>
        <Text style={styles.status} numberOfLines={1}>
          {detail ? `${detail} · ` : null}
          <Text style={tone && styles[tone]}>{status}</Text>
        </Text>
      </View>
      {children}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flex: 1,
    minWidth: 0,
    minHeight: bySizing({ touch: 60, pointer: 52 }),
    flexDirection: "row",
    alignItems: "center",
    gap: isIOS ? theme.spacing[3] : theme.spacing[2],
  },
  icon: { width: 16, alignItems: "center" },
  text: { flex: 1, minWidth: 0, gap: 2 },
  name: {
    color: theme.colors.foreground,
    fontSize: isIOS ? Math.max(theme.fontSize.base, 17) : theme.fontSize.base,
  },
  status: {
    color: theme.colors.foregroundMuted,
    fontSize: isIOS ? Math.max(theme.fontSize.sm, 14) : theme.fontSize.sm,
  },
  attention: { color: theme.colors.foreground },
  danger: { color: theme.colors.statusDanger },
}));
