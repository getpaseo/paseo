import { useSidebarSurfaceStyles } from "@/components/sidebar-surface";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { PaneContentToolbar } from "@/components/ui/pane-content-toolbar";
import { SkeletonPulse, useSkeletonPulse } from "@/components/ui/skeleton";
import { PrActivitySkeleton } from "./activity-skeleton";

const CHECK_ROW_KEYS = [0, 1, 2].map((i) => `pr-pane-skeleton-check-${i}`);

export function PullRequestPaneSkeleton() {
  const { t } = useTranslation();
  const pulse = useSkeletonPulse();
  const surfaceStyles = useSidebarSurfaceStyles();
  const fill = surfaceStyles.selected;

  return (
    <View style={[styles.root, surfaceStyles.base]} testID="pr-pane-skeleton">
      <View style={styles.header}>
        <SkeletonPulse pulse={pulse} style={[styles.title, fill]} />
        <SkeletonPulse pulse={pulse} style={[styles.subtitle, fill]} />
      </View>

      <PaneContentToolbar style={styles.toolbar}>
        <SkeletonPulse pulse={pulse} style={[styles.toolbarButton, fill]} />
        <SkeletonPulse pulse={pulse} style={[styles.toolbarButton, fill]} />
      </PaneContentToolbar>

      <View style={styles.section}>
        <Text style={styles.sectionTitle}>{t("workspace.git.pr.sections.checks")}</Text>
        <View style={styles.checks}>
          {CHECK_ROW_KEYS.map((key) => (
            <View key={key} style={styles.checkRow}>
              <SkeletonPulse pulse={pulse} style={[styles.checkDot, fill]} />
              <SkeletonPulse pulse={pulse} style={[styles.checkName, fill]} />
            </View>
          ))}
        </View>
      </View>

      <View style={styles.section}>
        <PrActivitySkeleton />
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  root: {
    flex: 1,
    minHeight: 0,
  },
  header: {
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[4],
  },
  title: {
    width: "75%",
    height: 16,
    borderRadius: theme.borderRadius.sm,
  },
  subtitle: {
    width: "40%",
    height: 12,
    borderRadius: theme.borderRadius.sm,
  },
  toolbar: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
  },
  toolbarButton: {
    width: 96,
    height: 24,
    borderRadius: theme.borderRadius.lg,
  },
  section: {
    paddingVertical: theme.spacing[2],
  },
  sectionTitle: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foregroundMuted,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
  },
  checks: {
    gap: theme.spacing[1],
  },
  checkRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    minHeight: 32,
  },
  checkDot: {
    width: 14,
    height: 14,
    borderRadius: theme.borderRadius.full,
  },
  checkName: {
    width: "60%",
    height: 12,
    borderRadius: theme.borderRadius.sm,
  },
}));
