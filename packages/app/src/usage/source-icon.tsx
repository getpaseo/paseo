import Gauge from "lucide-react-native/icons/gauge";
import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { SvgIcon } from "@/components/provider-icons";
import type { Theme } from "@/styles/theme";

function UsageSourceIconBase({
  svg,
  size,
  color = "",
}: {
  svg: string | null;
  size: number;
  color?: string;
}) {
  if (!svg) return <Gauge size={size} color={color} />;
  return <SvgIcon svg={svg} size={size} color={color} />;
}

const ThemedUsageSourceIcon = withUnistyles(UsageSourceIconBase);

const mutedIconColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/** The source's catalog SVG, or a generic gauge when the source ships none. */
export function UsageSourceIcon({ svg, size }: { svg: string | null; size: number }) {
  return (
    <View style={styles.frame}>
      <ThemedUsageSourceIcon svg={svg} size={size} uniProps={mutedIconColor} />
    </View>
  );
}

// A long name beside the icon must truncate, not squeeze it.
const styles = StyleSheet.create({
  frame: { flexShrink: 0 },
});
