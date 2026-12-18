import { useWorkspaceRowPress } from "../../../modules/paseo-press-feedback";
import {
  SIDEBAR_CONTENT_END_INSET,
  SIDEBAR_ROW_PADDING,
} from "@/components/sidebar/sidebar-metrics";
import { PressHighlight as Pressable } from "@/components/ui/press-highlight";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactElement,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { View, Text } from "react-native";
import type { GestureType } from "react-native-gesture-handler";
import type { CommandCenterWorkspaceAgent } from "@/command-center/results";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { useSidebarSelectedWorkspace } from "@/components/sidebar/sidebar-selected-workspace";
import { type SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import type { StatusBucket } from "@/hooks/sidebar-status-view-model";
import type { SidebarWorkspaceGroup } from "@/components/sidebar/sidebar-labels";
import { SidebarFilterEmptyState } from "@/components/sidebar/empty-states";
import type { HostBadgeModel } from "@/hosts/appearance";
import { isWeb as platformIsWeb, isNative as platformIsNative } from "@/constants/platform";
import { useIsCompactFormFactor } from "@/constants/layout";
import { showsSidebarServiceStatus } from "@/constants/presentation";
import { useRevealsWithoutHover } from "@/hooks/hover-reveal";
import { StyleSheet } from "react-native-unistyles";
import { density, densityIconBox, densityIconProps } from "@/styles/density";
import type { SidebarSurfaceBackdrop } from "@/styles/surface-backdrop";
import { withUnistyles } from "react-native-unistyles";
import CircleAlert from "lucide-react-native/icons/circle-alert";
import CircleCheck from "lucide-react-native/icons/circle-check";
import CircleX from "lucide-react-native/icons/circle-x";
import { useToast } from "@/contexts/toast-context";
import { SidebarListScroll, useSidebarGroupReveal } from "@/components/sidebar/sidebar-list-scroll";
import { useSidebarWorkspaceRename } from "@/workspace-rename";
import { useWorkspaceClipboardActions } from "@/hooks/use-workspace-clipboard-actions";
import { redirectIfArchivingActiveWorkspace } from "@/utils/sidebar-workspace-archive-redirect";
import { useWorkspaceArchive } from "@/workspace/use-workspace-archive";
import type { ShortcutKey } from "@/utils/format-shortcut";
import { useShortcutKeys } from "@/keyboard";
import { useWorkspaceReadState } from "@/hooks/use-workspace-read-state";
import {
  SidebarWorkspaceRowFrame,
  SidebarWorkspaceRowContent,
  resolveTrailingActionVisibility,
  type SidebarWorkspaceTrailingPresentation,
  SidebarWorkspaceTrailingActionBase,
  SidebarWorkspaceTrailingActionOverlay,
  SidebarWorkspaceTrailingActionSlot,
} from "@/components/sidebar/sidebar-workspace-row-content";
import { useOpenKebabMenuVisibility } from "@/components/sidebar/use-open-kebab-menu-visibility";
import { getSidebarRowBackdrop } from "@/components/sidebar/sidebar-row-backdrop";
import { getStatusDotColor } from "@/utils/status-dot-color";
import { selectWorkspaceServiceSummary } from "@/components/sidebar/workspace-meta-row";
import {
  SidebarWorkspaceTrailingContent,
  useSidebarWorkspaceTrailing,
  type SidebarWorkspaceTrailing,
} from "@/components/sidebar/workspace-trailing";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import {
  useIsSidebarWorkspaceRevealHighlighted,
  useSidebarRevealStore,
} from "@/stores/sidebar-reveal-store";
import {
  SidebarRevealHighlightOverlay,
  useMergedSidebarRevealRowRef,
} from "@/components/sidebar/sidebar-reveal-context";
import {
  SidebarWorkspaceContextMenu,
  SidebarWorkspaceMenu,
} from "@/components/sidebar/sidebar-workspace-menu";
import {
  SidebarSectionBody,
  SidebarSectionHeader,
} from "@/components/sidebar/sidebar-section-header";
import { SidebarShowMoreLink } from "@/components/sidebar/sidebar-group-link";
import { SidebarGroupChevron, sidebarGroupStyles } from "@/components/sidebar/sidebar-group-header";
import { WorkspacesSectionHeader } from "@/components/sidebar/workspaces-section-header";
import {
  selectCollapsedRow,
  selectSidebarGroupVisibility,
} from "@/components/sidebar/sidebar-group-visibility";
import { useLimitedSidebarGroup } from "@/components/sidebar/use-limited-sidebar-group";
import {
  registerSidebarVisibleWorkspaceKeysReader,
  useIsSidebarSelectionMode,
  useIsWorkspaceBulkSelected,
  useSidebarSelectionStore,
  useWorkspaceSelectionPress,
} from "@/sidebar-selection";
import type { ToggleSidebarWorkspacePin } from "@/hooks/use-sidebar-workspace-pin";
import { DraggableList, type DraggableRenderItemInfo } from "@/components/draggable-list";
import { PieCircleIcon } from "@/components/icons/pie-circle-icon";
import { WaitingRingIcon } from "@/components/status-ring/waiting";
import type { DraggableListDragHandleProps } from "@/components/draggable-list.types";
import { useLongPressDragInteraction } from "@/components/sidebar/use-long-press-drag-interaction";

// Themed icon wrappers
const mutedGroupIconProps = densityIconProps("sm", (theme) => ({
  color: theme.colors.foregroundMuted,
}));
// One mapping per bucket, resolved through the status-dot producer so a group header and
// the rows under it cannot disagree about what "failed" looks like.
const needsInputGroupIconProps = densityIconProps("sm", (theme) => ({
  color: getStatusDotColor({ theme, bucket: "needs_input" }) ?? undefined,
}));
const failedGroupIconProps = densityIconProps("sm", (theme) => ({
  color: getStatusDotColor({ theme, bucket: "failed" }) ?? undefined,
}));
const attentionGroupIconProps = densityIconProps("sm", (theme) => ({
  color: getStatusDotColor({ theme, bucket: "attention" }) ?? undefined,
}));
const runningGroupIconProps = densityIconProps("sm", (theme) => ({
  color: getStatusDotColor({ theme, bucket: "running" }) ?? undefined,
}));
const waitingGroupIconProps = densityIconProps("sm", (theme) => ({
  color: getStatusDotColor({ theme, bucket: "waiting" }) ?? undefined,
}));

const ThemedCircleAlert = withUnistyles(CircleAlert);
const ThemedCircleCheck = withUnistyles(CircleCheck);
const ThemedWaitingRingIcon = withUnistyles(WaitingRingIcon);
// Half full, like a CI run still going: the agent is mid-way through its work.
const ThemedHalfCircle = withUnistyles(function HalfCircle(props: { size: number; color: string }) {
  return <PieCircleIcon {...props} fraction={0.5} />;
});
const ThemedCircleX = withUnistyles(CircleX);
const EMPTY_SHORTCUT_INDEX = new Map<string, number>();
const EMPTY_MATCHED_AGENTS: ReadonlyMap<string, CommandCenterWorkspaceAgent> = new Map();

function statusWorkspaceKeyExtractor(workspace: SidebarWorkspaceEntry): string {
  return workspace.workspaceKey;
}

interface StatusWorkspaceListProps {
  groups: SidebarWorkspaceGroup[];
  pinnedWorkspaces: SidebarWorkspaceEntry[];
  projectIconByProjectViewKey: ReadonlyMap<string, string | null>;
  shortcutIndexByWorkspaceKey: Map<string, number>;
  showShortcutBadges: boolean;
  onWorkspacePress?: () => void;
  hostBadgeByServerId: ReadonlyMap<string, HostBadgeModel>;
  supportsPinningByServerId: ReadonlyMap<string, boolean>;
  onToggleWorkspacePin: ToggleSidebarWorkspacePin;
  onPinnedWorkspaceReorder: (workspaces: SidebarWorkspaceEntry[], movedKey: string) => void;
  /** Swaps the group list for the label filter's empty state. Never the header above it. */
  sidebarFilterEmpty?: boolean;
  hasActiveSearchQuery?: boolean;
  matchedAgentByWorkspaceKey?: ReadonlyMap<string, CommandCenterWorkspaceAgent>;
  parentGestureRef?: MutableRefObject<GestureType | undefined>;
  dragGestureHostActive?: boolean;
  /** Scrolls ahead of the Pinned section. */
  leading?: ReactNode;
  /** Compact inline filter bar rendered above the Pinned/Workspaces sections inside the scroll. */
  filterBar?: ReactNode;
}

export function SidebarStatusWorkspaceList({
  groups,
  pinnedWorkspaces,
  projectIconByProjectViewKey,
  shortcutIndexByWorkspaceKey,
  showShortcutBadges,
  onWorkspacePress,
  hostBadgeByServerId,
  supportsPinningByServerId,
  onToggleWorkspacePin,
  onPinnedWorkspaceReorder,
  sidebarFilterEmpty = false,
  hasActiveSearchQuery,
  matchedAgentByWorkspaceKey,
  parentGestureRef,
  dragGestureHostActive,
  leading,
  filterBar,
}: StatusWorkspaceListProps) {
  const isSearchActive = Boolean(hasActiveSearchQuery);
  const matchedAgents = matchedAgentByWorkspaceKey ?? EMPTY_MATCHED_AGENTS;
  const { t } = useTranslation();
  const activeWorkspaceSelection = useSidebarSelectedWorkspace();
  const collapsedWorkspaceGroupKeys = useSidebarCollapsedSectionsStore(
    (state) => state.collapsedWorkspaceGroupKeys,
  );
  const pinnedCollapsed = useSidebarCollapsedSectionsStore((state) => state.collapsedPinned);
  const togglePinnedCollapsed = useSidebarCollapsedSectionsStore(
    (state) => state.togglePinnedCollapsed,
  );
  const workspacesCollapsed = useSidebarCollapsedSectionsStore(
    (state) => state.collapsedWorkspaces,
  );
  const [pinnedWorkspacesExpanded, setPinnedWorkspacesExpanded] = useState(false);
  const togglePinnedWorkspacesExpanded = useCallback(
    () => setPinnedWorkspacesExpanded((current) => !current),
    [],
  );
  const [expandedGroupKeys, setExpandedGroupKeys] = useState<ReadonlySet<string>>(() => new Set());
  const toggleGroupWorkspacesExpanded = useCallback((groupKey: string) => {
    setExpandedGroupKeys((current) => {
      const next = new Set(current);
      if (!next.delete(groupKey)) next.add(groupKey);
      return next;
    });
  }, []);
  const effectivePinnedCollapsed = pinnedCollapsed && !isSearchActive;
  const effectiveWorkspacesCollapsed = workspacesCollapsed && !isSearchActive;
  const {
    leadingItem: leadingPinnedWorkspace,
    visibleItems: visiblePinnedWorkspaces,
    canToggle: canTogglePinnedWorkspaces,
    hiddenCount: hiddenPinnedWorkspaceCount,
  } = useLimitedSidebarGroup({
    items: pinnedWorkspaces,
    selection: activeWorkspaceSelection,
    expanded: pinnedWorkspacesExpanded || isSearchActive,
    collapsed: effectivePinnedCollapsed,
  });
  const workspacesPeek = useMemo(
    () =>
      effectiveWorkspacesCollapsed
        ? selectCollapsedRow(
            groups.flatMap((group) => group.rows),
            activeWorkspaceSelection,
          )
        : null,
    [activeWorkspaceSelection, effectiveWorkspacesCollapsed, groups],
  );

  const visibleOrderInputRef = useRef({
    workspacesCollapsed: effectiveWorkspacesCollapsed,
    workspacesPeek,
    leadingPinnedWorkspace,
    visiblePinnedWorkspaces,
    groups,
    collapsedWorkspaceGroupKeys,
    expandedGroupKeys,
    hasActiveSearchQuery: isSearchActive,
    activeWorkspaceSelection,
  });
  visibleOrderInputRef.current = {
    workspacesCollapsed: effectiveWorkspacesCollapsed,
    workspacesPeek,
    leadingPinnedWorkspace,
    visiblePinnedWorkspaces,
    groups,
    collapsedWorkspaceGroupKeys,
    expandedGroupKeys,
    hasActiveSearchQuery: isSearchActive,
    activeWorkspaceSelection,
  };

  useEffect(() => {
    return registerSidebarVisibleWorkspaceKeysReader(() => {
      const current = visibleOrderInputRef.current;
      const keys: string[] = [];
      if (current.leadingPinnedWorkspace) {
        keys.push(current.leadingPinnedWorkspace.workspaceKey);
      }
      for (const item of current.visiblePinnedWorkspaces) {
        keys.push(item.workspaceKey);
      }
      if (current.workspacesPeek) {
        keys.push(current.workspacesPeek.workspaceKey);
        return keys;
      }
      if (current.workspacesCollapsed) return keys;
      for (const group of current.groups) {
        const { leadingItem, visibleItems } = selectSidebarGroupVisibility({
          items: group.rows,
          selection: current.activeWorkspaceSelection,
          expanded: current.hasActiveSearchQuery || current.expandedGroupKeys.has(group.key),
          // A group with no header has nothing to collapse it with.
          collapsed:
            !current.hasActiveSearchQuery &&
            group.leading !== null &&
            current.collapsedWorkspaceGroupKeys.has(group.key),
          policy: STATUS_GROUP_VISIBILITY,
        });
        if (leadingItem) keys.push(leadingItem.workspaceKey);
        for (const item of visibleItems) {
          keys.push(item.workspaceKey);
        }
      }
      return keys;
    });
  }, []);

  const statusShortcutIndex = showShortcutBadges
    ? shortcutIndexByWorkspaceKey
    : EMPTY_SHORTCUT_INDEX;
  const renderPinnedWorkspaceRow = useCallback(
    (
      workspace: SidebarWorkspaceEntry,
      input?: {
        drag?: () => void;
        isDragging?: boolean;
        dragHandleProps?: DraggableListDragHandleProps;
      },
    ) => (
      <StatusWorkspaceRow
        key={workspace.workspaceKey}
        workspace={workspace}
        {...buildStatusRowProjectPresentation({
          workspace,
          projectIconByProjectViewKey,
          hostBadgeByServerId,
        })}
        shortcutNumber={statusShortcutIndex.get(workspace.workspaceKey) ?? null}
        showShortcutBadge={showShortcutBadges}
        canPin={supportsPinningByServerId.get(workspace.serverId) === true}
        onToggleWorkspacePin={onToggleWorkspacePin}
        onWorkspacePress={onWorkspacePress}
        matchedAgent={matchedAgents.get(workspace.workspaceKey) ?? null}
        drag={input?.drag}
        isDragging={input?.isDragging}
        dragHandleProps={input?.dragHandleProps}
      />
    ),
    [
      hostBadgeByServerId,
      matchedAgents,
      onToggleWorkspacePin,
      onWorkspacePress,
      projectIconByProjectViewKey,
      showShortcutBadges,
      statusShortcutIndex,
      supportsPinningByServerId,
    ],
  );
  const renderPinnedWorkspace = useCallback(
    ({
      item: workspace,
      drag,
      isActive,
      dragHandleProps,
    }: DraggableRenderItemInfo<SidebarWorkspaceEntry>) =>
      renderPinnedWorkspaceRow(workspace, {
        drag,
        isDragging: isActive,
        dragHandleProps,
      }),
    [renderPinnedWorkspaceRow],
  );
  const groupList = sidebarFilterEmpty ? (
    <SidebarFilterEmptyState />
  ) : (
    <StatusGroupList
      groups={groups}
      collapsedWorkspaceGroupKeys={collapsedWorkspaceGroupKeys}
      expandedGroupKeys={expandedGroupKeys}
      hasActiveSearchQuery={isSearchActive}
      matchedAgentByWorkspaceKey={matchedAgents}
      onToggleGroupWorkspacesExpanded={toggleGroupWorkspacesExpanded}
      projectIconByProjectViewKey={projectIconByProjectViewKey}
      shortcutIndex={statusShortcutIndex}
      showShortcutBadges={showShortcutBadges}
      onWorkspacePress={onWorkspacePress}
      hostBadgeByServerId={hostBadgeByServerId}
      supportsPinningByServerId={supportsPinningByServerId}
      onToggleWorkspacePin={onToggleWorkspacePin}
    />
  );
  const workspacesPeekBody = workspacesPeek ? (
    <SidebarSectionBody first="row" last="row">
      {renderPinnedWorkspaceRow(workspacesPeek)}
    </SidebarSectionBody>
  ) : null;
  const handleTogglePinnedCollapsed = useCallback(() => {
    if (!isSearchActive) togglePinnedCollapsed();
  }, [isSearchActive, togglePinnedCollapsed]);
  const content = (
    <>
      {filterBar}
      <StatusPinnedSection
        pinnedCount={pinnedWorkspaces.length}
        title={t("sidebar.pinned.title")}
        collapsed={effectivePinnedCollapsed}
        onToggleCollapsed={handleTogglePinnedCollapsed}
        leadingPinnedWorkspace={leadingPinnedWorkspace}
        visiblePinnedWorkspaces={visiblePinnedWorkspaces}
        canTogglePinnedWorkspaces={canTogglePinnedWorkspaces}
        pinnedWorkspacesExpanded={pinnedWorkspacesExpanded}
        hiddenPinnedWorkspaceCount={hiddenPinnedWorkspaceCount}
        onTogglePinnedWorkspacesExpanded={togglePinnedWorkspacesExpanded}
        hasActiveSearchQuery={isSearchActive}
        renderPinnedWorkspaceRow={renderPinnedWorkspaceRow}
        renderPinnedWorkspace={renderPinnedWorkspace}
        onPinnedWorkspaceReorder={onPinnedWorkspaceReorder}
        parentGestureRef={parentGestureRef}
        dragGestureHostActive={dragGestureHostActive}
      />
      <WorkspacesSectionHeader
        ruled={pinnedWorkspaces.length > 0}
        peek={workspacesPeek !== null}
        hasActiveSearchQuery={isSearchActive}
      />
      {effectiveWorkspacesCollapsed ? (
        workspacesPeekBody
      ) : (
        <SidebarSectionBody
          first={sidebarFilterEmpty || !groups[0]?.leading ? "row" : "groupHeader"}
        >
          {groupList}
        </SidebarSectionBody>
      )}
    </>
  );

  const revealRequest = useSidebarRevealStore((state) => state.request);

  useEffect(() => {
    if (!revealRequest || isSearchActive) {
      return;
    }
    const { workspaceKey } = revealRequest;
    const isInPinned = pinnedWorkspaces.some((item) => item.workspaceKey === workspaceKey);
    if (isInPinned && !pinnedWorkspacesExpanded) {
      const visibleInPinned =
        leadingPinnedWorkspace?.workspaceKey === workspaceKey ||
        visiblePinnedWorkspaces.some((item) => item.workspaceKey === workspaceKey);
      if (!visibleInPinned) {
        setPinnedWorkspacesExpanded(true);
        return;
      }
    }
    if (!isInPinned) {
      for (const group of groups) {
        if (!group.rows.some((item) => item.workspaceKey === workspaceKey)) {
          continue;
        }
        if (!expandedGroupKeys.has(group.key)) {
          const { leadingItem, visibleItems } = selectSidebarGroupVisibility({
            items: group.rows,
            selection: activeWorkspaceSelection,
            expanded: false,
            collapsed: false,
            policy: STATUS_GROUP_VISIBILITY,
          });
          const isVisible =
            leadingItem?.workspaceKey === workspaceKey ||
            visibleItems.some((item) => item.workspaceKey === workspaceKey);
          if (!isVisible) {
            setExpandedGroupKeys((current) => {
              const next = new Set(current);
              next.add(group.key);
              return next;
            });
            return;
          }
        }
        break;
      }
    }
  }, [
    isSearchActive,
    activeWorkspaceSelection,
    expandedGroupKeys,
    groups,
    leadingPinnedWorkspace,
    pinnedWorkspaces,
    pinnedWorkspacesExpanded,
    revealRequest,
    visiblePinnedWorkspaces,
  ]);

  return (
    <View style={styles.container}>
      <SidebarListScroll leading={leading} testID="sidebar-status-list-scroll">
        {content}
      </SidebarListScroll>
    </View>
  );
}

function StatusPinnedSection({
  pinnedCount,
  title,
  collapsed,
  onToggleCollapsed,
  leadingPinnedWorkspace,
  visiblePinnedWorkspaces,
  canTogglePinnedWorkspaces,
  pinnedWorkspacesExpanded,
  hiddenPinnedWorkspaceCount,
  onTogglePinnedWorkspacesExpanded,
  hasActiveSearchQuery,
  renderPinnedWorkspaceRow,
  renderPinnedWorkspace,
  onPinnedWorkspaceReorder,
  parentGestureRef,
  dragGestureHostActive,
}: {
  pinnedCount: number;
  title: string;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  leadingPinnedWorkspace: SidebarWorkspaceEntry | null;
  visiblePinnedWorkspaces: SidebarWorkspaceEntry[];
  canTogglePinnedWorkspaces: boolean;
  pinnedWorkspacesExpanded: boolean;
  hiddenPinnedWorkspaceCount: number;
  onTogglePinnedWorkspacesExpanded: () => void;
  hasActiveSearchQuery: boolean;
  renderPinnedWorkspaceRow: (workspace: SidebarWorkspaceEntry) => ReactNode;
  renderPinnedWorkspace: (info: DraggableRenderItemInfo<SidebarWorkspaceEntry>) => ReactElement;
  onPinnedWorkspaceReorder: (workspaces: SidebarWorkspaceEntry[], movedKey: string) => void;
  parentGestureRef?: MutableRefObject<GestureType | undefined>;
  dragGestureHostActive?: boolean;
}) {
  if (pinnedCount === 0) return null;
  const showPinnedShowMore = !hasActiveSearchQuery && canTogglePinnedWorkspaces;
  return (
    <View testID="sidebar-pinned-section">
      <SidebarSectionHeader
        title={title}
        collapsed={collapsed}
        onToggle={onToggleCollapsed}
        ruled={false}
        peek={leadingPinnedWorkspace !== null}
        testID="sidebar-pinned-section-header"
      />
      {collapsed && !leadingPinnedWorkspace ? null : (
        <SidebarSectionBody first="row" last={showPinnedShowMore ? "link" : "row"}>
          {leadingPinnedWorkspace ? renderPinnedWorkspaceRow(leadingPinnedWorkspace) : null}
          {collapsed ? null : (
            <StatusPinnedWorkspaceRows
              hasActiveSearchQuery={hasActiveSearchQuery}
              visiblePinnedWorkspaces={visiblePinnedWorkspaces}
              renderPinnedWorkspaceRow={renderPinnedWorkspaceRow}
              renderPinnedWorkspace={renderPinnedWorkspace}
              onPinnedWorkspaceReorder={onPinnedWorkspaceReorder}
              parentGestureRef={parentGestureRef}
              dragGestureHostActive={dragGestureHostActive}
            />
          )}
          {showPinnedShowMore ? (
            <SidebarShowMoreLink
              expanded={pinnedWorkspacesExpanded}
              hiddenCount={hiddenPinnedWorkspaceCount}
              onPress={onTogglePinnedWorkspacesExpanded}
              testID="sidebar-pinned-show-more"
            />
          ) : null}
        </SidebarSectionBody>
      )}
    </View>
  );
}

function StatusPinnedWorkspaceRows({
  hasActiveSearchQuery,
  visiblePinnedWorkspaces,
  renderPinnedWorkspaceRow,
  renderPinnedWorkspace,
  onPinnedWorkspaceReorder,
  parentGestureRef,
  dragGestureHostActive,
}: {
  hasActiveSearchQuery: boolean;
  visiblePinnedWorkspaces: SidebarWorkspaceEntry[];
  renderPinnedWorkspaceRow: (workspace: SidebarWorkspaceEntry) => ReactNode;
  renderPinnedWorkspace: (info: DraggableRenderItemInfo<SidebarWorkspaceEntry>) => ReactElement;
  onPinnedWorkspaceReorder: (workspaces: SidebarWorkspaceEntry[], movedKey: string) => void;
  parentGestureRef?: MutableRefObject<GestureType | undefined>;
  dragGestureHostActive?: boolean;
}) {
  const revealNeedsRow = useSidebarRevealStore(
    (state) =>
      platformIsNative &&
      visiblePinnedWorkspaces.some((row) => row.workspaceKey === state.request?.workspaceKey),
  );
  if (hasActiveSearchQuery) {
    return (
      <View testID="sidebar-pinned-list">
        {visiblePinnedWorkspaces.map((workspace) => renderPinnedWorkspaceRow(workspace))}
      </View>
    );
  }
  return (
    <DraggableList
      testID="sidebar-pinned-list"
      data={visiblePinnedWorkspaces}
      renderOffscreenRows={revealNeedsRow}
      keyExtractor={statusWorkspaceKeyExtractor}
      renderItem={renderPinnedWorkspace}
      onDragEnd={onPinnedWorkspaceReorder}
      scrollEnabled={false}
      useDragHandle
      nestable={platformIsNative}
      simultaneousGestureRef={parentGestureRef}
      gestureHostPresented={dragGestureHostActive}
    />
  );
}

function StatusGroupList({
  groups,
  collapsedWorkspaceGroupKeys,
  expandedGroupKeys,
  hasActiveSearchQuery,
  matchedAgentByWorkspaceKey,
  onToggleGroupWorkspacesExpanded,
  projectIconByProjectViewKey,
  shortcutIndex,
  showShortcutBadges,
  onWorkspacePress,
  hostBadgeByServerId,
  supportsPinningByServerId,
  onToggleWorkspacePin,
}: {
  groups: SidebarWorkspaceGroup[];
  collapsedWorkspaceGroupKeys: ReadonlySet<string>;
  expandedGroupKeys: ReadonlySet<string>;
  hasActiveSearchQuery: boolean;
  matchedAgentByWorkspaceKey: ReadonlyMap<string, CommandCenterWorkspaceAgent>;
  onToggleGroupWorkspacesExpanded: (groupKey: string) => void;
  projectIconByProjectViewKey: ReadonlyMap<string, string | null>;
  shortcutIndex: Map<string, number>;
  showShortcutBadges: boolean;
  onWorkspacePress?: () => void;
  hostBadgeByServerId: ReadonlyMap<string, HostBadgeModel>;
  supportsPinningByServerId: ReadonlyMap<string, boolean>;
  onToggleWorkspacePin: ToggleSidebarWorkspacePin;
}) {
  return (
    <>
      {groups.map((group) => (
        <StatusGroupRows
          key={group.key}
          group={group}
          collapsed={!hasActiveSearchQuery && collapsedWorkspaceGroupKeys.has(group.key)}
          workspacesExpanded={hasActiveSearchQuery || expandedGroupKeys.has(group.key)}
          hasActiveSearchQuery={hasActiveSearchQuery}
          matchedAgentByWorkspaceKey={matchedAgentByWorkspaceKey}
          onToggleWorkspacesExpanded={onToggleGroupWorkspacesExpanded}
          projectIconByProjectViewKey={projectIconByProjectViewKey}
          shortcutIndex={shortcutIndex}
          showShortcutBadges={showShortcutBadges}
          onWorkspacePress={onWorkspacePress}
          hostBadgeByServerId={hostBadgeByServerId}
          supportsPinningByServerId={supportsPinningByServerId}
          onToggleWorkspacePin={onToggleWorkspacePin}
        />
      ))}
    </>
  );
}

const STATUS_GROUP_VISIBILITY = {
  kind: "workspaces" as const,
  getStatusBucket: (workspace: SidebarWorkspaceEntry) => workspace.statusBucket,
};

function StatusGroupRows({
  group,
  collapsed: collapsedByHeader,
  workspacesExpanded,
  hasActiveSearchQuery,
  matchedAgentByWorkspaceKey,
  onToggleWorkspacesExpanded,
  projectIconByProjectViewKey,
  shortcutIndex,
  showShortcutBadges,
  onWorkspacePress,
  hostBadgeByServerId,
  supportsPinningByServerId,
  onToggleWorkspacePin,
}: {
  group: SidebarWorkspaceGroup;
  collapsed: boolean;
  workspacesExpanded: boolean;
  hasActiveSearchQuery: boolean;
  matchedAgentByWorkspaceKey: ReadonlyMap<string, CommandCenterWorkspaceAgent>;
  onToggleWorkspacesExpanded: (groupKey: string) => void;
  projectIconByProjectViewKey: ReadonlyMap<string, string | null>;
  shortcutIndex: Map<string, number>;
  showShortcutBadges: boolean;
  onWorkspacePress?: () => void;
  hostBadgeByServerId: ReadonlyMap<string, HostBadgeModel>;
  supportsPinningByServerId: ReadonlyMap<string, boolean>;
  onToggleWorkspacePin: ToggleSidebarWorkspacePin;
}) {
  const activeWorkspaceSelection = useSidebarSelectedWorkspace();
  // A group with no header has nothing to collapse it with.
  const hasHeader = group.leading !== null;
  const collapsed = hasHeader && collapsedByHeader;
  const groupReveal = useSidebarGroupReveal();
  const toggleWorkspacesExpanded = useCallback(
    () => onToggleWorkspacesExpanded(group.key),
    [group.key, onToggleWorkspacesExpanded],
  );
  const {
    leadingItem: leadingWorkspace,
    visibleItems: visibleWorkspaces,
    canToggle: canToggleWorkspaces,
    hiddenCount: hiddenWorkspaceCount,
  } = useLimitedSidebarGroup({
    items: group.rows,
    selection: activeWorkspaceSelection,
    expanded: workspacesExpanded,
    collapsed,
    policy: STATUS_GROUP_VISIBILITY,
  });

  function renderWorkspaceRow(workspace: SidebarWorkspaceEntry) {
    return (
      <StatusWorkspaceRow
        key={workspace.workspaceKey}
        workspace={workspace}
        {...buildStatusRowProjectPresentation({
          workspace,
          projectIconByProjectViewKey,
          hostBadgeByServerId,
        })}
        shortcutNumber={shortcutIndex.get(workspace.workspaceKey) ?? null}
        showShortcutBadge={showShortcutBadges}
        canPin={supportsPinningByServerId.get(workspace.serverId) === true}
        onToggleWorkspacePin={onToggleWorkspacePin}
        onWorkspacePress={onWorkspacePress}
        matchedAgent={matchedAgentByWorkspaceKey.get(workspace.workspaceKey) ?? null}
      />
    );
  }

  return (
    <View
      ref={groupReveal.ref}
      onLayout={groupReveal.onLayout}
      collapsable={false}
      style={sidebarGroupStyles.block}
    >
      {group.leading ? (
        <StatusGroupHeader
          group={group}
          leading={group.leading}
          collapsed={collapsed}
          hasActiveSearchQuery={hasActiveSearchQuery}
          onExpand={groupReveal.expanding}
        />
      ) : null}
      {!collapsed || leadingWorkspace ? (
        <View
          style={styles.statusWorkspaceListContainer}
          testID={`sidebar-status-group-rows-${group.key}`}
        >
          {leadingWorkspace ? renderWorkspaceRow(leadingWorkspace) : null}
          {visibleWorkspaces.map(renderWorkspaceRow)}
          {!hasActiveSearchQuery && canToggleWorkspaces ? (
            <SidebarShowMoreLink
              expanded={workspacesExpanded}
              hiddenCount={hiddenWorkspaceCount}
              onPress={toggleWorkspacesExpanded}
              testID={`sidebar-status-group-show-more-${group.key}`}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

interface StatusRowProjectPresentation {
  hostBadge: HostBadgeModel | null;
  projectName: string;
  projectIconDataUri: string | null;
}

function buildStatusRowProjectPresentation({
  workspace,
  projectIconByProjectViewKey,
  hostBadgeByServerId,
}: {
  workspace: SidebarWorkspaceEntry;
  projectIconByProjectViewKey: ReadonlyMap<string, string | null>;
  hostBadgeByServerId: ReadonlyMap<string, HostBadgeModel>;
}): StatusRowProjectPresentation {
  return {
    hostBadge: hostBadgeByServerId.get(workspace.serverId) ?? null,
    projectName: workspace.projectName,
    projectIconDataUri: projectIconByProjectViewKey.get(workspace.projectViewKey) ?? null,
  };
}

function StatusGroupHeader({
  group,
  leading,
  collapsed,
  hasActiveSearchQuery = false,
  onExpand,
}: {
  group: SidebarWorkspaceGroup;
  leading: NonNullable<SidebarWorkspaceGroup["leading"]>;
  collapsed: boolean;
  hasActiveSearchQuery?: boolean;
  onExpand: () => void;
}) {
  const { t } = useTranslation();
  const [isHovered, setIsHovered] = useState(false);
  const toggleWorkspaceGroupCollapsed = useSidebarCollapsedSectionsStore(
    (state) => state.toggleWorkspaceGroupCollapsed,
  );
  const handlePress = useCallback(() => {
    if (hasActiveSearchQuery) return;
    if (collapsed) onExpand();
    toggleWorkspaceGroupCollapsed(group.key);
  }, [collapsed, group.key, hasActiveSearchQuery, onExpand, toggleWorkspaceGroupCollapsed]);
  const handleHoverIn = useCallback(() => setIsHovered(true), []);
  const handleHoverOut = useCallback(() => setIsHovered(false), []);
  const rowStyle = useMemo(
    () => [sidebarGroupStyles.header, isHovered && sidebarGroupStyles.headerHovered],
    [isHovered],
  );
  const accessibilityState = useMemo(() => ({ expanded: !collapsed }), [collapsed]);

  return (
    <View onPointerEnter={handleHoverIn} onPointerLeave={handleHoverOut}>
      <Pressable
        accessibilityRole={platformIsWeb ? undefined : "button"}
        accessibilityLabel={t("sidebar.statusGroupAccessibility", { label: group.label })}
        accessibilityState={accessibilityState}
        aria-expanded={!collapsed}
        style={rowStyle}
        highlightStyle={sidebarGroupStyles.headerPressed}
        onPress={handlePress}
        testID={`sidebar-status-group-${group.key}`}
      >
        <View style={styles.statusGroupLeadingVisualSlot}>
          <StatusGroupIcon bucket={leading.bucket} />
        </View>
        <Text style={sidebarGroupStyles.name} numberOfLines={1}>
          {group.label}
        </Text>
        <SidebarGroupChevron collapsed={collapsed} />
      </Pressable>
    </View>
  );
}

function StatusGroupIcon({ bucket }: { bucket: StatusBucket }) {
  switch (bucket) {
    case "needs_input":
      return <ThemedCircleAlert uniProps={needsInputGroupIconProps} />;
    case "failed":
      return <ThemedCircleX uniProps={failedGroupIconProps} />;
    case "attention":
      return <ThemedCircleCheck uniProps={attentionGroupIconProps} />;
    case "running":
      return <ThemedHalfCircle uniProps={runningGroupIconProps} />;
    case "waiting":
      // The ring a waiting row draws, at the header's icon size and the same stroke.
      return <ThemedWaitingRingIcon uniProps={waitingGroupIconProps} />;
    case "done":
      return <ThemedCircleCheck uniProps={mutedGroupIconProps} />;
  }
}

const StatusWorkspaceRow = memo(function StatusWorkspaceRow({
  workspace,
  hostBadge,
  projectName,
  projectIconDataUri,
  shortcutNumber,
  showShortcutBadge,
  canPin,
  onToggleWorkspacePin,
  matchedAgent = null,
  reserveIdleStatusIndicatorSpace = true,
  drag,
  isDragging = false,
  dragHandleProps,
}: {
  workspace: SidebarWorkspaceEntry;
  hostBadge: HostBadgeModel | null;
  projectName: string;
  projectIconDataUri: string | null;
  shortcutNumber: number | null;
  showShortcutBadge: boolean;
  canPin: boolean;
  onToggleWorkspacePin: ToggleSidebarWorkspacePin;
  matchedAgent?: CommandCenterWorkspaceAgent | null;
  reserveIdleStatusIndicatorSpace?: boolean;
  onWorkspacePress?: () => void;
  drag?: () => void;
  isDragging?: boolean;
  dragHandleProps?: DraggableListDragHandleProps;
}) {
  const activeWorkspaceSelection = useSidebarSelectedWorkspace();
  const selected =
    activeWorkspaceSelection?.serverId === workspace.serverId &&
    activeWorkspaceSelection?.workspaceId === workspace.workspaceId;

  const handlePress = useCallback(() => {
    if (!workspace.serverId) return;
    if (matchedAgent) {
      navigateToAgent({ serverId: workspace.serverId, agentId: matchedAgent.id });
      return;
    }
    navigateToWorkspace({ serverId: workspace.serverId, workspaceId: workspace.workspaceId });
  }, [matchedAgent, workspace.serverId, workspace.workspaceId]);

  return (
    <StatusWorkspaceRowWithMenu
      workspace={workspace}
      hostBadge={hostBadge}
      projectName={projectName}
      projectIconDataUri={projectIconDataUri}
      selected={selected}
      shortcutNumber={shortcutNumber}
      showShortcutBadge={showShortcutBadge}
      canPin={canPin}
      onToggleWorkspacePin={onToggleWorkspacePin}
      matchedAgent={matchedAgent}
      reserveIdleStatusIndicatorSpace={reserveIdleStatusIndicatorSpace}
      onPress={handlePress}
      drag={drag}
      isDragging={isDragging}
      dragHandleProps={dragHandleProps}
    />
  );
});

function StatusWorkspaceRowWithMenu({
  workspace,
  hostBadge,
  projectName,
  projectIconDataUri,
  selected,
  shortcutNumber,
  showShortcutBadge,
  canPin,
  onToggleWorkspacePin,
  matchedAgent = null,
  reserveIdleStatusIndicatorSpace = true,
  onPress,
  drag,
  isDragging = false,
  dragHandleProps,
}: {
  workspace: SidebarWorkspaceEntry;
  hostBadge: HostBadgeModel | null;
  projectName: string;
  projectIconDataUri: string | null;
  selected: boolean;
  shortcutNumber: number | null;
  showShortcutBadge: boolean;
  canPin: boolean;
  onToggleWorkspacePin: ToggleSidebarWorkspacePin;
  matchedAgent?: CommandCenterWorkspaceAgent | null;
  reserveIdleStatusIndicatorSpace?: boolean;
  onPress: () => void;
  drag?: () => void;
  isDragging?: boolean;
  dragHandleProps?: DraggableListDragHandleProps;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const [isHidingWorkspace, setIsHidingWorkspace] = useState(false);
  const rename = useSidebarWorkspaceRename(workspace);

  const redirectAfterArchive = useCallback(() => {
    redirectIfArchivingActiveWorkspace({
      serverId: workspace.serverId,
      workspaceId: workspace.workspaceId,
      activeWorkspaceSelection: selected
        ? { serverId: workspace.serverId, workspaceId: workspace.workspaceId }
        : null,
    });
  }, [selected, workspace]);

  const archiveController = useWorkspaceArchive({
    serverId: workspace.serverId,
    workspaceId: workspace.workspaceId,
    workspaceKind: workspace.workspaceKind,
    workspaceDirectory: workspace.workspaceDirectory,
    name: workspace.name,
    diffStat: workspace.diffStat,
    onArchiveStarted: redirectAfterArchive,
    onSetHiding: setIsHidingWorkspace,
  });
  const isArchiving =
    workspace.archivingAt !== null || isHidingWorkspace || archiveController.isConfirming;
  const showArchiveIndicator =
    workspace.archivingAt !== null || archiveController.isShowingArchiveIndicator;

  const handleArchive = useCallback(() => {
    if (isArchiving) return;
    archiveController.archive();
  }, [archiveController, isArchiving]);

  const handleSelectWorkspace = useCallback(() => {
    useSidebarSelectionStore.getState().enter(workspace.workspaceKey);
  }, [workspace.workspaceKey]);

  const clipboard = useWorkspaceClipboardActions();
  const handleCopyPath = useCallback(() => {
    clipboard.copyPath(workspace);
  }, [clipboard, workspace]);

  const handleCopyBranchName = useCallback(() => {
    clipboard.copyBranchName(workspace);
  }, [clipboard, workspace]);

  const isPinned = workspace.pinnedAt != null;
  const handleTogglePin = useCallback(() => {
    onToggleWorkspacePin(workspace);
  }, [onToggleWorkspacePin, workspace]);
  const onTogglePin = canPin ? handleTogglePin : undefined;

  const archiveShortcutKeys = useShortcutKeys("paseo/workspace.archive");
  const { hasClearableAttention, canMarkUnread, clearAttention, markUnread } =
    useWorkspaceReadState({
      serverId: workspace.serverId,
      workspaceId: workspace.workspaceId,
      statusBucket: workspace.statusBucket,
    });
  const handleMarkAsRead = useCallback(() => {
    void clearAttention().catch((error) => {
      toast.error(error instanceof Error ? error.message : "Failed to mark workspace as read");
    });
  }, [clearAttention, toast]);
  const handleMarkAsUnread = useCallback(() => {
    void markUnread().catch((error) => {
      toast.error(error instanceof Error ? error.message : "Failed to mark workspace as unread");
    });
  }, [markUnread, toast]);

  return (
    <>
      <StatusWorkspaceRowInner
        workspace={workspace}
        hostBadge={hostBadge}
        projectName={projectName}
        projectIconDataUri={projectIconDataUri}
        selected={selected}
        shortcutNumber={shortcutNumber}
        showShortcutBadge={showShortcutBadge}
        onPress={onPress}
        isArchiving={isArchiving}
        showArchiveIndicator={showArchiveIndicator}
        archiveLabel={t("sidebar.workspace.actions.archive")}
        archiveStatus={showArchiveIndicator ? "pending" : "idle"}
        archivePendingLabel={t("sidebar.workspace.actions.archiving")}
        onSelectWorkspace={handleSelectWorkspace}
        onArchive={handleArchive}
        onCopyBranchName={workspace.projectKind === "git" ? handleCopyBranchName : undefined}
        onCopyPath={handleCopyPath}
        onRename={rename.begin}
        titleEditor={rename.titleEditor}
        onMarkAsRead={hasClearableAttention ? handleMarkAsRead : undefined}
        onMarkAsUnread={canMarkUnread ? handleMarkAsUnread : undefined}
        archiveShortcutKeys={selected ? archiveShortcutKeys : null}
        isPinned={isPinned}
        onTogglePin={onTogglePin}
        matchedAgent={matchedAgent}
        reserveIdleStatusIndicatorSpace={reserveIdleStatusIndicatorSpace}
        drag={drag}
        isDragging={isDragging}
        dragHandleProps={dragHandleProps}
      />
      {rename.modal}
    </>
  );
}

interface StatusWorkspaceRowInnerProps {
  workspace: SidebarWorkspaceEntry;
  hostBadge: HostBadgeModel | null;
  projectName: string;
  projectIconDataUri: string | null;
  selected: boolean;
  shortcutNumber: number | null;
  showShortcutBadge: boolean;
  onPress: () => void;
  isArchiving: boolean;
  showArchiveIndicator: boolean;
  archiveLabel?: string;
  archiveStatus?: "idle" | "pending" | "success";
  archivePendingLabel?: string;
  onSelectWorkspace?: () => void;
  onArchive?: () => void;
  onCopyBranchName?: () => void;
  onCopyPath?: () => void;
  onRename?: () => void;
  /** Present while the row is renamed in place: the row stops pressing, dragging and hovering. */
  titleEditor?: ReactNode;
  onMarkAsRead?: () => void;
  onMarkAsUnread?: () => void;
  archiveShortcutKeys?: ShortcutKey[][] | null;
  isPinned?: boolean;
  onTogglePin?: () => void;
  matchedAgent?: CommandCenterWorkspaceAgent | null;
  reserveIdleStatusIndicatorSpace?: boolean;
  drag?: () => void;
  isDragging?: boolean;
  dragHandleProps?: DraggableListDragHandleProps;
}

function StatusWorkspaceRowInner(props: StatusWorkspaceRowInnerProps) {
  if (props.drag) {
    return <DraggableStatusWorkspaceRowInner {...props} drag={props.drag} />;
  }
  return <StatusWorkspaceRowInnerContent {...props} />;
}

function DraggableStatusWorkspaceRowInner(
  props: StatusWorkspaceRowInnerProps & { drag: () => void },
) {
  const dragInteraction = useLongPressDragInteraction({
    drag: props.drag,
    menuController: null,
  });
  return <StatusWorkspaceRowInnerContent {...props} dragInteraction={dragInteraction} />;
}

function StatusWorkspaceRowInnerContent({
  workspace,
  hostBadge,
  projectName,
  projectIconDataUri,
  selected,
  shortcutNumber,
  showShortcutBadge,
  onPress,
  isArchiving,
  showArchiveIndicator,
  archiveLabel,
  archiveStatus = "idle",
  archivePendingLabel,
  onSelectWorkspace,
  onArchive,
  onCopyBranchName,
  onCopyPath,
  onRename,
  titleEditor = null,
  onMarkAsRead,
  onMarkAsUnread,
  archiveShortcutKeys,
  isPinned,
  onTogglePin,
  matchedAgent = null,
  reserveIdleStatusIndicatorSpace = true,
  isDragging = false,
  dragHandleProps,
  dragInteraction,
}: StatusWorkspaceRowInnerProps & {
  dragInteraction?: ReturnType<typeof useLongPressDragInteraction>;
}) {
  const isTouchPlatform = useRevealsWithoutHover();
  // Service status is row metadata, not a hover control: it follows the layout, not the pointer.
  const isCompact = useIsCompactFormFactor();
  const showsServiceStatus = showsSidebarServiceStatus && !isCompact;
  const [isHighlighted, setIsHighlighted] = useState(false);
  const isSelectionMode = useIsSidebarSelectionMode();
  const isBulkSelected = useIsWorkspaceBulkSelected(workspace.workspaceKey);
  const trailing = useSidebarWorkspaceTrailing();
  const {
    role: _dragRole,
    tabIndex: _dragTabIndex,
    "aria-roledescription": _dragRoleDescription,
    ...dragAttributes
  } = dragHandleProps?.attributes ?? {};

  const serviceSummary = showsServiceStatus
    ? selectWorkspaceServiceSummary(workspace.scripts)
    : null;

  const rowSelected = isSelectionMode ? isBulkSelected : selected;
  const accessibilityState = useMemo(
    () => (isSelectionMode ? { checked: isBulkSelected } : { selected }),
    [isSelectionMode, isBulkSelected, selected],
  );
  const isEditingTitle = titleEditor !== null;
  const disableDrag = isEditingTitle || isSelectionMode;
  const isRevealHighlighted = useIsSidebarWorkspaceRevealHighlighted(workspace.workspaceKey);
  const mergedRowRef = useMergedSidebarRevealRowRef(
    workspace.workspaceKey,
    dragHandleProps?.setActivatorNodeRef,
  );
  const didLongPressRef = dragInteraction?.didLongPressRef;
  const startDragPress = dragInteraction?.handlePressIn;
  const moveDragPress = dragInteraction?.handleTouchMove;
  const endDragPress = dragInteraction?.handlePressOut;
  const {
    onPress: handleNavigatePress,
    onPressIn: handleNavigatePressIn,
    delayPressIn,
    feedback,
  } = useWorkspaceRowPress({
    didLongPressRef,
    onPress,
    selected,
  });

  const { onPress: handleRowPress, onPressIn: handleRowPressIn } = useWorkspaceSelectionPress({
    workspaceKey: workspace.workspaceKey,
    onNavigate: handleNavigatePress,
    onNavigatePressIn: handleNavigatePressIn,
    onPressIn: startDragPress,
  });

  return (
    <SidebarWorkspaceRowFrame
      workspace={workspace}
      isDragging={isDragging}
      isEditingTitle={isEditingTitle}
      isSelectionMode={isSelectionMode}
      showArchiveIndicator={showArchiveIndicator}
    >
      {({ isHovered, contextMenuOpen, onContextMenuOpenChange, hoverHandlers }) => {
        const showShortcut = showShortcutBadge && shortcutNumber !== null;
        const {
          trailingPresentation,
          showKebab: showKebabInSlot,
          showArchiveButton,
          showArchivingSpinner,
          showScrim,
          renderSlot,
          reserveSlotWidth,
        } = resolveTrailingActionVisibility({
          workspace,
          trailing,
          hasArchiveAction: Boolean(onArchive),
          isHovered,
          isTouchPlatform,
          showShortcut,
          isSelectionMode,
          showArchiveIndicator,
        });
        const workspaceRowStyle = getStatusWorkspaceRowStyle({
          selected: rowSelected,
          isHovered,
          isDragging,
        });
        const backdrop = getSidebarRowBackdrop({
          isDragging,
          isHighlighted,
          selected: rowSelected,
          isHovered,
        });
        return (
          <View
            {...dragAttributes}
            {...(disableDrag ? null : dragHandleProps?.listeners)}
            ref={mergedRowRef}
            collapsable={false}
            style={styles.workspaceRowContainer}
            {...hoverHandlers}
          >
            <SidebarWorkspaceContextMenu
              contextMenuOpen={contextMenuOpen}
              onContextMenuOpenChange={onContextMenuOpenChange}
              workspace={workspace}
              leadingProjectName={projectName}
              hostBadgeLabel={hostBadge?.label}
              serviceSummary={serviceSummary}
              workspaceKey={workspace.workspaceKey}
              onCopyPath={onCopyPath}
              onCopyBranchName={onCopyBranchName}
              onRename={onRename}
              onMarkAsRead={onMarkAsRead}
              onMarkAsUnread={onMarkAsUnread}
              onSelectWorkspace={onSelectWorkspace}
              onArchive={onArchive}
              archiveLabel={archiveLabel}
              archiveStatus={archiveStatus}
              archivePendingLabel={archivePendingLabel}
              archiveShortcutKeys={archiveShortcutKeys}
              isPinned={isPinned}
              onTogglePin={onTogglePin}
              openInFileManagerPath={workspace.workspaceDirectory}
              disabled={isArchiving}
              enabled={!isEditingTitle && !isSelectionMode}
              aria-selected={isSelectionMode ? undefined : selected}
              aria-checked={isSelectionMode ? isBulkSelected : undefined}
              accessibilityRole={isSelectionMode ? "checkbox" : "button"}
              accessibilityState={accessibilityState}
              style={workspaceRowStyle}
              highlightStyle={isEditingTitle ? undefined : styles.workspaceRowPressed}
              onHighlightChange={setIsHighlighted}
              delayPressIn={delayPressIn}
              onPressIn={isEditingTitle ? undefined : handleRowPressIn}
              onTouchMove={disableDrag ? undefined : moveDragPress}
              onPressOut={disableDrag ? undefined : endDragPress}
              onPress={isEditingTitle ? undefined : handleRowPress}
              testID={`sidebar-workspace-row-${workspace.workspaceKey}`}
            >
              <SidebarWorkspaceRowContent
                workspace={workspace}
                hostBadge={hostBadge}
                leadingProjectName={projectName}
                leadingProjectIconDataUri={projectIconDataUri}
                serviceSummary={serviceSummary}
                backdrop={backdrop}
                isHovered={isHovered}
                isLoading={false}
                showArchiveIndicator={showArchiveIndicator}
                matchedAgent={matchedAgent}
                isSelectionMode={isSelectionMode}
                isBulkSelected={isBulkSelected}
                shortcutNumber={shortcutNumber}
                showShortcutBadge={showShortcutBadge}
                reserveIdleStatusIndicatorSpace={reserveIdleStatusIndicatorSpace}
                titleEditor={titleEditor}
              >
                {renderSlot ? (
                  <StatusWorkspaceActionSlot
                    workspace={workspace}
                    backdrop={backdrop}
                    trailing={trailing}
                    trailingPresentation={trailingPresentation}
                    showKebab={showKebabInSlot}
                    showArchiveButton={showArchiveButton}
                    showArchivingSpinner={showArchivingSpinner}
                    showScrim={showScrim}
                    reserveSlotWidth={reserveSlotWidth}
                    isPinned={isPinned}
                    onTogglePin={onTogglePin}
                    onCopyPath={onCopyPath}
                    onCopyBranchName={onCopyBranchName}
                    onRename={onRename}
                    onMarkAsRead={onMarkAsRead}
                    onMarkAsUnread={onMarkAsUnread}
                    onSelectWorkspace={onSelectWorkspace}
                    onArchive={onArchive}
                    archiveLabel={archiveLabel}
                    archiveStatus={archiveStatus}
                    archivePendingLabel={archivePendingLabel}
                    archiveShortcutKeys={archiveShortcutKeys}
                  />
                ) : null}
              </SidebarWorkspaceRowContent>
              {feedback}
            </SidebarWorkspaceContextMenu>
            {isRevealHighlighted ? (
              <SidebarRevealHighlightOverlay workspaceKey={workspace.workspaceKey} />
            ) : null}
          </View>
        );
      }}
    </SidebarWorkspaceRowFrame>
  );
}

function StatusWorkspaceActionSlot({
  workspace,
  backdrop,
  trailing,
  trailingPresentation,
  showKebab,
  showArchiveButton,
  showArchivingSpinner,
  showScrim,
  reserveSlotWidth,
  isPinned,
  onTogglePin,
  onCopyPath,
  onCopyBranchName,
  onRename,
  onMarkAsRead,
  onMarkAsUnread,
  onSelectWorkspace,
  onArchive,
  archiveLabel,
  archiveStatus,
  archivePendingLabel,
  archiveShortcutKeys,
}: {
  workspace: SidebarWorkspaceEntry;
  backdrop: SidebarSurfaceBackdrop;
  trailing: SidebarWorkspaceTrailing;
  trailingPresentation: SidebarWorkspaceTrailingPresentation;
  showKebab: boolean;
  showArchiveButton: boolean;
  showArchivingSpinner: boolean;
  showScrim: boolean;
  reserveSlotWidth: boolean;
  isPinned?: boolean;
  onTogglePin?: () => void;
  onCopyPath?: () => void;
  onCopyBranchName?: () => void;
  onRename?: () => void;
  onMarkAsRead?: () => void;
  onMarkAsUnread?: () => void;
  onSelectWorkspace?: () => void;
  onArchive?: () => void;
  archiveLabel?: string;
  archiveStatus?: "idle" | "pending" | "success";
  archivePendingLabel?: string;
  archiveShortcutKeys?: ShortcutKey[][] | null;
}) {
  const kebab = useOpenKebabMenuVisibility(showKebab);
  return (
    <SidebarWorkspaceTrailingActionSlot reserveWidth={reserveSlotWidth}>
      <SidebarWorkspaceTrailingActionBase presentation={trailingPresentation}>
        <SidebarWorkspaceTrailingContent
          workspace={workspace}
          trailing={trailing}
          backdrop={backdrop}
        />
      </SidebarWorkspaceTrailingActionBase>
      <SidebarWorkspaceTrailingActionOverlay
        visible={kebab.showKebab}
        scrimBackdrop={showScrim ? backdrop : undefined}
        workspaceKey={workspace.workspaceKey}
        onArchiveButtonPress={showArchiveButton ? onArchive : undefined}
        showArchiveIndicator={showArchivingSpinner}
      >
        {kebab.showKebab && onArchive ? (
          <SidebarWorkspaceMenu
            {...kebab.menuProps}
            workspaceKey={workspace.workspaceKey}
            serverId={workspace.serverId}
            workspaceId={workspace.workspaceId}
            workspaceLabels={workspace.labels}
            onCopyPath={onCopyPath}
            onCopyBranchName={onCopyBranchName}
            onRename={onRename}
            onMarkAsRead={onMarkAsRead}
            onMarkAsUnread={onMarkAsUnread}
            onSelectWorkspace={onSelectWorkspace}
            onArchive={onArchive}
            archiveLabel={archiveLabel}
            archiveStatus={archiveStatus}
            archivePendingLabel={archivePendingLabel}
            archiveShortcutKeys={archiveShortcutKeys}
            isPinned={isPinned}
            onTogglePin={onTogglePin}
          />
        ) : null}
      </SidebarWorkspaceTrailingActionOverlay>
    </SidebarWorkspaceTrailingActionSlot>
  );
}

function getStatusWorkspaceRowStyle({
  selected,
  isHovered,
  isDragging,
}: {
  selected: boolean;
  isHovered: boolean;
  isDragging: boolean;
}) {
  return [
    styles.workspaceRow,
    isHovered && styles.workspaceRowHovered,
    selected && styles.sidebarRowSelected,
    isDragging && styles.workspaceRowDragging,
  ];
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
  },
  statusWorkspaceListContainer: {},
  statusGroupLeadingVisualSlot: {
    position: "relative",
    width: densityIconBox("md"),
    height: densityIconBox("md"),
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  workspaceRowContainer: {
    position: "relative",
  },
  workspaceRow: {
    minHeight: density.rowHeight,
    marginBottom: theme.spacing[0.5],
    paddingVertical: SIDEBAR_ROW_PADDING,
    paddingLeft: theme.spacing[2],
    paddingRight: SIDEBAR_CONTENT_END_INSET,
    borderRadius: theme.borderRadius.lg,
    flexDirection: "column",
    alignItems: "stretch",
    // Centred like the project list's rows, so a touch row's title sits where theirs does.
    justifyContent: "center",
    gap: theme.spacing[1],
    userSelect: "none",
  },
  workspaceRowHovered: {
    backgroundColor: theme.colors.surfaceSidebarHover,
  },
  workspaceRowPressed: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
  },
  workspaceRowDragging: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
    borderWidth: 1,
    borderColor: theme.colors.border,
    transform: [{ scale: 1.02 }],
    zIndex: 3,
    ...theme.shadow.md,
  },
  sidebarRowSelected: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
  },
}));
