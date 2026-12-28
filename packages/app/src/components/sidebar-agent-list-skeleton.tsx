import { useMemo } from "react";
import { View, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useSidebarSurfaceStyles } from "@/components/sidebar-surface";
import { projectIconRadius } from "@/components/project-icon-view";
import {
  SkeletonPulse,
  type SkeletonPulseHandle,
  useSkeletonPulse,
} from "@/components/ui/skeleton";

const PROJECT_ICON_SIZE = 16;

const SECTION_OPACITIES: readonly number[] = [1, 0.7, 0.4];
const SECTION_KEYS = SECTION_OPACITIES.map((_, i) => `skeleton-section-${i}`);
const ROW_KEYS_BY_SECTION: readonly (readonly string[])[] = SECTION_OPACITIES.map((_, sIdx) =>
  [0, 1, 2].map((r) => `skeleton-row-${sIdx}-${r}`),
);

function SkeletonSection({
  pulse,
  sectionOpacity,
  sectionIdx,
  inset,
  fillStyle,
}: {
  pulse: SkeletonPulseHandle;
  sectionOpacity: number;
  sectionIdx: number;
  inset: boolean;
  fillStyle: ViewStyle;
}) {
  const sectionStyle = useMemo(
    () => [styles.section, inset && styles.sectionInset, { opacity: sectionOpacity }],
    [inset, sectionOpacity],
  );
  return (
    <View style={sectionStyle}>
      <View style={styles.sectionHeader}>
        <SkeletonPulse pulse={pulse} style={[styles.chevron, fillStyle]} />
        <SkeletonPulse pulse={pulse} style={[styles.projectIcon, fillStyle]} />
        <SkeletonPulse pulse={pulse} style={[styles.sectionTitle, fillStyle]} />
      </View>

      <View style={styles.rows}>
        {ROW_KEYS_BY_SECTION[sectionIdx]?.map((key) => (
          <View key={key} style={styles.row}>
            <SkeletonPulse pulse={pulse} style={[styles.rowDot, fillStyle]} />
            <SkeletonPulse pulse={pulse} style={[styles.rowTitle, fillStyle]} />
            <SkeletonPulse pulse={pulse} style={[styles.rowBadge, fillStyle]} />
          </View>
        ))}
      </View>
    </View>
  );
}

export function SidebarAgentListSkeleton({
  testID = "sidebar-agent-list-skeleton",
  inset = true,
}: {
  testID?: string;
  inset?: boolean;
} = {}) {
  const pulse = useSkeletonPulse();
  const surfaceStyles = useSidebarSurfaceStyles();

  return (
    <View style={styles.container} testID={testID}>
      {SECTION_OPACITIES.map((sectionOpacity, sectionIdx) => (
        <SkeletonSection
          key={SECTION_KEYS[sectionIdx]}
          pulse={pulse}
          sectionOpacity={sectionOpacity}
          sectionIdx={sectionIdx}
          inset={inset}
          fillStyle={surfaceStyles.selected}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    paddingTop: theme.spacing[2],
    paddingBottom: theme.spacing[4],
  },
  section: {
    marginBottom: theme.spacing[2],
  },
  sectionInset: {
    marginHorizontal: theme.spacing[2],
  },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    marginTop: theme.spacing[2],
    marginBottom: theme.spacing[2],
  },
  chevron: {
    width: 14,
    height: 14,
    borderRadius: theme.borderRadius.sm,
  },
  projectIcon: {
    width: PROJECT_ICON_SIZE,
    height: PROJECT_ICON_SIZE,
    // Matches the real icon it stands in for, so the skeleton doesn't change shape on load.
    borderRadius: projectIconRadius(PROJECT_ICON_SIZE),
  },
  sectionTitle: {
    width: "45%",
    height: 12,
    borderRadius: theme.borderRadius.sm,
  },
  rows: {
    gap: theme.spacing[1],
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    marginLeft: theme.spacing[1],
  },
  rowDot: {
    width: 8,
    height: 8,
    borderRadius: theme.borderRadius.full,
  },
  rowTitle: {
    flex: 1,
    height: 12,
    borderRadius: theme.borderRadius.sm,
  },
  rowBadge: {
    width: 40,
    height: 20,
    borderRadius: theme.borderRadius.md,
  },
}));
