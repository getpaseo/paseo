import { useCallback, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { ScrollView, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { buildStatusGroups } from "@/hooks/sidebar-status-view-model";
import type { SidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";
import type { SidebarEntriesStore } from "./sidebar-model";
import { sidebarGroupStyles } from "./sidebar-group-header";
import {
  SidebarSectionHeader,
  SidebarSectionBody,
  SidebarSectionRule,
} from "./sidebar-section-header";

// The directory already excludes hidden hosts, projects, labels and background workspaces.
// Ignore updates to idle rows without subscribing the project list to every status change.
function selectActivity(store: SidebarEntriesStore) {
  let previous: SidebarWorkspaceEntry[] = [];
  let snapshot: ReturnType<SidebarEntriesStore["getSnapshot"]> | undefined;
  return () => {
    const current = store.getSnapshot();
    if (current === snapshot) return previous;
    snapshot = current;
    const next = [...current.values()].filter(
      (row) => row.statusBucket !== "done" && !row.archivingAt,
    );
    if (next.length !== previous.length || next.some((row, index) => row !== previous[index]))
      previous = next;
    return previous;
  };
}

export function SidebarActivity({
  entriesStore,
  compact,
  renderRow,
}: {
  entriesStore: SidebarEntriesStore;
  compact: boolean;
  renderRow: (workspace: SidebarWorkspaceEntry) => ReactNode;
}) {
  const { t } = useTranslation();
  const [collapsed, setCollapsed] = useState(false);
  const toggle = useCallback(() => setCollapsed((value) => !value), []);
  const read = useMemo(() => selectActivity(entriesStore), [entriesStore]);
  const rows = useSyncExternalStore(entriesStore.subscribeAll, read, read);
  const groups = useMemo(() => {
    const projectNames = new Map<string, string>();
    for (const { projectViewKey, projectName } of rows) {
      if (projectViewKey !== null && projectName !== null) {
        projectNames.set(projectViewKey, projectName);
      }
    }
    return buildStatusGroups(rows, projectNames, t);
  }, [rows, t]);
  if (!groups.length) return null;
  const content = (
    <View testID="sidebar-activity" style={styles.rows}>
      <SidebarSectionHeader
        title={t("sidebar.display.activityTitle")}
        testID="sidebar-activity-header"
        collapsed={collapsed}
        onToggle={toggle}
        ruled={false}
      />
      {!collapsed && (
        <SidebarSectionBody first="groupHeader">
          {groups.map((group) => (
            <View
              key={group.bucket}
              style={sidebarGroupStyles.block}
              testID={`sidebar-activity-${group.bucket}`}
            >
              <View style={sidebarGroupStyles.header}>
                <Text style={sidebarGroupStyles.name} numberOfLines={1}>
                  {group.label}
                </Text>
              </View>
              {group.rows.map((row) => renderRow(row))}
            </View>
          ))}
        </SidebarSectionBody>
      )}
      <SidebarSectionRule />
    </View>
  );
  // Compact layouts already have a scroll viewport under the floating controls.
  return compact ? (
    content
  ) : (
    <ScrollView style={styles.dock} testID="sidebar-activity-dock">
      {content}
    </ScrollView>
  );
}
const styles = StyleSheet.create((theme) => ({
  rows: { paddingHorizontal: theme.spacing[2] },
  dock: { flexGrow: 0, flexShrink: 1, maxHeight: "40%" },
}));
