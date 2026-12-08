import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Archive from "lucide-react-native/icons/archive";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  useArchivedWorkspace,
  useArchivedWorkspaces,
  type ArchivedWorkspace,
} from "@/archived-workspaces";
import { COMMAND_CENTER_ARCHIVED_SUBLIST_ID } from "@/command-center/sublist";
import { SidebarGroupLink } from "@/components/sidebar/sidebar-group-link";
import { controlSizingForLayout } from "@/components/ui/control-geometry";
import { useIsCompactFormFactor } from "@/constants/layout";
import {
  SidebarSectionBody,
  SidebarSectionHeader,
} from "@/components/sidebar/sidebar-section-header";
import type { HostBadgeModel } from "@/hosts/appearance";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { ArchivedRow } from "./row";
import {
  ARCHIVED_GROUP_LIMIT,
  closedGroupHeight,
  recordRowHeight,
  selectArchivedGroup,
  type ArchivedGroup,
} from "./rows";
import { useRowProjects } from "./use-row-projects";

/**
 * What was archived lately, whatever the list above it is grouped by. It docks under the list's
 * scroll, above the footer, so it stays in place at every scroll position. Open, it is as tall
 * as its rows, up to half of `space`: no scroll of its own. Absent until something is archived.
 *
 * Its header sits at the bottom, on the footer, and the rows open upward from it, so the header
 * never moves: a second press where the first one landed closes the group again.
 *
 * Render it after the list, in a container the list fills. The list keeps room for the closed
 * group only; the open group draws over the list's bottom, so opening or closing it moves no row
 * of the list, at any scroll position.
 */
export function SidebarArchivedGroup({
  space,
  hostBadgeByServerId,
  onNavigate,
  children,
}: {
  /** The height the group shares with the list above it; null until measured. */
  space: number | null;
  hostBadgeByServerId: ReadonlyMap<string, HostBadgeModel>;
  /** Called before the group opens something that covers the sidebar. */
  onNavigate?: () => void;
  /**
   * Painted over the list and ending on the group's top edge, open or closed, such as the
   * sidebar's toasts. They fill the list's area when there is no group, and let presses through.
   */
  children: ReactNode;
}) {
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
  const sizing = controlSizingForLayout(useIsCompactFormFactor());
  const tallestRow = useTallestRow(workspaces, open);
  const group = useMemo(
    () =>
      selectArchivedGroup({
        latest: workspaces,
        hasMore,
        open,
        expanded,
        selection,
        space,
        sizing,
        rowHeight: tallestRow.height,
      }),
    [expanded, hasMore, open, selection, sizing, space, tallestRow.height, workspaces],
  );
  const { trackRendered } = tallestRow;
  useLayoutEffect(() => trackRendered(group?.rows ?? []), [group, trackRendered]);
  const projects = useRowProjects(group?.rows);
  const handleShowMore = useCallback(() => {
    onNavigate?.();
    useKeyboardShortcutsStore
      .getState()
      .setCommandCenterOpen(true, { sublistId: COMMAND_CENTER_ARCHIVED_SUBLIST_ID });
  }, [onNavigate]);

  const closedRow = group?.closedRow ?? null;
  const reserved = group
    ? closedGroupHeight({
        hasClosedRow: closedRow !== null,
        closedRowHeight: closedRow ? tallestRow.heightOf(closedRow.key) : null,
        sizing,
      })
    : 0;

  const reservedStyle = useMemo(() => ({ height: reserved }), [reserved]);

  return (
    <>
      <View style={reservedStyle} />
      <View style={styles.overlay} pointerEvents="box-none">
        <View style={styles.aboveDock} pointerEvents="box-none">
          {children}
        </View>
        {group ? (
          <ArchivedDock
            group={group}
            expanded={expanded}
            onToggle={toggle}
            projects={projects}
            hostBadgeByServerId={hostBadgeByServerId}
            selection={selection}
            onNavigate={onNavigate}
            onMeasure={tallestRow.measure}
            onShowMore={handleShowMore}
          />
        ) : null}
      </View>
    </>
  );
}

function ArchivedDock({
  group,
  expanded,
  onToggle,
  projects,
  hostBadgeByServerId,
  selection,
  onNavigate,
  onMeasure,
  onShowMore,
}: {
  group: ArchivedGroup;
  expanded: boolean;
  onToggle: () => void;
  projects: ReturnType<typeof useRowProjects>;
  hostBadgeByServerId: ReadonlyMap<string, HostBadgeModel>;
  selection: ActiveWorkspaceSelection | null;
  onNavigate?: () => void;
  onMeasure: (workspaceKey: string, height: number) => void;
  onShowMore: () => void;
}) {
  const { t } = useTranslation();
  return (
    <View style={styles.dock} testID="sidebar-archived-group">
      <SidebarSectionHeader
        title={t("sidebar.archived.title")}
        icon={Archive}
        collapsed={!expanded}
        onToggle={onToggle}
        ruled={false}
        chevron="trailing"
        opens="up"
        testID="sidebar-archived-section-header"
      />
      {group.rows.length > 0 || group.showMore ? (
        <SidebarSectionBody
          first={group.rows.length > 0 ? "row" : "link"}
          last={group.showMore ? "link" : "row"}
          opens="up"
        >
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
              onMeasure={onMeasure}
            />
          ))}
          {group.showMore ? (
            <SidebarGroupLink
              label={t("sidebar.archived.showAll")}
              onPress={onShowMore}
              testID="sidebar-archived-show-more"
            />
          ) : null}
        </SidebarSectionBody>
      ) : null}
    </View>
  );
}

/**
 * The tallest of the archived rows as last rendered. A host, project or branch line under a
 * title makes a row taller than one line, and the group fits fewer of them. Rows the group no
 * longer renders keep their height until the rows' layout changes.
 */
function useTallestRow(latest: readonly ArchivedWorkspace[], open: ArchivedWorkspace | null) {
  const [heights, setHeights] = useState<ReadonlyMap<string, number>>(() => new Map());
  // Which rows render depends on the tallest height, so it is known only after the group is laid out.
  const rendered = useRef<readonly string[]>([]);
  const measure = useCallback((workspaceKey: string, height: number) => {
    setHeights((previous) => recordRowHeight(previous, { workspaceKey, height }, rendered.current));
  }, []);
  const trackRendered = useCallback((rows: readonly ArchivedWorkspace[]) => {
    rendered.current = rows.map((row) => row.key);
  }, []);
  const height = useMemo(() => {
    const rows = open ? [...latest, open] : latest;
    const measured = rows.flatMap((row) => heights.get(row.key) ?? []);
    return measured.length > 0 ? Math.max(...measured) : null;
  }, [heights, latest, open]);
  const heightOf = useCallback(
    (workspaceKey: string) => heights.get(workspaceKey) ?? null,
    [heights],
  );
  return { height, heightOf, measure, trackRendered };
}

const styles = StyleSheet.create((theme) => ({
  overlay: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  aboveDock: {
    flex: 1,
    minHeight: 0,
  },
  // The list's horizontal inset, so the rows line up with the ones above, with the section rule
  // on its top edge. It covers the list's bottom while open. A sidebar too short for even one row
  // clips the dock at its space rather than letting it draw over the footer.
  //
  // The header comes first in reading order, so a screen reader and Tab reach the group's name
  // before its rows, and the reversed column draws it at the bottom, under the rows.
  dock: {
    flexDirection: "column-reverse",
    paddingHorizontal: theme.spacing[2],
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
    flexShrink: 1,
    minHeight: 0,
    overflow: "hidden",
    backgroundColor: theme.colors.surfaceSidebar,
  },
}));
