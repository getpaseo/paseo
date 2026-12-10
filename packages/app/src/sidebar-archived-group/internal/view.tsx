import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Archive from "lucide-react-native/icons/archive";
import { useTranslation } from "react-i18next";
import { StyleSheet as RNStyleSheet, View } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { sidebarScale } from "@/components/sidebar/sidebar-metrics";
import { scheduleOnRN } from "react-native-worklets";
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
  openGroupHeight,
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
function SidebarArchivedGroupContent({
  space,
  hostBadgeByServerId,
  onNavigate,
  children,
  scale,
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
  scale: number;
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
        scale,
        rowHeight: tallestRow.height,
      }),
    [expanded, hasMore, open, selection, sizing, scale, space, tallestRow.height, workspaces],
  );
  const { trackRendered } = tallestRow;
  useLayoutEffect(() => trackRendered(group?.rows ?? []), [group, trackRendered]);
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
        scale,
      })
    : 0;

  const reservedStyle = useMemo(() => ({ height: reserved }), [reserved]);
  // How far the open group's rows rise above where the closed group's top sits.
  const travel =
    group && expanded
      ? Math.max(
          0,
          openGroupHeight({ group, rowHeight: tallestRow.height, sizing, scale }) - reserved,
        )
      : 0;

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
            hostBadgeByServerId={hostBadgeByServerId}
            selection={selection}
            onNavigate={onNavigate}
            onMeasure={tallestRow.measure}
            onShowMore={handleShowMore}
            travel={travel}
          />
        ) : null}
      </View>
    </>
  );
}

export const SidebarArchivedGroup = withUnistyles(SidebarArchivedGroupContent, (theme) => ({
  scale: sidebarScale(theme.fontSize.base),
}));

function ArchivedDock({
  group,
  expanded,
  onToggle,
  hostBadgeByServerId,
  selection,
  onNavigate,
  onMeasure,
  onShowMore,
  travel,
}: {
  group: ArchivedGroup;
  expanded: boolean;
  onToggle: () => void;
  hostBadgeByServerId: ReadonlyMap<string, HostBadgeModel>;
  selection: ActiveWorkspaceSelection | null;
  onNavigate?: () => void;
  onMeasure: (workspaceKey: string, height: number) => void;
  onShowMore: () => void;
  travel: number;
}) {
  const { t } = useTranslation();
  const sheet = useSheet(group, expanded, travel);
  // The rows on screen, which while closing are the ones that were open.
  const shown = sheet.group;
  const projects = useRowProjects(shown.rows);
  const hasBody = shown.rows.length > 0 || shown.showMore;
  return (
    <View style={styles.dock} pointerEvents="box-none" testID="sidebar-archived-group">
      <View style={[styles.headerGround, !hasBody && styles.dockEdge]}>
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
      </View>
      <View style={revealStyles.clip} pointerEvents="box-none">
        <RevealSheet
          phase={sheet.phase}
          from={sheet.from}
          travel={sheet.travel}
          onClosed={sheet.onClosed}
        >
          {hasBody ? (
            <View style={styles.sheet} testID="sidebar-archived-rows">
              <SidebarSectionBody
                first={shown.rows.length > 0 ? "row" : "link"}
                last={shown.showMore ? "link" : "row"}
                opens="up"
              >
                {shown.rows.map((workspace) => (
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
                {shown.showMore ? (
                  <SidebarGroupLink
                    label={t("sidebar.archived.showAll")}
                    onPress={onShowMore}
                    testID="sidebar-archived-show-more"
                  />
                ) : null}
              </SidebarSectionBody>
            </View>
          ) : null}
        </RevealSheet>
      </View>
    </View>
  );
}

type SheetPhase = "open" | "closing" | "closed";

// Rows coming in decelerate into place; rows going out accelerate away, a little faster.
const REVEAL = {
  duration: 160,
  easing: Easing.out(Easing.cubic),
  reduceMotion: ReduceMotion.System,
};
const HIDE = { duration: 120, easing: Easing.in(Easing.cubic), reduceMotion: ReduceMotion.System };

/**
 * What the rows' sheet shows and how it moves. Opening reveals the open rows upward from behind
 * the header; closing keeps the rows that were open on screen while they slide back down behind
 * it, then shows the closed group. The group opened before anything was pressed (a reload) does
 * not animate.
 */
function useSheet(group: ArchivedGroup, expanded: boolean, travel: number) {
  const [lastOpen, setLastOpen] = useState({ group, travel });
  const [previousExpanded, setPreviousExpanded] = useState(expanded);
  const [toggled, setToggled] = useState(false);
  const [closing, setClosing] = useState<{ group: ArchivedGroup; travel: number } | null>(null);
  if (expanded && (lastOpen.group !== group || lastOpen.travel !== travel)) {
    setLastOpen({ group, travel });
  }
  if (previousExpanded !== expanded) {
    setPreviousExpanded(expanded);
    setToggled(true);
    setClosing(expanded ? null : lastOpen);
  }
  const onClosed = useCallback(() => setClosing(null), []);
  if (expanded) {
    return { phase: "open" as const, group, from: toggled ? travel : 0, travel, onClosed };
  }
  if (closing) {
    return {
      phase: "closing" as const,
      group: closing.group,
      from: 0,
      travel: closing.travel,
      onClosed,
    };
  }
  return { phase: "closed" as const, group, from: 0, travel: 0, onClosed };
}

/**
 * The rows, sliding from `from` (pixels below their place) to theirs, or away from it while
 * closing. A press during a slide turns the rows around from where they are. They lay out in
 * place from the first frame, so an opening row takes presses at once; a closing one takes none
 * and is hidden from screen readers.
 */
function RevealSheet({
  phase,
  from,
  travel,
  onClosed,
  children,
}: {
  phase: SheetPhase;
  from: number;
  travel: number;
  onClosed: () => void;
  children: ReactNode;
}) {
  const offset = useSharedValue(from);
  const shownPhase = useRef<SheetPhase | null>(null);
  useLayoutEffect(() => {
    const previous = shownPhase.current;
    shownPhase.current = phase;
    // Rows changing within a phase move nothing.
    if (previous === phase) return;
    if (phase === "open") {
      if (previous !== "closing") offset.value = from;
      offset.value = withTiming(0, REVEAL);
    }
    if (phase === "closing") {
      offset.value = withTiming(travel, HIDE, (finished) => {
        if (finished) scheduleOnRN(onClosed);
      });
    }
    if (phase === "closed") {
      cancelAnimation(offset);
      offset.value = 0;
    }
  }, [phase, from, travel, offset, onClosed]);
  const motion = useAnimatedStyle(() => ({ transform: [{ translateY: offset.value }] }));
  const closing = phase === "closing";
  return (
    <Animated.View
      style={motion}
      pointerEvents={closing ? "none" : "box-none"}
      aria-hidden={closing}
    >
      {children}
    </Animated.View>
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
    zIndex: 1,
  },
  // It covers the list's bottom while open. A sidebar too short for even one row clips the dock
  // at its space rather than letting it draw over the footer. The dock itself is clear, so the
  // list shows above rows that are still rising; the header and the rows paint their own ground.
  //
  // The header comes first in reading order, so a screen reader and Tab reach the group's name
  // before its rows, and the reversed column draws it at the bottom, under the rows.
  dock: {
    flexDirection: "column-reverse",
    flexShrink: 1,
    minHeight: 0,
    overflow: "hidden",
  },
  // The list's horizontal inset, so the rows line up with the ones above.
  headerGround: {
    paddingHorizontal: theme.spacing[2],
    backgroundColor: theme.colors.surfaceSidebar,
  },
  // The dock's top edge over the list, edge to edge: on the header while no rows are up.
  dockEdge: {
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
  },
  // The rows, with the dock's top edge on them while they are up.
  sheet: {
    paddingHorizontal: theme.spacing[2],
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
    backgroundColor: theme.colors.surfaceSidebar,
  },
}));

// Plain React Native styles on and around the animated node: see docs/mobile-panels.md.
const revealStyles = RNStyleSheet.create({
  // Rows below their place are behind the header, and this hides them.
  clip: {
    overflow: "hidden",
    flexShrink: 1,
    minHeight: 0,
  },
});
