import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import type { GestureType } from "react-native-gesture-handler";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import CircleAlert from "lucide-react-native/icons/circle-alert";
import CircleCheck from "lucide-react-native/icons/circle-check";
import CircleX from "lucide-react-native/icons/circle-x";
import { DraggableList, type DraggableRenderItemInfo } from "@/components/draggable-list";
import type { DraggableListDragHandleProps } from "@/components/draggable-list.types";
import { PieCircleIcon } from "@/components/icons/pie-circle-icon";
import { SidebarFilterEmptyState } from "@/components/sidebar/empty-states";
import { SidebarGroupChevron, sidebarGroupStyles } from "@/components/sidebar/sidebar-group-header";
import { SidebarShowMoreLink } from "@/components/sidebar/sidebar-group-link";
import {
  selectCollapsedRow,
  selectSidebarGroupVisibility,
} from "@/components/sidebar/sidebar-group-visibility";
import type { SidebarWorkspaceGroup } from "@/components/sidebar/sidebar-labels";
import { SidebarListScroll, useSidebarGroupReveal } from "@/components/sidebar/sidebar-list-scroll";
import {
  SidebarSectionBody,
  SidebarSectionHeader,
} from "@/components/sidebar/sidebar-section-header";
import { SidebarWorkspaceRow } from "@/components/sidebar/sidebar-workspace-row";
import { useLimitedSidebarGroup } from "@/components/sidebar/use-limited-sidebar-group";
import { WorkspacesSectionHeader } from "@/components/sidebar/workspaces-section-header";
import { WaitingRingIcon } from "@/components/status-ring/waiting";
import { PressHighlight as Pressable } from "@/components/ui/press-highlight";
import { isNative as platformIsNative, isWeb as platformIsWeb } from "@/constants/platform";
import type { StatusBucket } from "@/hooks/sidebar-status-view-model";
import type { ToggleSidebarWorkspacePin } from "@/hooks/use-sidebar-workspace-pin";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import type { HostBadgeModel } from "@/hosts/appearance";
import { projectIconForViewKey } from "@/projects/icons";
import { registerSidebarVisibleWorkspaceKeysReader } from "@/sidebar-selection";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import { densityIconBox, densityIconProps } from "@/styles/density";
import { getStatusDotColor } from "@/utils/status-dot-color";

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

function statusWorkspaceKeyExtractor(workspace: SidebarWorkspaceEntry): string {
  return workspace.workspaceKey;
}

function isWorkspaceSelectionMatch(
  selection: ActiveWorkspaceSelection | null,
  workspace: SidebarWorkspaceEntry,
): boolean {
  return (
    selection?.serverId === workspace.serverId && selection.workspaceId === workspace.workspaceId
  );
}

interface StatusWorkspaceListProps {
  groups: SidebarWorkspaceGroup[];
  pinnedWorkspaces: SidebarWorkspaceEntry[];
  projectIconByProjectViewKey: ReadonlyMap<string, string | null>;
  shortcutIndexByWorkspaceKey: Map<string, number>;
  showShortcutBadges: boolean;
  activeWorkspaceSelection: ActiveWorkspaceSelection | null;
  hostBadgeByServerId: ReadonlyMap<string, HostBadgeModel>;
  supportsPinningByServerId: ReadonlyMap<string, boolean>;
  onToggleWorkspacePin: ToggleSidebarWorkspacePin;
  onPinnedWorkspaceReorder: (workspaces: SidebarWorkspaceEntry[]) => void;
  /** Swaps the group list for the label filter's empty state. Never the header above it. */
  sidebarFilterEmpty?: boolean;
  parentGestureRef?: MutableRefObject<GestureType | undefined>;
  dragGestureHostActive?: boolean;
  /** Scrolls ahead of the Pinned section. */
  leading?: ReactNode;
}

export function SidebarStatusWorkspaceList({
  groups,
  pinnedWorkspaces,
  projectIconByProjectViewKey,
  shortcutIndexByWorkspaceKey,
  showShortcutBadges,
  activeWorkspaceSelection,
  hostBadgeByServerId,
  supportsPinningByServerId,
  onToggleWorkspacePin,
  onPinnedWorkspaceReorder,
  sidebarFilterEmpty = false,
  parentGestureRef,
  dragGestureHostActive,
  leading,
}: StatusWorkspaceListProps) {
  const { t } = useTranslation();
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
  const {
    leadingItem: leadingPinnedWorkspace,
    visibleItems: visiblePinnedWorkspaces,
    canToggle: canTogglePinnedWorkspaces,
    hiddenCount: hiddenPinnedWorkspaceCount,
  } = useLimitedSidebarGroup({
    items: pinnedWorkspaces,
    selection: activeWorkspaceSelection,
    expanded: pinnedWorkspacesExpanded,
    collapsed: pinnedCollapsed,
  });
  const workspacesPeek = useMemo(
    () =>
      workspacesCollapsed
        ? selectCollapsedRow(
            groups.flatMap((group) => group.rows),
            activeWorkspaceSelection,
          )
        : null,
    [activeWorkspaceSelection, groups, workspacesCollapsed],
  );

  const visibleOrderInputRef = useRef({
    workspacesCollapsed,
    workspacesPeek,
    leadingPinnedWorkspace,
    visiblePinnedWorkspaces,
    groups,
    collapsedWorkspaceGroupKeys,
    expandedGroupKeys,
    activeWorkspaceSelection,
  });
  visibleOrderInputRef.current = {
    workspacesCollapsed,
    workspacesPeek,
    leadingPinnedWorkspace,
    visiblePinnedWorkspaces,
    groups,
    collapsedWorkspaceGroupKeys,
    expandedGroupKeys,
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
          expanded: current.expandedGroupKeys.has(group.key),
          // A group with no header has nothing to collapse it with.
          collapsed: group.leading !== null && current.collapsedWorkspaceGroupKeys.has(group.key),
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
  const activeSelectionKey = activeWorkspaceSelection
    ? `${activeWorkspaceSelection.serverId}:${activeWorkspaceSelection.workspaceId}`
    : "";
  const renderPinnedWorkspaceRow = useCallback(
    (
      workspace: SidebarWorkspaceEntry,
      input?: {
        drag?: () => void;
        isDragging?: boolean;
        dragHandleProps?: DraggableListDragHandleProps;
      },
    ) => (
      <SidebarWorkspaceRow
        key={workspace.workspaceKey}
        workspace={workspace}
        hostBadge={hostBadgeByServerId.get(workspace.serverId) ?? null}
        leadingProjectName={workspace.projectName}
        leadingProjectIconDataUri={projectIconForViewKey(
          projectIconByProjectViewKey,
          workspace.projectViewKey,
        )}
        selected={isWorkspaceSelectionMatch(activeWorkspaceSelection, workspace)}
        shortcutNumber={statusShortcutIndex.get(workspace.workspaceKey) ?? null}
        showShortcutBadge={showShortcutBadges}
        canPin={supportsPinningByServerId.get(workspace.serverId) === true}
        onToggleWorkspacePin={onToggleWorkspacePin}
        drag={input?.drag}
        isDragging={input?.isDragging}
        dragHandleProps={input?.dragHandleProps}
      />
    ),
    [
      activeWorkspaceSelection,
      hostBadgeByServerId,
      onToggleWorkspacePin,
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
      onToggleGroupWorkspacesExpanded={toggleGroupWorkspacesExpanded}
      projectIconByProjectViewKey={projectIconByProjectViewKey}
      shortcutIndex={statusShortcutIndex}
      showShortcutBadges={showShortcutBadges}
      activeWorkspaceSelection={activeWorkspaceSelection}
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
  const content = (
    <>
      {pinnedWorkspaces.length > 0 ? (
        <View testID="sidebar-pinned-section">
          <SidebarSectionHeader
            title={t("sidebar.pinned.title")}
            collapsed={pinnedCollapsed}
            onToggle={togglePinnedCollapsed}
            ruled={false}
            peek={leadingPinnedWorkspace !== null}
            testID="sidebar-pinned-section-header"
          />
          {pinnedCollapsed && !leadingPinnedWorkspace ? null : (
            <SidebarSectionBody first="row" last={canTogglePinnedWorkspaces ? "link" : "row"}>
              {leadingPinnedWorkspace ? renderPinnedWorkspaceRow(leadingPinnedWorkspace) : null}
              {pinnedCollapsed ? null : (
                <DraggableList
                  testID="sidebar-pinned-list"
                  data={visiblePinnedWorkspaces}
                  keyExtractor={statusWorkspaceKeyExtractor}
                  renderItem={renderPinnedWorkspace}
                  onDragEnd={onPinnedWorkspaceReorder}
                  extraData={activeSelectionKey}
                  scrollEnabled={false}
                  useDragHandle
                  nestable={platformIsNative}
                  simultaneousGestureRef={parentGestureRef}
                  gestureHostPresented={dragGestureHostActive}
                />
              )}
              {canTogglePinnedWorkspaces ? (
                <SidebarShowMoreLink
                  expanded={pinnedWorkspacesExpanded}
                  hiddenCount={hiddenPinnedWorkspaceCount}
                  onPress={togglePinnedWorkspacesExpanded}
                  testID="sidebar-pinned-show-more"
                />
              ) : null}
            </SidebarSectionBody>
          )}
        </View>
      ) : null}
      <WorkspacesSectionHeader ruled={pinnedWorkspaces.length > 0} peek={workspacesPeek !== null} />
      {workspacesCollapsed ? (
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

  return (
    <View style={styles.container}>
      <SidebarListScroll leading={leading} testID="sidebar-status-list-scroll">
        {content}
      </SidebarListScroll>
    </View>
  );
}

function StatusGroupList({
  groups,
  collapsedWorkspaceGroupKeys,
  expandedGroupKeys,
  onToggleGroupWorkspacesExpanded,
  projectIconByProjectViewKey,
  shortcutIndex,
  showShortcutBadges,
  activeWorkspaceSelection,
  hostBadgeByServerId,
  supportsPinningByServerId,
  onToggleWorkspacePin,
}: {
  groups: SidebarWorkspaceGroup[];
  collapsedWorkspaceGroupKeys: ReadonlySet<string>;
  expandedGroupKeys: ReadonlySet<string>;
  onToggleGroupWorkspacesExpanded: (groupKey: string) => void;
  projectIconByProjectViewKey: ReadonlyMap<string, string | null>;
  shortcutIndex: Map<string, number>;
  showShortcutBadges: boolean;
  activeWorkspaceSelection: ActiveWorkspaceSelection | null;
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
          collapsed={collapsedWorkspaceGroupKeys.has(group.key)}
          workspacesExpanded={expandedGroupKeys.has(group.key)}
          onToggleWorkspacesExpanded={onToggleGroupWorkspacesExpanded}
          projectIconByProjectViewKey={projectIconByProjectViewKey}
          shortcutIndex={shortcutIndex}
          showShortcutBadges={showShortcutBadges}
          activeWorkspaceSelection={activeWorkspaceSelection}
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
  onToggleWorkspacesExpanded,
  projectIconByProjectViewKey,
  shortcutIndex,
  showShortcutBadges,
  activeWorkspaceSelection,
  hostBadgeByServerId,
  supportsPinningByServerId,
  onToggleWorkspacePin,
}: {
  group: SidebarWorkspaceGroup;
  collapsed: boolean;
  workspacesExpanded: boolean;
  onToggleWorkspacesExpanded: (groupKey: string) => void;
  projectIconByProjectViewKey: ReadonlyMap<string, string | null>;
  shortcutIndex: Map<string, number>;
  showShortcutBadges: boolean;
  activeWorkspaceSelection: ActiveWorkspaceSelection | null;
  hostBadgeByServerId: ReadonlyMap<string, HostBadgeModel>;
  supportsPinningByServerId: ReadonlyMap<string, boolean>;
  onToggleWorkspacePin: ToggleSidebarWorkspacePin;
}) {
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
      <SidebarWorkspaceRow
        key={workspace.workspaceKey}
        workspace={workspace}
        hostBadge={hostBadgeByServerId.get(workspace.serverId) ?? null}
        leadingProjectName={workspace.projectName}
        leadingProjectIconDataUri={projectIconForViewKey(
          projectIconByProjectViewKey,
          workspace.projectViewKey,
        )}
        selected={isWorkspaceSelectionMatch(activeWorkspaceSelection, workspace)}
        shortcutNumber={shortcutIndex.get(workspace.workspaceKey) ?? null}
        showShortcutBadge={showShortcutBadges}
        canPin={supportsPinningByServerId.get(workspace.serverId) === true}
        onToggleWorkspacePin={onToggleWorkspacePin}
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
          {canToggleWorkspaces ? (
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

function StatusGroupHeader({
  group,
  leading,
  collapsed,
  onExpand,
}: {
  group: SidebarWorkspaceGroup;
  leading: NonNullable<SidebarWorkspaceGroup["leading"]>;
  collapsed: boolean;
  onExpand: () => void;
}) {
  const { t } = useTranslation();
  const [isHovered, setIsHovered] = useState(false);
  const toggleWorkspaceGroupCollapsed = useSidebarCollapsedSectionsStore(
    (state) => state.toggleWorkspaceGroupCollapsed,
  );
  const handlePress = useCallback(() => {
    if (collapsed) onExpand();
    toggleWorkspaceGroupCollapsed(group.key);
  }, [collapsed, group.key, onExpand, toggleWorkspaceGroupCollapsed]);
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

const styles = StyleSheet.create({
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
});
