import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useArchivedWorkspace, useArchivedWorkspaces } from "@/archived-workspaces";
import { COMMAND_CENTER_ARCHIVED_SUBLIST_ID } from "@/command-center/sublist";
import { SidebarGroupToggleRow } from "@/components/sidebar/sidebar-group-toggle-row";
import { useSidebarGroupReveal } from "@/components/sidebar/sidebar-list-scroll";
import { SidebarSectionHeader } from "@/components/sidebar/sidebar-section-header";
import type { HostBadgeModel } from "@/hosts/appearance";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { ArchivedRow } from "./row";
import { ARCHIVED_GROUP_LIMIT, selectArchivedGroup } from "./rows";
import { useRowProjects } from "./use-row-projects";

/**
 * The last item of the sidebar list: what was archived lately, whatever the list above it is
 * grouped by. Absent until something is archived.
 */
export function SidebarArchivedGroup({
  hostBadgeByServerId,
  onNavigate,
}: {
  hostBadgeByServerId: ReadonlyMap<string, HostBadgeModel>;
  /** Called before the group opens something that covers the sidebar. */
  onNavigate?: () => void;
}) {
  const { t } = useTranslation();
  const includeBackground = useSidebarViewStore((state) => state.showBackground);
  const { workspaces, hasMore } = useArchivedWorkspaces({
    limit: ARCHIVED_GROUP_LIMIT,
    includeBackground,
    enabled: true,
  });
  const selection = useActiveWorkspaceSelection();
  const { workspace: open } = useArchivedWorkspace(selection);
  const expanded = useSidebarCollapsedSectionsStore((state) => state.expandedArchived);
  const toggle = useSidebarCollapsedSectionsStore((state) => state.toggleArchivedExpanded);
  const group = useMemo(
    () => selectArchivedGroup({ latest: workspaces, hasMore, open, expanded }),
    [expanded, hasMore, open, workspaces],
  );
  const projects = useRowProjects(group?.rows);
  const groupReveal = useSidebarGroupReveal();
  const handleToggle = useCallback(() => {
    if (!expanded) groupReveal.expanding();
    toggle();
  }, [expanded, groupReveal, toggle]);

  const handleShowMore = useCallback(() => {
    onNavigate?.();
    useKeyboardShortcutsStore
      .getState()
      .setCommandCenterOpen(true, { sublistId: COMMAND_CENTER_ARCHIVED_SUBLIST_ID });
  }, [onNavigate]);

  if (!group) return null;

  return (
    <View
      ref={groupReveal.ref}
      onLayout={groupReveal.onLayout}
      collapsable={false}
      style={styles.group}
      testID="sidebar-archived-group"
    >
      <SidebarSectionHeader
        title={t("sidebar.archived.title")}
        collapsed={!expanded}
        onToggle={handleToggle}
        testID="sidebar-archived-section-header"
      />
      {group.rows.map((workspace) => (
        <ArchivedRow
          key={workspace.key}
          workspace={workspace}
          project={projects.get(workspace.key)}
          hostBadge={hostBadgeByServerId.get(workspace.serverId) ?? null}
          selected={
            selection?.serverId === workspace.serverId &&
            selection.workspaceId === workspace.workspaceId
          }
          onNavigate={onNavigate}
        />
      ))}
      {group.showMore ? (
        <SidebarGroupToggleRow
          expanded={false}
          onPress={handleShowMore}
          testID="sidebar-archived-show-more"
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  group: {
    paddingTop: theme.spacing[2],
  },
}));
