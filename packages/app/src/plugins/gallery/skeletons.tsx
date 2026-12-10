import { View, type Animated } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { SettingsCard } from "@/components/settings";
import { mapLayout, SWITCH_HEIGHT } from "@/components/ui/control-geometry";
import { SkeletonPulse, useSkeletonPulse } from "@/components/ui/skeleton";

const ROWS = [0, 1, 2, 3];

function RowSkeleton({ pulse }: { pulse: Animated.Value }) {
  return (
    <View style={styles.row}>
      <SkeletonPulse pulse={pulse} style={styles.tile} />
      <View style={styles.text}>
        <SkeletonPulse pulse={pulse} style={styles.title} />
        <SkeletonPulse pulse={pulse} style={styles.line} />
      </View>
      <SkeletonPulse pulse={pulse} style={styles.control} />
    </View>
  );
}

/** A card of plugin rows while the list or the directory loads. */
export function PluginRowsSkeleton({ testID }: { testID?: string }) {
  const pulse = useSkeletonPulse();
  return (
    <SettingsCard testID={testID}>
      {ROWS.map((row) => (
        <RowSkeleton key={row} pulse={pulse} />
      ))}
    </SettingsCard>
  );
}

/** Document-proportioned skeleton bars inside an already-mounted card while overview data loads. */
export function OverviewSkeletonBody() {
  const pulse = useSkeletonPulse();
  return (
    <View style={styles.overview} testID="plugin-overview-skeleton">
      <SkeletonPulse pulse={pulse} style={styles.heading} />
      <View style={styles.paragraph}>
        <SkeletonPulse pulse={pulse} style={styles.lineFull} />
        <SkeletonPulse pulse={pulse} style={styles.lineFull} />
        <SkeletonPulse pulse={pulse} style={styles.lineMedium} />
      </View>
      <SkeletonPulse pulse={pulse} style={styles.subheading} />
      <View style={styles.paragraph}>
        <SkeletonPulse pulse={pulse} style={styles.lineFull} />
        <SkeletonPulse pulse={pulse} style={styles.lineWide} />
        <SkeletonPulse pulse={pulse} style={styles.short} />
      </View>
      <SkeletonPulse pulse={pulse} style={styles.subheading} />
      <View style={styles.paragraph}>
        <SkeletonPulse pulse={pulse} style={styles.lineFull} />
        <SkeletonPulse pulse={pulse} style={styles.lineMedium} />
      </View>
    </View>
  );
}

/** Lines of text in a card, where the overview, scorecard, or updates panel will be. */
export function OverviewSkeleton() {
  return (
    <SettingsCard>
      <OverviewSkeletonBody />
    </SettingsCard>
  );
}

/** The plugin page's header and description before anything about the plugin is known. */
export function PluginPageSkeleton() {
  const pulse = useSkeletonPulse();
  return (
    <View testID="plugin-page-skeleton">
      <View style={styles.header}>
        <SkeletonPulse pulse={pulse} style={styles.tileLarge} />
        <View style={styles.text}>
          <SkeletonPulse pulse={pulse} style={styles.name} />
          <SkeletonPulse pulse={pulse} style={styles.title} />
        </View>
        <SkeletonPulse pulse={pulse} style={styles.control} />
      </View>
      <View style={styles.description}>
        <SkeletonPulse pulse={pulse} style={styles.line} />
        <SkeletonPulse pulse={pulse} style={styles.short} />
      </View>
    </View>
  );
}

// The shapes take the size of what they stand for: a row's tile and text, the page's large tile and
// name, and a button.
const styles = StyleSheet.create((theme) => {
  const shape = { backgroundColor: theme.colors.surface2, borderRadius: theme.borderRadius.sm };
  return {
    row: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      paddingVertical: theme.spacing[4],
      paddingHorizontal: theme.spacing[4],
      minHeight: mapLayout(SWITCH_HEIGHT, (height) => height + theme.spacing[4] * 2),
      gap: theme.spacing[3],
    },
    header: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[3],
      marginBottom: theme.spacing[4],
    },
    text: { flex: 1, minWidth: 0, gap: theme.spacing[2] },
    tile: {
      ...shape,
      width: theme.spacing[8],
      height: theme.spacing[8],
      borderRadius: theme.borderRadius.lg,
    },
    tileLarge: {
      ...shape,
      width: theme.spacing[12],
      height: theme.spacing[12],
      borderRadius: theme.borderRadius.xl,
    },
    name: { ...shape, width: 180, height: theme.fontSize.xl },
    title: { ...shape, width: 140, height: theme.fontSize.sm },
    heading: { ...shape, width: "42%", maxWidth: 240, height: theme.fontSize.xl },
    subheading: {
      ...shape,
      width: "30%",
      maxWidth: 180,
      height: theme.fontSize.lg,
      marginTop: theme.spacing[2],
    },
    paragraph: { gap: theme.spacing[2] },
    line: { ...shape, width: "100%", maxWidth: 420, height: theme.fontSize.sm },
    lineFull: { ...shape, width: "100%", height: theme.fontSize.sm },
    lineWide: { ...shape, width: "88%", height: theme.fontSize.sm },
    lineMedium: { ...shape, width: "74%", height: theme.fontSize.sm },
    short: { ...shape, width: "56%", maxWidth: 280, height: theme.fontSize.sm },
    control: { ...shape, width: 72, height: 28, borderRadius: theme.borderRadius.md },
    overview: { padding: theme.spacing[4], gap: theme.spacing[3] },
    description: { gap: theme.spacing[2], marginBottom: theme.spacing[6] },
  };
});
