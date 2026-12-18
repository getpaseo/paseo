import { useWorkspaceRowPress } from "../../modules/paseo-press-feedback";
import {
  SIDEBAR_CONTENT_END_INSET,
  SIDEBAR_ROW_PADDING,
  SIDEBAR_TRAILING_CONTROL_GAP,
  TRAILING_GLYPH_INSET,
} from "@/components/sidebar/sidebar-metrics";
import { SidebarToastStage } from "@/components/sidebar/sidebar-toast-region";
import { PressHighlight as Pressable } from "@/components/ui/press-highlight";
import { observeOrderErrors } from "@/ordering/intents";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import {
  View,
  Text,
  type GestureResponderEvent,
  type LayoutChangeEvent,
  type PointerEvent,
  type PressableStateCallbackType,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import {
  memo,
  useCallback,
  useMemo,
  useRef,
  useState,
  useEffect,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
  type MutableRefObject,
  type Ref,
} from "react";
import { useTranslation } from "react-i18next";
import { router, usePathname, type Href } from "expo-router";
import {
  navigateToWorkspace,
  type ActiveWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import {
  useSidebarSelectedWorkspace,
  useSidebarWorkspaceHighlightEnabled,
} from "@/components/sidebar/sidebar-selected-workspace";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { density } from "@/styles/density";
import type { Theme } from "@/styles/theme";
import type { SidebarSurfaceBackdrop } from "@/styles/surface-backdrop";
import { getSidebarRowBackdrop } from "@/components/sidebar/sidebar-row-backdrop";
import { type GestureType } from "react-native-gesture-handler";
import { useSidebarWorkspaceRename } from "@/workspace-rename";
import { useWorkspaceClipboardActions } from "@/hooks/use-workspace-clipboard-actions";
import ExternalLink from "lucide-react-native/icons/external-link";
import Settings from "lucide-react-native/icons/settings";
import Plus from "lucide-react-native/icons/plus";
import Trash2 from "lucide-react-native/icons/trash";
import { DraggableList, type DraggableRenderItemInfo } from "./draggable-list";
import type { DraggableListDragHandleProps } from "./draggable-list.types";
import { useHosts, useHostRuntimeConnectionStatus } from "@/runtime/host-runtime";
import type { PinnedSidebarGroups } from "@/hooks/use-sidebar-pins";
import {
  useSidebarWorkspacePinController,
  type ToggleSidebarWorkspacePin,
} from "@/hooks/use-sidebar-workspace-pin";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import {
  useIsSidebarWorkspaceRevealHighlighted,
  useSidebarRevealStore,
} from "@/stores/sidebar-reveal-store";
import {
  SidebarRevealHighlightOverlay,
  SidebarRevealRowRegistryProvider,
  useMergedSidebarRevealRowRef,
} from "@/components/sidebar/sidebar-reveal-context";
import { useHostFeatureMap } from "@/runtime/host-features";
import { useIsCompactFormFactor } from "@/constants/layout";
import { showsSidebarServiceStatus } from "@/constants/presentation";
import { useRevealsWithoutHover } from "@/hooks/hover-reveal";
import { useProjectIcons } from "@/projects/icons";
import { buildNewWorkspaceRoute, buildProjectSettingsRoute } from "@/utils/host-routes";
import {
  shouldShowSidebarHostLabels,
  useSidebarProjectStatusBucket,
  type SidebarProjectEntry,
  type SidebarWorkspaceEntry,
  type SidebarWorkspacePlacement,
} from "@/hooks/use-sidebar-workspaces-list";
import { useSidebarOrderStore } from "@/stores/sidebar-order-store";
import { useSidebarViewStore, type SidebarGroupMode } from "@/stores/sidebar-view-store";
import { useShowShortcutBadges } from "@/hooks/use-show-shortcut-badges";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
  useContextMenu,
} from "@/components/ui/context-menu";
import { ProjectLeadingVisual } from "@/components/sidebar/project-leading-visual";
import {
  SidebarGroupChevron,
  SidebarInlineChevron,
  sidebarGroupStyles,
} from "@/components/sidebar/sidebar-group-header";
import { useToast } from "@/contexts/toast-context";
import {
  SidebarListScroll,
  useSidebarListBottomInsets,
  useSidebarGroupReveal,
} from "@/components/sidebar/sidebar-list-scroll";
import { SidebarArchivedGroup } from "@/sidebar-archived-group";
import { getForgePresentation, normalizeForge } from "@/git/forge";
import { hasVisibleOrderChanged, mergeWithRemainder } from "@/utils/sidebar-reorder";
import type { SidebarStateBucket } from "@/utils/sidebar-agent-state";
import type { SidebarEntriesStore } from "@/components/sidebar/sidebar-model";
import { SidebarStatusWorkspaceList } from "@/components/sidebar/sidebar-status-list";
import type { SidebarWorkspaceGroup } from "@/components/sidebar/sidebar-labels";
import {
  SidebarWorkspaceContextMenu,
  SidebarWorkspaceMenu,
} from "@/components/sidebar/sidebar-workspace-menu";
import { useLongPressDragInteraction } from "@/components/sidebar/use-long-press-drag-interaction";
import {
  SidebarSectionBody,
  SidebarSectionHeader,
} from "@/components/sidebar/sidebar-section-header";
import { WorkspacesSectionHeader } from "@/components/sidebar/workspaces-section-header";
import { SidebarGroupLink, SidebarShowMoreLink } from "@/components/sidebar/sidebar-group-link";
import {
  createWorkspaceVisibilityPolicy,
  selectCollapsedRow,
  selectSidebarGroupVisibility,
} from "@/components/sidebar/sidebar-group-visibility";
import {
  registerSidebarVisibleWorkspaceKeysReader,
  useIsSidebarSelectionMode,
  useIsWorkspaceBulkSelected,
  useSidebarSelectionStore,
  useWorkspaceSelectionPress,
} from "@/sidebar-selection";
import { useLimitedSidebarGroup } from "@/components/sidebar/use-limited-sidebar-group";
import {
  SidebarWorkspaceRowFrame,
  SidebarWorkspaceRowContent,
  SidebarWorkspaceShortcutBadge,
  resolveTrailingActionVisibility,
  SidebarWorkspaceTrailingActionBase,
  SidebarWorkspaceTrailingActionOverlay,
  SidebarWorkspaceTrailingActionSlot,
} from "@/components/sidebar/sidebar-workspace-row-content";
import { useOpenKebabMenuVisibility } from "@/components/sidebar/use-open-kebab-menu-visibility";
import type { CommandCenterWorkspaceAgent } from "@/command-center/results";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { SidebarFilterBar } from "@/components/sidebar/sidebar-filter-bar";
import {
  SidebarFilterEmptyState,
  SidebarProjectEmptyState,
} from "@/components/sidebar/empty-states";
import { selectWorkspaceServiceSummary } from "@/components/sidebar/workspace-meta-row";
import {
  SidebarWorkspaceTrailingContent,
  useSidebarWorkspaceTrailing,
} from "@/components/sidebar/workspace-trailing";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { isHoverPointer } from "@/components/ui/menu/menu-pointer";
import type { ShortcutKey } from "@/utils/format-shortcut";
import { useShortcutKeys } from "@/keyboard";
import { useWorkspaceReadState } from "@/hooks/use-workspace-read-state";
import type { PrHint } from "@/git/use-pr-status-query";
import {
  buildSidebarProjectRowModel,
  resolveSidebarProjectLocalPath,
  type SidebarProjectHostTarget,
  type SidebarProjectIconTarget,
} from "@/utils/sidebar-project-row-model";
import { redirectIfArchivingActiveWorkspace } from "@/utils/sidebar-workspace-archive-redirect";
import { openExternalUrl } from "@/utils/open-external-url";
import { useWorkspaceArchive } from "@/workspace/use-workspace-archive";
import { useRemoveProject } from "@/projects/use-remove-project";
import {
  isWeb as platformIsWeb,
  isNative as platformIsNative,
  getIsElectron,
} from "@/constants/platform";
import { getDesktopHost } from "@/desktop/host";
import { OpenInFileManagerMenuItem } from "@/workspace/open-in-file-manager/menu-item";
import { useLocalDaemonServerId } from "@/hooks/use-is-local-daemon";
import type { HostBadgeModel } from "@/hosts/appearance";
import { useHostBadges } from "@/hosts/use-host-badges";
import { useSidebarRowItems } from "@/components/sidebar/display-preferences/model";
import { PullRequestStateIcon } from "@/git/pull-request-state-icon";
import { bySizing, controlSizingForLayout, TOUCH_TARGET } from "@/components/ui/control-geometry";

const workspaceKeyExtractor = (workspace: SidebarWorkspacePlacement) => workspace.workspaceKey;

const projectViewKeyExtractor = (project: SidebarProjectEntry) => project.viewKey;

const EMPTY_MATCHED_AGENTS: ReadonlyMap<string, CommandCenterWorkspaceAgent> = new Map();

const WORKSPACE_STATUS_DOT_WIDTH = 14;
const ThemedExternalLink = withUnistyles(ExternalLink);
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const ThemedPlus = withUnistyles(Plus);
const ThemedTrash2 = withUnistyles(Trash2);
const ThemedSettings = withUnistyles(Settings);

const foregroundColorMapping = (theme: Theme) => ({
  color: theme.colors.foreground,
});
const foregroundMutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});

function isWorkspaceSelected(input: {
  selection: ActiveWorkspaceSelection | null;
  serverId: string | null;
  workspaceId: string;
  enabled: boolean;
}): boolean {
  return (
    input.enabled &&
    input.selection?.serverId === input.serverId &&
    input.selection.workspaceId === input.workspaceId
  );
}

function isProjectSelectedByRoute(input: {
  selection: ActiveWorkspaceSelection | null;
  project: SidebarProjectEntry;
  enabled: boolean;
}): boolean {
  return (
    input.enabled &&
    input.project.workspaces.some(
      (workspace) =>
        workspace.serverId === input.selection?.serverId &&
        workspace.workspaceId === input.selection.workspaceId,
    )
  );
}

function activeWorkspaceSelectionKey(selection: ActiveWorkspaceSelection | null): string {
  return selection ? `${selection.serverId}:${selection.workspaceId}` : "";
}

function selectionForSelectedWorkspace(
  selected: boolean,
  workspace: SidebarWorkspaceEntry,
): ActiveWorkspaceSelection | null {
  return selected ? { serverId: workspace.serverId, workspaceId: workspace.workspaceId } : null;
}

interface SidebarWorkspaceListProps {
  workspaceGroups: SidebarWorkspaceGroup[];
  /** What `useProjectIcons` is asked for, straight from the projection. See `SidebarProjection`. */
  projectIconTargets: SidebarProjectIconTarget[];
  pinnedGroups: PinnedSidebarGroups;
  projects: SidebarProjectEntry[];
  hasProjectsBeforeFilter: boolean;
  /** Whether a project filter is actually being applied — the resolved list, not the stored one. */
  hasActiveProjectFilter: boolean;
  hasActiveSearchQuery?: boolean;
  matchedAgentByWorkspaceKey?: ReadonlyMap<string, CommandCenterWorkspaceAgent>;
  entriesStore: SidebarEntriesStore;
  workspaceEntriesByKey: ReadonlyMap<string, SidebarWorkspaceEntry>;
  collapsedProjectKeys: ReadonlySet<string>;
  onToggleProjectCollapsed: (projectViewKey: string) => void;
  shortcutIndexByWorkspaceKey: Map<string, number>;
  groupMode: SidebarGroupMode;
  isRefreshing?: boolean;
  onRefresh?: () => void;
  onWorkspacePress?: () => void;
  onAddProject?: () => void;
  onImportSession?: () => void;
  /** Gesture ref for coordinating with parent gestures (e.g., sidebar close) */
  parentGestureRef?: MutableRefObject<GestureType | undefined>;
  dragGestureHostActive?: boolean;
  /** Scrolls ahead of the Pinned section. */
  leading?: ReactNode;
}

interface ProjectHeaderRowProps {
  project: SidebarProjectEntry;
  displayName: string;
  iconDataUri: string | null;
  statusBucket: SidebarStateBucket | null;
  selected?: boolean;
  chevron: "expand" | "collapse" | null;
  onPress: () => void;
  worktreeTarget: SidebarProjectHostTarget | null;
  onWorkspacePress?: () => void;
  onWorktreeCreated?: (workspaceId: string) => void;
  shortcutNumber?: number | null;
  showShortcutBadge?: boolean;
  drag?: () => void;
  isDragging: boolean;
  isArchiving?: boolean;
  menuController: ReturnType<typeof useContextMenu> | null;
  onRemoveProject?: () => void;
  removeProjectStatus?: "idle" | "pending";
  dragHandleProps?: DraggableListDragHandleProps;
}

interface WorkspaceRowInnerProps {
  workspace: SidebarWorkspaceEntry;
  hostBadge?: HostBadgeModel | null;
  leadingProjectName?: string | null;
  leadingProjectIconDataUri?: string | null;
  selected: boolean;
  shortcutNumber: number | null;
  showShortcutBadge: boolean;
  onPress: () => void;
  drag?: () => void;
  isDragging: boolean;
  isArchiving: boolean;
  showArchiveIndicator: boolean;
  isCreating?: boolean;
  dragHandleProps?: DraggableListDragHandleProps;
  menuController: ReturnType<typeof useContextMenu> | null;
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
}

export function PrBadge({ hint, style }: { hint: PrHint; style?: StyleProp<ViewStyle> }) {
  const { t } = useTranslation();
  const [isHovered, setIsHovered] = useState(false);

  const handlePressIn = useCallback((event: GestureResponderEvent) => {
    event.stopPropagation();
  }, []);

  const handlePress = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation();
      void openExternalUrl(hint.url);
    },
    [hint.url],
  );

  const handleHoverIn = useCallback(() => setIsHovered(true), []);
  const handleHoverOut = useCallback(() => setIsHovered(false), []);

  // Callers that place the badge in a list of icon+text rows pass that row's layout in, so the
  // icon and text land on the same rails as their neighbors instead of on the badge's tighter
  // inline spacing.
  const pressableStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      prBadgeStyles.badge,
      style,
      pressed && prBadgeStyles.badgePressed,
    ],
    [style],
  );

  const textStyle = isHovered
    ? [prBadgeStyles.text, prBadgeStyles.textHovered]
    : prBadgeStyles.text;
  const presentation = getForgePresentation(normalizeForge(hint.forge));

  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={t("workspace.git.pr.accessibility.pullRequest", {
        number: hint.number,
        context: presentation.changeRequestContext,
      })}
      hitSlop={4}
      onPressIn={handlePressIn}
      onPress={handlePress}
      onHoverIn={handleHoverIn}
      onHoverOut={handleHoverOut}
      style={pressableStyle}
    >
      {isHovered ? (
        <ThemedExternalLink size={12} uniProps={foregroundColorMapping} />
      ) : (
        <PullRequestStateIcon state={hint.state} size={12} />
      )}
      <Text style={textStyle} numberOfLines={1}>
        {hint.number}
      </Text>
    </Pressable>
  );
}

function getProjectWorkspaceRowStyle({
  isDragging,
  selected,
  isHovered,
}: {
  isDragging: boolean;
  selected: boolean;
  isHovered: boolean;
}) {
  return [
    styles.workspaceRow,
    isHovered && styles.workspaceRowHovered,
    selected && styles.sidebarRowSelected,
    isDragging && styles.workspaceRowDragging,
  ];
}

const prBadgeStyles = StyleSheet.create((theme) => ({
  badge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  badgePressed: {
    opacity: 0.82,
  },
  text: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    lineHeight: 14,
    color: theme.colors.foregroundMuted,
  },
  textHovered: {
    color: theme.colors.foreground,
  },
}));

function ProjectRowTrailingActions({
  projectViewKey,
  displayName,
  worktreeTarget,
  isHovered,
  isTouchSizing,
  chevron,
  onBeginWorkspaceSetup,
}: {
  projectViewKey: string;
  displayName: string;
  worktreeTarget: SidebarProjectHostTarget | null;
  isHovered: boolean;
  isTouchSizing: boolean;
  chevron: "expand" | "collapse" | null;
  onBeginWorkspaceSetup: () => void;
}) {
  const revealsWithoutHover = useRevealsWithoutHover();
  const actionsVisible = isHovered || revealsWithoutHover;
  if (isTouchSizing && !worktreeTarget) {
    return null;
  }
  return (
    <View style={styles.projectTrailingActions}>
      {worktreeTarget ? (
        <NewWorktreeButton
          displayName={displayName}
          onPress={onBeginWorkspaceSetup}
          visible={actionsVisible}
          testID={`sidebar-project-new-worktree-${projectViewKey}`}
        />
      ) : null}
      {/* Touch puts the fold chevron inline after the title; pointer keeps it on the right rail
          (and reserves its slot when hidden so '+' keeps its column). */}
      {!isTouchSizing ? (
        <SidebarGroupChevron collapsed={chevron === "expand"} hidden={chevron === null} />
      ) : null}
    </View>
  );
}

const trash2LeadingIcon = <ThemedTrash2 size={14} uniProps={foregroundMutedColorMapping} />;
const settingsLeadingIcon = <ThemedSettings size={14} uniProps={foregroundMutedColorMapping} />;
const openInNewWindowLeadingIcon = (
  <ThemedExternalLink size={14} uniProps={foregroundMutedColorMapping} />
);

function ProjectMenuItems({
  projectViewKey,
  settingsTarget,
  projectPath,
  onRemoveProject,
  removeProjectStatus,
}: {
  projectViewKey: string;
  settingsTarget: { serverId: string; projectId: string } | null;
  projectPath: string;
  onRemoveProject: () => void;
  removeProjectStatus: "idle" | "pending" | "success";
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const localDaemonServerId = useLocalDaemonServerId();
  const handleOpenProjectSettings = useCallback(() => {
    if (!settingsTarget) return;
    router.navigate(buildProjectSettingsRoute(settingsTarget.serverId, settingsTarget.projectId));
  }, [settingsTarget]);
  const canOpenInNewWindow = getIsElectron() && projectPath.trim().length > 0;
  const handleOpenInNewWindow = useCallback(() => {
    const trimmedPath = projectPath.trim();
    if (trimmedPath.length === 0) return;
    void getDesktopHost()
      ?.window?.openNew?.({ pendingOpenProjectPath: trimmedPath })
      ?.catch((error) => {
        console.warn("[sidebar] openNew failed", error);
        toast.error(t("sidebar.project.actions.openNewWindowFailed"));
      });
  }, [projectPath, t, toast]);

  return (
    <>
      {settingsTarget ? (
        <ContextMenuItem
          testID={`sidebar-project-menu-open-settings-${projectViewKey}`}
          leading={settingsLeadingIcon}
          onSelect={handleOpenProjectSettings}
        >
          {t("sidebar.project.actions.openSettings")}
        </ContextMenuItem>
      ) : null}
      {canOpenInNewWindow ? (
        <ContextMenuItem
          testID={`sidebar-project-menu-open-new-window-${projectViewKey}`}
          leading={openInNewWindowLeadingIcon}
          onSelect={handleOpenInNewWindow}
        >
          {t("sidebar.project.actions.openNewWindow")}
        </ContextMenuItem>
      ) : null}
      <OpenInFileManagerMenuItem
        serverId={localDaemonServerId}
        surface="context"
        path={projectPath}
        testID={`sidebar-project-menu-open-folder-${projectViewKey}`}
      />
      <ContextMenuItem
        testID={`sidebar-project-menu-remove-${projectViewKey}`}
        leading={trash2LeadingIcon}
        status={removeProjectStatus}
        pendingLabel={t("sidebar.project.actions.removing")}
        onSelect={onRemoveProject}
      >
        {t("sidebar.project.actions.remove")}
      </ContextMenuItem>
    </>
  );
}

function WorkspaceRowRightGroup({
  workspace,
  backdrop,
  isHovered,
  isTouchPlatform,
  isCreating,
  showArchiveIndicator,
  isSelectionMode,
  showShortcutBadge,
  shortcutNumber,
  archiveLabel,
  archiveStatus,
  archivePendingLabel,
  archiveShortcutKeys,
  onSelectWorkspace,
  onArchive,
  onMarkAsRead,
  onMarkAsUnread,
  onCopyBranchName,
  onCopyPath,
  onRename,
  isPinned,
  onTogglePin,
}: {
  workspace: SidebarWorkspaceEntry;
  backdrop: SidebarSurfaceBackdrop;
  isHovered: boolean;
  isTouchPlatform: boolean;
  isCreating: boolean;
  showArchiveIndicator: boolean;
  isSelectionMode: boolean;
  showShortcutBadge: boolean;
  shortcutNumber: number | null;
  archiveLabel?: string;
  archiveStatus?: "idle" | "pending" | "success";
  archivePendingLabel?: string;
  archiveShortcutKeys?: ShortcutKey[][] | null;
  onSelectWorkspace?: () => void;
  onArchive?: () => void;
  onMarkAsRead?: () => void;
  onMarkAsUnread?: () => void;
  onCopyBranchName?: () => void;
  onCopyPath?: () => void;
  onRename?: () => void;
  isPinned?: boolean;
  onTogglePin?: () => void;
}) {
  const workspacePath = workspace.workspaceDirectory ?? workspace.projectRootPath;
  const { t } = useTranslation();
  const trailing = useSidebarWorkspaceTrailing();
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
  const kebab = useOpenKebabMenuVisibility(showKebabInSlot);

  return (
    <>
      {isCreating ? (
        <Text style={styles.workspaceCreatingText}>{t("sidebar.workspace.status.creating")}</Text>
      ) : null}
      {renderSlot ? (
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
            {onArchive ? (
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
                openInFileManagerPath={workspacePath}
              />
            ) : null}
          </SidebarWorkspaceTrailingActionOverlay>
        </SidebarWorkspaceTrailingActionSlot>
      ) : null}
    </>
  );
}

function NewWorktreeButton({
  displayName,
  onPress,
  visible,
  loading = false,
  testID,
}: {
  displayName: string;
  onPress: () => void;
  visible: boolean;
  loading?: boolean;
  testID: string;
}) {
  const { t } = useTranslation();

  const pressableStyle = useCallback(
    () => [styles.projectIconActionButton, !visible && styles.projectIconActionButtonHidden],
    [visible],
  );

  const handlePress = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation();
      onPress();
    },
    [onPress],
  );

  return (
    <View style={styles.projectTrailingControlSlot} pointerEvents={visible ? "auto" : "none"}>
      <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
        <TooltipTrigger asChild disabled={!visible}>
          <Pressable
            style={pressableStyle}
            onPress={handlePress}
            disabled={loading}
            accessibilityRole={platformIsWeb ? undefined : "button"}
            accessibilityLabel={t("sidebar.workspace.actions.createWorkspaceFor", {
              projectName: displayName,
            })}
            testID={testID}
          >
            {({ hovered, pressed }) => (
              <View
                style={[
                  styles.projectIconActionVisual,
                  (Boolean(hovered) || pressed) &&
                    !loading &&
                    styles.projectIconActionButtonHovered,
                ]}
              >
                {loading ? (
                  <ThemedLoadingSpinner size={14} uniProps={foregroundMutedColorMapping} />
                ) : (
                  <ThemedPlus
                    size={15}
                    uniProps={
                      hovered || pressed ? foregroundColorMapping : foregroundMutedColorMapping
                    }
                  />
                )}
              </View>
            )}
          </Pressable>
        </TooltipTrigger>
        <TooltipContent side="bottom" align="center" offset={8}>
          <View style={styles.projectActionTooltipRow}>
            <Text style={styles.projectActionTooltipText}>
              {t("sidebar.workspace.actions.newWorkspace")}
            </Text>
          </View>
        </TooltipContent>
      </Tooltip>
    </View>
  );
}

function NewWorkspaceGhostRow({
  project,
  displayName,
  worktreeTarget,
  onWorkspacePress,
}: {
  project: SidebarProjectEntry;
  displayName: string;
  worktreeTarget: SidebarProjectHostTarget;
  onWorkspacePress?: () => void;
}) {
  const { t } = useTranslation();
  const handlePress = useCallback(() => {
    onWorkspacePress?.();
    router.navigate(
      buildNewWorkspaceRoute({
        serverId: worktreeTarget.serverId,
        sourceDirectory: worktreeTarget.iconWorkingDir,
        displayName,
        projectId: worktreeTarget.projectId,
      }) as Href,
    );
  }, [displayName, onWorkspacePress, worktreeTarget]);
  return (
    <SidebarGroupLink
      label={t("sidebar.workspace.actions.newWorkspace")}
      icon={Plus}
      accessibilityLabel={t("sidebar.workspace.actions.createWorkspaceFor", {
        projectName: displayName,
      })}
      onPress={handlePress}
      testID={`sidebar-project-new-workspace-row-${project.viewKey}`}
    />
  );
}

function ProjectHeaderRow({
  project,
  displayName,
  iconDataUri,
  statusBucket,
  selected = false,
  chevron,
  onPress,
  worktreeTarget,
  onWorkspacePress,
  onWorktreeCreated: _onWorktreeCreated,
  shortcutNumber = null,
  showShortcutBadge = false,
  drag,
  isDragging,
  isArchiving = false,
  menuController,
  onRemoveProject,
  removeProjectStatus = "idle",
  dragHandleProps,
}: ProjectHeaderRowProps) {
  const [isHovered, setIsHovered] = useState(false);
  const [isHighlighted, setIsHighlighted] = useState(false);
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const localDaemonServerId = useLocalDaemonServerId();
  const projectPath = resolveSidebarProjectLocalPath(project, localDaemonServerId);
  const settingsTarget = project.hosts[0] ?? null;
  const isTouchSizing = controlSizingForLayout(useIsCompactFormFactor()) === "touch";
  const handleBeginWorkspaceSetup = useCallback(() => {
    if (!worktreeTarget) {
      return;
    }
    onWorkspacePress?.();
    router.navigate(
      buildNewWorkspaceRoute({
        serverId: worktreeTarget.serverId,
        sourceDirectory: worktreeTarget.iconWorkingDir,
        displayName,
        projectId: worktreeTarget.projectId,
      }) as Href,
    );
  }, [displayName, onWorkspacePress, worktreeTarget]);
  const interaction = useLongPressDragInteraction({
    drag,
    menuController,
  });
  const {
    role: _dragRole,
    tabIndex: _dragTabIndex,
    "aria-roledescription": _dragRoleDescription,
    ...dragAttributes
  } = dragHandleProps?.attributes ?? {};

  const handlePress = useCallback(() => {
    if (interaction.didLongPressRef.current) {
      interaction.didLongPressRef.current = false;
      return;
    }
    onPress();
  }, [interaction.didLongPressRef, onPress]);

  const handlePointerEnter = useCallback(
    (event: PointerEvent) => {
      if (!isHoverPointer(event)) return;
      if (!contextMenuOpen) setIsHovered(true);
    },
    [contextMenuOpen],
  );
  const handlePointerLeave = useCallback((event: PointerEvent) => {
    if (!isHoverPointer(event)) return;
    setIsHovered(false);
  }, []);
  const handleContextMenuOpenChange = useCallback((open: boolean) => {
    setContextMenuOpen(open);
    if (open) setIsHovered(false);
  }, []);

  const projectRowStyle = useMemo(
    () => [
      sidebarGroupStyles.header,
      styles.projectRow,
      isDragging && styles.projectRowDragging,
      selected && styles.sidebarRowSelected,
      isHovered && sidebarGroupStyles.headerHovered,
    ],
    [isDragging, selected, isHovered],
  );

  // A project that opens its only workspace has no fold to report.
  const expanded = chevron === null ? undefined : chevron === "collapse";
  const rowChildren = (
    <>
      <View style={styles.projectRowLeft}>
        <ProjectLeadingVisual
          displayName={displayName}
          iconDataUri={iconDataUri}
          statusBucket={statusBucket}
          projectViewKey={project.viewKey}
          backdrop={getSidebarRowBackdrop({ isDragging, isHighlighted, selected, isHovered })}
          isArchiving={isArchiving}
        />

        <View style={styles.projectTitleGroup}>
          <Text style={sidebarGroupStyles.name} numberOfLines={1}>
            {displayName}
          </Text>
          {isTouchSizing && chevron !== null ? (
            <SidebarInlineChevron
              collapsed={chevron === "expand"}
              testID={`sidebar-project-chevron-${project.viewKey}`}
            />
          ) : null}
        </View>
      </View>
      <ProjectRowTrailingActions
        projectViewKey={project.viewKey}
        displayName={displayName}
        worktreeTarget={worktreeTarget}
        isHovered={isHovered}
        isTouchSizing={isTouchSizing}
        chevron={chevron}
        onBeginWorkspaceSetup={handleBeginWorkspaceSetup}
      />
      {showShortcutBadge && shortcutNumber !== null ? (
        <View style={styles.projectShortcutBadgeOverlay} pointerEvents="none">
          <SidebarWorkspaceShortcutBadge number={shortcutNumber} />
        </View>
      ) : null}
    </>
  );

  if (!onRemoveProject) {
    return (
      <View
        {...dragAttributes}
        {...dragHandleProps?.listeners}
        ref={dragHandleProps?.setActivatorNodeRef as unknown as Ref<View>}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
      >
        <PressHighlight
          accessibilityRole="button"
          aria-expanded={expanded}
          style={projectRowStyle}
          highlightStyle={sidebarGroupStyles.headerPressed}
          onHighlightChange={setIsHighlighted}
          onPressIn={interaction.handlePressIn}
          onTouchMove={interaction.handleTouchMove}
          onPressOut={interaction.handlePressOut}
          onPress={handlePress}
          testID={`sidebar-project-row-${project.viewKey}`}
        >
          {rowChildren}
        </PressHighlight>
      </View>
    );
  }

  return (
    <ContextMenu open={contextMenuOpen} onOpenChange={handleContextMenuOpenChange}>
      <View
        {...dragAttributes}
        {...dragHandleProps?.listeners}
        ref={dragHandleProps?.setActivatorNodeRef as unknown as Ref<View>}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
      >
        <ContextMenuTrigger
          enabledOnMobile={false}
          accessibilityRole="button"
          aria-expanded={expanded}
          style={projectRowStyle}
          highlightStyle={sidebarGroupStyles.headerPressed}
          onHighlightChange={setIsHighlighted}
          onPressIn={interaction.handlePressIn}
          onTouchMove={interaction.handleTouchMove}
          onPressOut={interaction.handlePressOut}
          onPress={handlePress}
          testID={`sidebar-project-row-${project.viewKey}`}
        >
          {rowChildren}
        </ContextMenuTrigger>
      </View>
      <ContextMenuContent
        align="start"
        width={220}
        testID={`sidebar-project-context-menu-${project.viewKey}`}
      >
        <ProjectMenuItems
          projectViewKey={project.viewKey}
          settingsTarget={settingsTarget}
          projectPath={projectPath}
          onRemoveProject={onRemoveProject}
          removeProjectStatus={removeProjectStatus}
        />
      </ContextMenuContent>
    </ContextMenu>
  );
}

function WorkspaceRowInner({
  workspace,
  hostBadge,
  leadingProjectName,
  leadingProjectIconDataUri,
  selected,
  shortcutNumber,
  showShortcutBadge,
  onPress,
  drag,
  isDragging,
  isArchiving,
  showArchiveIndicator,
  isCreating = false,
  dragHandleProps,
  menuController,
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
}: WorkspaceRowInnerProps) {
  const [isHighlighted, setIsHighlighted] = useState(false);
  const isSelectionMode = useIsSidebarSelectionMode();
  const isBulkSelected = useIsWorkspaceBulkSelected(workspace.workspaceKey);
  const isTouchPlatform = useRevealsWithoutHover();
  // Service status is row metadata, not a hover control: it follows the layout, not the pointer.
  const isCompact = useIsCompactFormFactor();
  const showsServiceStatus = showsSidebarServiceStatus && !isCompact;
  const interaction = useLongPressDragInteraction({
    drag,
    menuController,
  });
  const {
    role: _dragRole,
    tabIndex: _dragTabIndex,
    "aria-roledescription": _dragRoleDescription,
    ...dragAttributes
  } = dragHandleProps?.attributes ?? {};

  const {
    onPress: handleNavigatePress,
    onPressIn: handleNavigatePressIn,
    delayPressIn,
    feedback,
  } = useWorkspaceRowPress({
    didLongPressRef: interaction.didLongPressRef,
    onPress,
    selected,
  });

  const { onPress: handleRowPress, onPressIn: handleRowPressIn } = useWorkspaceSelectionPress({
    workspaceKey: workspace.workspaceKey,
    onNavigate: handleNavigatePress,
    onNavigatePressIn: handleNavigatePressIn,
    onPressIn: interaction.handlePressIn,
  });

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

  return (
    <SidebarWorkspaceRowFrame
      workspace={workspace}
      isDragging={isDragging}
      isEditingTitle={isEditingTitle}
      isSelectionMode={isSelectionMode}
      showArchiveIndicator={showArchiveIndicator}
    >
      {({ isHovered, contextMenuOpen, onContextMenuOpenChange, hoverHandlers }) => {
        const serviceSummary = showsServiceStatus
          ? selectWorkspaceServiceSummary(workspace.scripts)
          : null;
        const workspaceRowStyle = getProjectWorkspaceRowStyle({
          isDragging,
          selected: rowSelected,
          isHovered,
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
              leadingProjectName={leadingProjectName}
              hostBadgeLabel={hostBadge?.label}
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
              onTouchMove={disableDrag ? undefined : interaction.handleTouchMove}
              onPressOut={disableDrag ? undefined : interaction.handlePressOut}
              onPress={isEditingTitle ? undefined : handleRowPress}
              testID={`sidebar-workspace-row-${workspace.workspaceKey}`}
            >
              <SidebarWorkspaceRowContent
                workspace={workspace}
                hostBadge={hostBadge}
                leadingProjectName={leadingProjectName}
                leadingProjectIconDataUri={leadingProjectIconDataUri}
                serviceSummary={serviceSummary}
                backdrop={backdrop}
                isHovered={isHovered}
                isLoading={isCreating}
                isCreating={isCreating}
                showArchiveIndicator={showArchiveIndicator}
                isSelectionMode={isSelectionMode}
                isBulkSelected={isBulkSelected}
                shortcutNumber={shortcutNumber}
                showShortcutBadge={showShortcutBadge}
                reserveIdleStatusIndicatorSpace={reserveIdleStatusIndicatorSpace}
                titleEditor={titleEditor}
                matchedAgent={matchedAgent}
              >
                <WorkspaceRowRightGroup
                  workspace={workspace}
                  backdrop={backdrop}
                  isHovered={isHovered}
                  isTouchPlatform={isTouchPlatform}
                  isCreating={isCreating}
                  showArchiveIndicator={showArchiveIndicator}
                  isSelectionMode={isSelectionMode}
                  showShortcutBadge={showShortcutBadge}
                  shortcutNumber={shortcutNumber}
                  archiveLabel={archiveLabel}
                  archiveStatus={archiveStatus}
                  archivePendingLabel={archivePendingLabel}
                  archiveShortcutKeys={archiveShortcutKeys}
                  onSelectWorkspace={onSelectWorkspace}
                  onArchive={onArchive}
                  onCopyBranchName={onCopyBranchName}
                  onCopyPath={onCopyPath}
                  onRename={onRename}
                  onMarkAsRead={onMarkAsRead}
                  onMarkAsUnread={onMarkAsUnread}
                  isPinned={isPinned}
                  onTogglePin={onTogglePin}
                />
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

function WorkspaceRowWithMenu({
  workspace,
  hostBadge,
  leadingProjectName,
  leadingProjectIconDataUri,
  selected,
  shortcutNumber,
  showShortcutBadge,
  onPress,
  drag,
  isDragging,
  dragHandleProps,
  canCopyBranchName,
  canPin,
  onToggleWorkspacePin,
  matchedAgent = null,
  reserveIdleStatusIndicatorSpace = true,
  isCreating = false,
}: {
  workspace: SidebarWorkspaceEntry;
  hostBadge?: HostBadgeModel | null;
  leadingProjectName?: string | null;
  leadingProjectIconDataUri?: string | null;
  selected: boolean;
  shortcutNumber: number | null;
  showShortcutBadge: boolean;
  onPress: () => void;
  drag?: () => void;
  isDragging: boolean;
  dragHandleProps?: DraggableListDragHandleProps;
  canCopyBranchName: boolean;
  canPin: boolean;
  onToggleWorkspacePin: ToggleSidebarWorkspacePin;
  matchedAgent?: CommandCenterWorkspaceAgent | null;
  reserveIdleStatusIndicatorSpace?: boolean;
  isCreating?: boolean;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const [isHidingWorkspace, setIsHidingWorkspace] = useState(false);
  const rename = useSidebarWorkspaceRename(workspace);
  const redirectAfterArchive = useCallback(() => {
    redirectIfArchivingActiveWorkspace({
      serverId: workspace.serverId,
      workspaceId: workspace.workspaceId,
      activeWorkspaceSelection: selectionForSelectedWorkspace(selected, workspace),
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
    if (isArchiving) {
      return;
    }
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
      <WorkspaceRowInner
        workspace={workspace}
        hostBadge={hostBadge}
        leadingProjectName={leadingProjectName}
        leadingProjectIconDataUri={leadingProjectIconDataUri}
        selected={selected}
        shortcutNumber={shortcutNumber}
        showShortcutBadge={showShortcutBadge}
        onPress={onPress}
        drag={drag}
        isDragging={isDragging}
        isArchiving={isArchiving}
        showArchiveIndicator={showArchiveIndicator}
        isCreating={isCreating}
        dragHandleProps={dragHandleProps}
        menuController={null}
        archiveLabel={t("sidebar.workspace.actions.archive")}
        archiveStatus={showArchiveIndicator ? "pending" : "idle"}
        archivePendingLabel={t("sidebar.workspace.actions.archiving")}
        onSelectWorkspace={handleSelectWorkspace}
        onArchive={handleArchive}
        onCopyBranchName={canCopyBranchName ? handleCopyBranchName : undefined}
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
      />
      {rename.modal}
    </>
  );
}

interface WorkspaceRowItemProps {
  workspace: SidebarWorkspacePlacement;
  workspaceEntry: SidebarWorkspaceEntry | null;
  hostBadge?: HostBadgeModel | null;
  leadingProjectName?: string | null;
  leadingProjectIconDataUri?: string | null;
  shortcutNumber: number | null;
  showShortcutBadge: boolean;
  canCopyBranchName: boolean;
  canPin: boolean;
  onToggleWorkspacePin: ToggleSidebarWorkspacePin;
  matchedAgent?: CommandCenterWorkspaceAgent | null;
  reserveIdleStatusIndicatorSpace?: boolean;
  isCreating?: boolean;
  selectionEnabled: boolean;
  activeWorkspaceSelection: ActiveWorkspaceSelection | null;
  onWorkspacePress?: () => void;
  drag?: () => void;
  isDragging?: boolean;
  dragHandleProps?: DraggableListDragHandleProps;
}

function WorkspaceRowItem({
  workspace,
  workspaceEntry,
  hostBadge,
  leadingProjectName,
  leadingProjectIconDataUri,
  shortcutNumber,
  showShortcutBadge,
  canCopyBranchName,
  canPin,
  onToggleWorkspacePin,
  matchedAgent = null,
  reserveIdleStatusIndicatorSpace = true,
  isCreating = false,
  selectionEnabled,
  activeWorkspaceSelection,
  drag,
  isDragging = false,
  dragHandleProps,
}: WorkspaceRowItemProps) {
  const handlePress = useCallback(() => {
    if (!workspace.serverId) {
      return;
    }
    if (matchedAgent) {
      navigateToAgent({ serverId: workspace.serverId, agentId: matchedAgent.id });
      return;
    }
    navigateToWorkspace({ serverId: workspace.serverId, workspaceId: workspace.workspaceId });
  }, [matchedAgent, workspace.serverId, workspace.workspaceId]);

  return (
    <WorkspaceRow
      workspaceEntry={workspaceEntry}
      hostBadge={hostBadge}
      leadingProjectName={leadingProjectName}
      leadingProjectIconDataUri={leadingProjectIconDataUri}
      shortcutNumber={shortcutNumber}
      showShortcutBadge={showShortcutBadge}
      canCopyBranchName={canCopyBranchName}
      canPin={canPin}
      onToggleWorkspacePin={onToggleWorkspacePin}
      matchedAgent={matchedAgent}
      reserveIdleStatusIndicatorSpace={reserveIdleStatusIndicatorSpace}
      isCreating={isCreating}
      selected={isWorkspaceSelected({
        selection: activeWorkspaceSelection,
        serverId: workspace.serverId,
        workspaceId: workspace.workspaceId,
        enabled: selectionEnabled,
      })}
      onPress={handlePress}
      drag={drag}
      isDragging={isDragging}
      dragHandleProps={dragHandleProps}
    />
  );
}

function areRowItemSharedPropsEqual(
  previous: Omit<WorkspaceRowItemProps, "workspaceEntry">,
  next: Omit<WorkspaceRowItemProps, "workspaceEntry">,
): boolean {
  const previousSelected = isWorkspaceSelected({
    selection: previous.activeWorkspaceSelection,
    serverId: previous.workspace.serverId,
    workspaceId: previous.workspace.workspaceId,
    enabled: previous.selectionEnabled,
  });
  const nextSelected = isWorkspaceSelected({
    selection: next.activeWorkspaceSelection,
    serverId: next.workspace.serverId,
    workspaceId: next.workspace.workspaceId,
    enabled: next.selectionEnabled,
  });
  return (
    previous.workspace === next.workspace &&
    previous.hostBadge === next.hostBadge &&
    previous.leadingProjectName === next.leadingProjectName &&
    previous.leadingProjectIconDataUri === next.leadingProjectIconDataUri &&
    (!next.showShortcutBadge || previous.shortcutNumber === next.shortcutNumber) &&
    previous.showShortcutBadge === next.showShortcutBadge &&
    previous.canCopyBranchName === next.canCopyBranchName &&
    previous.canPin === next.canPin &&
    previous.onToggleWorkspacePin === next.onToggleWorkspacePin &&
    previous.matchedAgent === next.matchedAgent &&
    previous.reserveIdleStatusIndicatorSpace === next.reserveIdleStatusIndicatorSpace &&
    previous.isCreating === next.isCreating &&
    previous.onWorkspacePress === next.onWorkspacePress &&
    previous.drag === next.drag &&
    previous.isDragging === next.isDragging &&
    previous.dragHandleProps === next.dragHandleProps &&
    previousSelected === nextSelected
  );
}

function areWorkspaceRowItemPropsEqual(
  previous: WorkspaceRowItemProps,
  next: WorkspaceRowItemProps,
): boolean {
  return (
    previous.workspaceEntry === next.workspaceEntry && areRowItemSharedPropsEqual(previous, next)
  );
}

const MemoWorkspaceRowItem = memo(WorkspaceRowItem, areWorkspaceRowItemPropsEqual);

function useSidebarWorkspaceEntry(
  workspaceKey: string,
  entriesStore: SidebarEntriesStore,
): SidebarWorkspaceEntry | null {
  const subscribe = useCallback(
    (listener: () => void) => entriesStore.subscribeKeys([workspaceKey], listener),
    [entriesStore, workspaceKey],
  );
  const getSnapshot = useCallback(
    () => entriesStore.getEntry(workspaceKey) ?? null,
    [entriesStore, workspaceKey],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function useSidebarProjectEntries(
  workspaces: readonly SidebarWorkspacePlacement[],
  entriesStore: SidebarEntriesStore,
): ReadonlyMap<string, SidebarWorkspaceEntry> {
  const snapshotRef = useRef<{
    workspaces: readonly SidebarWorkspacePlacement[];
    entries: ReadonlyMap<string, SidebarWorkspaceEntry>;
    result: ReadonlyMap<string, SidebarWorkspaceEntry>;
  } | null>(null);

  const keys = useMemo(() => workspaces.map((workspace) => workspace.workspaceKey), [workspaces]);
  const subscribe = useCallback(
    (listener: () => void) => entriesStore.subscribeKeys(keys, listener),
    [entriesStore, keys],
  );
  const getSnapshot = useCallback(() => {
    const current = entriesStore.getSnapshot();
    const prev = snapshotRef.current;
    if (
      prev &&
      prev.workspaces === workspaces &&
      (prev.entries === current ||
        workspaces.every(
          (workspace) =>
            prev.entries.get(workspace.workspaceKey) === current.get(workspace.workspaceKey),
        ))
    ) {
      return prev.result;
    }
    const next = new Map<string, SidebarWorkspaceEntry>();
    for (const workspace of workspaces) {
      const entry = current.get(workspace.workspaceKey);
      if (entry) {
        next.set(workspace.workspaceKey, entry);
      }
    }
    snapshotRef.current = { workspaces, entries: current, result: next };
    return next;
  }, [entriesStore, workspaces]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

type LabelledWorkspaceRowItemProps = Omit<WorkspaceRowItemProps, "workspaceEntry"> & {
  entriesStore: SidebarEntriesStore;
};

function LabelledWorkspaceRowItem({
  entriesStore,
  workspace,
  ...rest
}: LabelledWorkspaceRowItemProps) {
  const workspaceEntry = useSidebarWorkspaceEntry(workspace.workspaceKey, entriesStore);
  return <WorkspaceRowItem workspace={workspace} workspaceEntry={workspaceEntry} {...rest} />;
}

function areLabelledWorkspaceRowItemPropsEqual(
  previous: LabelledWorkspaceRowItemProps,
  next: LabelledWorkspaceRowItemProps,
): boolean {
  return previous.entriesStore === next.entriesStore && areRowItemSharedPropsEqual(previous, next);
}

const MemoLabelledWorkspaceRowItem = memo(
  LabelledWorkspaceRowItem,
  areLabelledWorkspaceRowItemPropsEqual,
);

function WorkspaceRow({
  workspaceEntry,
  hostBadge,
  leadingProjectName,
  leadingProjectIconDataUri,
  shortcutNumber,
  showShortcutBadge,
  onPress,
  drag,
  isDragging,
  dragHandleProps,
  canCopyBranchName,
  canPin,
  onToggleWorkspacePin,
  matchedAgent = null,
  reserveIdleStatusIndicatorSpace = true,
  isCreating = false,
  selected,
}: {
  workspaceEntry: SidebarWorkspaceEntry | null;
  hostBadge?: HostBadgeModel | null;
  leadingProjectName?: string | null;
  leadingProjectIconDataUri?: string | null;
  shortcutNumber: number | null;
  showShortcutBadge: boolean;
  onPress: () => void;
  drag?: () => void;
  isDragging: boolean;
  dragHandleProps?: DraggableListDragHandleProps;
  canCopyBranchName: boolean;
  canPin: boolean;
  onToggleWorkspacePin: ToggleSidebarWorkspacePin;
  matchedAgent?: CommandCenterWorkspaceAgent | null;
  reserveIdleStatusIndicatorSpace?: boolean;
  isCreating?: boolean;
  selected: boolean;
}) {
  if (!workspaceEntry) {
    return null;
  }

  return (
    <WorkspaceRowWithMenu
      workspace={workspaceEntry}
      hostBadge={hostBadge}
      leadingProjectName={leadingProjectName}
      leadingProjectIconDataUri={leadingProjectIconDataUri}
      selected={selected}
      shortcutNumber={shortcutNumber}
      showShortcutBadge={showShortcutBadge}
      onPress={onPress}
      drag={drag}
      isDragging={isDragging}
      dragHandleProps={dragHandleProps}
      canCopyBranchName={canCopyBranchName}
      canPin={canPin}
      onToggleWorkspacePin={onToggleWorkspacePin}
      matchedAgent={matchedAgent}
      reserveIdleStatusIndicatorSpace={reserveIdleStatusIndicatorSpace}
      isCreating={isCreating}
    />
  );
}

function ProjectBlock({
  project,
  entriesStore,
  collapsed,
  displayName,
  iconDataUri,
  selectionEnabled,
  showShortcutBadges,
  shortcutIndexByWorkspaceKey,
  onToggleCollapsed,
  hasActiveSearchQuery,
  workspacesExpanded,
  onToggleWorkspacesExpanded,
  onWorkspacePress,
  parentGestureRef,
  onWorkspaceReorder,
  useNestable,
  dragGestureHostActive,
  manualSort,
  onWorktreeCreated,
  drag,
  isDragging,
  dragHandleProps,
  creatingWorkspaceIds,
  activeWorkspaceSelection,
  hostBadgeByServerId,
  supportsMultiplicityByServerId,
  supportsPinningByServerId,
  onToggleWorkspacePin,
  matchedAgentByWorkspaceKey,
}: {
  project: SidebarProjectEntry;
  entriesStore: SidebarEntriesStore;
  collapsed: boolean;
  displayName: string;
  iconDataUri: string | null;
  selectionEnabled: boolean;
  showShortcutBadges: boolean;
  shortcutIndexByWorkspaceKey: Map<string, number>;
  onToggleCollapsed: (projectViewKey: string) => void;
  hasActiveSearchQuery: boolean;
  /** "Show more" on this project's workspaces, owned by the list so a drop's remount keeps it. */
  workspacesExpanded: boolean;
  onToggleWorkspacesExpanded: (projectViewKey: string) => void;
  onWorkspacePress?: () => void;
  parentGestureRef?: MutableRefObject<GestureType | undefined>;
  onWorkspaceReorder: (
    projectViewKey: string,
    workspaces: SidebarWorkspacePlacement[],
    movedKey: string,
  ) => void;
  useNestable: boolean;
  dragGestureHostActive?: boolean;
  manualSort: boolean;
  onWorktreeCreated?: (workspaceId: string) => void;
  drag?: () => void;
  isDragging: boolean;
  dragHandleProps?: DraggableListDragHandleProps;
  creatingWorkspaceIds: ReadonlySet<string>;
  activeWorkspaceSelection: ActiveWorkspaceSelection | null;
  hostBadgeByServerId: ReadonlyMap<string, HostBadgeModel>;
  supportsMultiplicityByServerId: ReadonlyMap<string, boolean>;
  supportsPinningByServerId: ReadonlyMap<string, boolean>;
  onToggleWorkspacePin: ToggleSidebarWorkspacePin;
  matchedAgentByWorkspaceKey: ReadonlyMap<string, CommandCenterWorkspaceAgent>;
}) {
  const workspaceEntriesByKey = useSidebarProjectEntries(project.workspaces, entriesStore);
  const groupReveal = useSidebarGroupReveal();
  const visibilityPolicy = useMemo(
    () => createWorkspaceVisibilityPolicy<SidebarWorkspacePlacement>(workspaceEntriesByKey),
    [workspaceEntriesByKey],
  );
  const {
    leadingItem: leadingWorkspace,
    visibleItems: visibleWorkspaces,
    canToggle: canToggleWorkspaces,
    hiddenCount: hiddenWorkspaceCount,
  } = useLimitedSidebarGroup({
    items: project.workspaces,
    selection: selectionEnabled ? activeWorkspaceSelection : null,
    expanded: workspacesExpanded,
    collapsed,
    policy: visibilityPolicy,
  });
  const activeServerId = activeWorkspaceSelection?.serverId ?? null;
  const activeHostStatus = useHostRuntimeConnectionStatus(activeServerId ?? "");
  const preferredServerId = activeHostStatus === "online" ? activeServerId : null;
  const rowModel = useMemo(
    () =>
      buildSidebarProjectRowModel({
        project,
        collapsed,
        supportsMultiplicityByServerId,
        preferredServerId,
      }),
    [collapsed, preferredServerId, project, supportsMultiplicityByServerId],
  );

  // Collapsed rows hide their workspace rows, so the project row carries the most urgent
  // status among them; expanded rows leave the signal to the child rows themselves.
  const aggregateStatusBucket = useSidebarProjectStatusBucket({
    workspaces: project.workspaces,
    enabled: collapsed,
  });

  const renderWorkspaceRow = useCallback(
    (
      item: SidebarWorkspacePlacement,
      input?: {
        drag?: () => void;
        isDragging?: boolean;
        dragHandleProps?: DraggableListDragHandleProps;
      },
    ) => {
      return (
        <MemoWorkspaceRowItem
          key={item.workspaceKey}
          workspace={item}
          workspaceEntry={workspaceEntriesByKey.get(item.workspaceKey) ?? null}
          hostBadge={hostBadgeByServerId.get(item.serverId) ?? null}
          shortcutNumber={shortcutIndexByWorkspaceKey.get(item.workspaceKey) ?? null}
          showShortcutBadge={showShortcutBadges}
          canCopyBranchName={project.projectKind === "git"}
          canPin={supportsPinningByServerId.get(item.serverId) === true}
          onToggleWorkspacePin={onToggleWorkspacePin}
          matchedAgent={matchedAgentByWorkspaceKey.get(item.workspaceKey) ?? null}
          isCreating={creatingWorkspaceIds.has(item.workspaceId)}
          selectionEnabled={selectionEnabled}
          activeWorkspaceSelection={activeWorkspaceSelection}
          onWorkspacePress={onWorkspacePress}
          drag={input?.drag}
          isDragging={input?.isDragging}
          dragHandleProps={input?.dragHandleProps}
        />
      );
    },
    [
      project.projectKind,
      onToggleWorkspacePin,
      matchedAgentByWorkspaceKey,
      supportsPinningByServerId,
      activeWorkspaceSelection,
      creatingWorkspaceIds,
      hostBadgeByServerId,
      onWorkspacePress,
      selectionEnabled,
      shortcutIndexByWorkspaceKey,
      showShortcutBadges,
      workspaceEntriesByKey,
    ],
  );

  const renderWorkspace = useCallback(
    ({
      item,
      drag: workspaceDrag,
      isActive,
      dragHandleProps: workspaceDragHandleProps,
    }: DraggableRenderItemInfo<SidebarWorkspacePlacement>) => {
      return renderWorkspaceRow(item, {
        drag: workspaceDrag,
        isDragging: isActive,
        dragHandleProps: workspaceDragHandleProps,
      });
    },
    [renderWorkspaceRow],
  );

  const handleWorkspaceDragEnd = useCallback(
    (workspaces: SidebarWorkspacePlacement[], movedKey: string) => {
      onWorkspaceReorder(project.viewKey, workspaces, movedKey);
    },
    [onWorkspaceReorder, project.viewKey],
  );

  const { isRemoving: isRemovingProject, removeProject: handleRemoveProject } = useRemoveProject({
    displayName,
    hosts: project.hosts,
  });

  const handleToggleCollapsed = useCallback(() => {
    if (collapsed) groupReveal.expanding();
    onToggleCollapsed(project.viewKey);
  }, [collapsed, groupReveal, onToggleCollapsed, project.viewKey]);

  const handleToggleWorkspacesExpanded = useCallback(() => {
    onToggleWorkspacesExpanded(project.viewKey);
  }, [onToggleWorkspacesExpanded, project.viewKey]);

  const revealNeedsWorkspaceRow = useSidebarRevealStore(
    (state) =>
      platformIsNative &&
      manualSort &&
      visibleWorkspaces.some((row) => row.workspaceKey === state.request?.workspaceKey),
  );

  let projectChildren = null;
  if (collapsed) {
    projectChildren = leadingWorkspace ? (
      <View
        testID={`sidebar-workspace-list-${project.viewKey}`}
        style={styles.workspaceListContainer}
      >
        {renderWorkspaceRow(leadingWorkspace)}
      </View>
    ) : null;
  } else {
    if (project.workspaces.length > 0) {
      const leadingWorkspaceRow = leadingWorkspace ? renderWorkspaceRow(leadingWorkspace) : null;
      projectChildren = (
        <>
          {manualSort ? (
            <>
              {leadingWorkspaceRow}
              <DraggableList
                testID={`sidebar-workspace-list-${project.viewKey}`}
                data={visibleWorkspaces}
                keyExtractor={workspaceKeyExtractor}
                renderItem={renderWorkspace}
                onDragEnd={handleWorkspaceDragEnd}
                extraData={activeWorkspaceSelectionKey(activeWorkspaceSelection)}
                scrollEnabled={false}
                useDragHandle
                nestable={useNestable}
                renderOffscreenRows={revealNeedsWorkspaceRow}
                simultaneousGestureRef={parentGestureRef}
                gestureHostPresented={dragGestureHostActive}
                containerStyle={styles.workspaceListContainer}
              />
            </>
          ) : (
            <View
              testID={`sidebar-workspace-list-${project.viewKey}`}
              style={styles.workspaceListContainer}
            >
              {leadingWorkspaceRow}
              {visibleWorkspaces.map((item) => renderWorkspaceRow(item))}
            </View>
          )}
          {!hasActiveSearchQuery && canToggleWorkspaces ? (
            <SidebarShowMoreLink
              expanded={workspacesExpanded}
              hiddenCount={hiddenWorkspaceCount}
              onPress={handleToggleWorkspacesExpanded}
              testID={`sidebar-project-show-more-${project.viewKey}`}
            />
          ) : null}
        </>
      );
    } else if (rowModel.trailingAction.kind === "new_workspace") {
      projectChildren = (
        <NewWorkspaceGhostRow
          project={project}
          displayName={displayName}
          worktreeTarget={rowModel.trailingAction.target}
          onWorkspacePress={onWorkspacePress}
        />
      );
    }
  }

  return (
    <View
      ref={groupReveal.ref}
      onLayout={groupReveal.onLayout}
      collapsable={false}
      role="group"
      accessibilityLabel={displayName}
      style={sidebarGroupStyles.block}
    >
      <ProjectHeaderRow
        project={project}
        displayName={displayName}
        iconDataUri={iconDataUri}
        statusBucket={aggregateStatusBucket}
        selected={false}
        chevron={rowModel.chevron}
        onPress={handleToggleCollapsed}
        worktreeTarget={
          rowModel.trailingAction.kind === "new_workspace" ? rowModel.trailingAction.target : null
        }
        onWorkspacePress={onWorkspacePress}
        onWorktreeCreated={onWorktreeCreated}
        drag={drag}
        isDragging={isDragging}
        isArchiving={isRemovingProject}
        menuController={null}
        onRemoveProject={handleRemoveProject}
        removeProjectStatus={isRemovingProject ? "pending" : "idle"}
        dragHandleProps={dragHandleProps}
      />

      {projectChildren}
    </View>
  );
}

type ProjectBlockProps = Parameters<typeof ProjectBlock>[0];

// oxlint-disable-next-line complexity
function areProjectBlockPropsEqual(previous: ProjectBlockProps, next: ProjectBlockProps): boolean {
  return (
    previous.project === next.project &&
    previous.entriesStore === next.entriesStore &&
    previous.collapsed === next.collapsed &&
    previous.displayName === next.displayName &&
    previous.iconDataUri === next.iconDataUri &&
    previous.selectionEnabled === next.selectionEnabled &&
    previous.showShortcutBadges === next.showShortcutBadges &&
    projectShortcutBadgesEqual(previous, next) &&
    previous.hostBadgeByServerId === next.hostBadgeByServerId &&
    previous.supportsMultiplicityByServerId === next.supportsMultiplicityByServerId &&
    previous.supportsPinningByServerId === next.supportsPinningByServerId &&
    previous.onToggleWorkspacePin === next.onToggleWorkspacePin &&
    previous.matchedAgentByWorkspaceKey === next.matchedAgentByWorkspaceKey &&
    previous.onToggleCollapsed === next.onToggleCollapsed &&
    previous.hasActiveSearchQuery === next.hasActiveSearchQuery &&
    previous.workspacesExpanded === next.workspacesExpanded &&
    previous.onToggleWorkspacesExpanded === next.onToggleWorkspacesExpanded &&
    previous.onWorkspacePress === next.onWorkspacePress &&
    previous.parentGestureRef === next.parentGestureRef &&
    previous.onWorkspaceReorder === next.onWorkspaceReorder &&
    previous.useNestable === next.useNestable &&
    previous.dragGestureHostActive === next.dragGestureHostActive &&
    previous.manualSort === next.manualSort &&
    previous.onWorktreeCreated === next.onWorktreeCreated &&
    previous.drag === next.drag &&
    previous.isDragging === next.isDragging &&
    previous.dragHandleProps === next.dragHandleProps &&
    previous.creatingWorkspaceIds === next.creatingWorkspaceIds &&
    previous.activeWorkspaceSelection?.serverId === next.activeWorkspaceSelection?.serverId &&
    areProjectBlockSelectionsEqual(previous, next)
  );
}

function projectShortcutBadgesEqual(previous: ProjectBlockProps, next: ProjectBlockProps): boolean {
  if (
    !next.showShortcutBadges ||
    previous.shortcutIndexByWorkspaceKey === next.shortcutIndexByWorkspaceKey
  )
    return true;
  return next.project.workspaces.every(
    ({ workspaceKey }) =>
      previous.shortcutIndexByWorkspaceKey.get(workspaceKey) ===
      next.shortcutIndexByWorkspaceKey.get(workspaceKey),
  );
}

function areProjectBlockSelectionsEqual(
  previous: ProjectBlockProps,
  next: ProjectBlockProps,
): boolean {
  const previousActive = isProjectSelectedByRoute({
    selection: previous.activeWorkspaceSelection,
    project: previous.project,
    enabled: previous.selectionEnabled,
  });
  const nextActive = isProjectSelectedByRoute({
    selection: next.activeWorkspaceSelection,
    project: next.project,
    enabled: next.selectionEnabled,
  });
  if (previousActive !== nextActive) {
    return false;
  }
  if (!previousActive) {
    return true;
  }
  return (
    activeWorkspaceSelectionKey(previous.activeWorkspaceSelection) ===
    activeWorkspaceSelectionKey(next.activeWorkspaceSelection)
  );
}

const MemoProjectBlock = memo(ProjectBlock, areProjectBlockPropsEqual);

export function SidebarWorkspaceList({
  workspaceGroups,
  projectIconTargets,
  pinnedGroups,
  projects,
  hasProjectsBeforeFilter,
  hasActiveProjectFilter,
  hasActiveSearchQuery = false,
  matchedAgentByWorkspaceKey = EMPTY_MATCHED_AGENTS,
  entriesStore,
  workspaceEntriesByKey,
  collapsedProjectKeys,
  onToggleProjectCollapsed,
  shortcutIndexByWorkspaceKey,
  groupMode,
  isRefreshing: _isRefreshing = false,
  onRefresh: _onRefresh,
  onWorkspacePress,
  onAddProject,
  onImportSession,
  parentGestureRef,
  dragGestureHostActive,
  leading,
}: SidebarWorkspaceListProps) {
  const toast = useToast();
  const { t } = useTranslation();
  useEffect(
    () =>
      observeOrderErrors((error) => {
        toast.error(t(`sharedOrdering.${error.kind}`));
      }),
    [toast, t],
  );
  const pathname = usePathname();
  const hosts = useHosts();
  // The height the list and Archived share: Archived may take half of it.
  const [space, setSpace] = useState<number | null>(null);
  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    setSpace(event.nativeEvent.layout.height);
  }, []);
  const rowItems = useSidebarRowItems();
  const isCompact = useIsCompactFormFactor();
  const { toasts: toastsEnd } = useSidebarListBottomInsets();
  const toastAreaStyle = useMemo(() => [styles.toastArea, { bottom: toastsEnd }], [toastsEnd]);
  // Host badge visibility is a lattice, not three competing switches: this gate is the global
  // "off", `shouldShowSidebarHostLabels` is the automatic "there is only one host so it says
  // nothing", and each host's own `badgeDisplay` decides name vs icon vs hidden. Turning the
  // item off here removes the badge everywhere; leaving it on defers to the per-host setting.
  const hostBadgeByServerId = useHostBadges({
    enabled: rowItems.host && shouldShowSidebarHostLabels(projects),
  });
  const serverIds = useMemo(() => hosts.map((host) => host.serverId), [hosts]);
  const supportsMultiplicityByServerId = useHostFeatureMap(serverIds, "workspaceMultiplicity");
  const supportsPinningByServerId = useHostFeatureMap(serverIds, "workspacePinning");
  const onToggleWorkspacePin = useSidebarWorkspacePinController();
  const getPinnedWorkspaceOrder = useSidebarOrderStore((state) => state.getPinnedWorkspaceOrder);
  const setPinnedWorkspaceOrder = useSidebarOrderStore((state) => state.setPinnedWorkspaceOrder);
  const handlePinnedWorkspaceReorder = useCallback(
    (reorderedWorkspaces: SidebarWorkspacePlacement[], movedKey: string) => {
      const reorderedWorkspaceKeys = reorderedWorkspaces.map((workspace) => workspace.workspaceKey);
      const currentOrder = getPinnedWorkspaceOrder();
      if (
        !hasVisibleOrderChanged({
          currentOrder,
          reorderedVisibleKeys: reorderedWorkspaceKeys,
        })
      ) {
        return;
      }

      setPinnedWorkspaceOrder({
        keys: mergeWithRemainder({
          currentOrder,
          reorderedVisibleKeys: reorderedWorkspaceKeys,
        }),
        gesture: { userInitiated: true, movedKey },
      });
    },
    [getPinnedWorkspaceOrder, setPinnedWorkspaceOrder],
  );
  // One fetch, one map, every mode — project mode paints icons on its headers and status mode
  // paints them on each row, all keyed by `projectViewKey`. The targets come from the projection
  // that produced the rows, so the question "what is on screen" is answered once.
  const projectIconByProjectViewKey = useProjectIcons({ projects: projectIconTargets });

  const handleSubmitFirstMatch = useCallback(() => {
    if (!hasActiveSearchQuery) return;
    let firstTarget: { serverId: string; workspaceId: string; workspaceKey: string } | undefined =
      pinnedGroups.pinnedChats[0];
    if (!firstTarget && groupMode === "project") {
      firstTarget = pinnedGroups.unpinnedProjects.find((project) => project.workspaces.length > 0)
        ?.workspaces[0];
    }
    if (!firstTarget && groupMode !== "project") {
      firstTarget = workspaceGroups.find((group) => group.rows.length > 0)?.rows[0];
    }
    if (!firstTarget?.serverId) return;
    const matchedAgent = matchedAgentByWorkspaceKey.get(firstTarget.workspaceKey);
    if (matchedAgent) {
      navigateToAgent({ serverId: firstTarget.serverId, agentId: matchedAgent.id });
    } else {
      navigateToWorkspace({ serverId: firstTarget.serverId, workspaceId: firstTarget.workspaceId });
    }
    onWorkspacePress?.();
  }, [
    groupMode,
    hasActiveSearchQuery,
    matchedAgentByWorkspaceKey,
    onWorkspacePress,
    pinnedGroups.pinnedChats,
    pinnedGroups.unpinnedProjects,
    workspaceGroups,
  ]);
  const compactFilterBar = useMemo(
    () => (isCompact ? <SidebarFilterBar compact onSubmitMatch={handleSubmitFirstMatch} /> : null),
    [handleSubmitFirstMatch, isCompact],
  );

  // A filter that matches nothing swaps the list's body and nothing above it. It used to replace
  // this whole subtree, which unmounted the header — and the header is where the display menu's
  // trigger lives, so filtering the last row away closed the menu you were filtering from.
  //
  // Background visibility can also hide the last project. Keep the header mounted
  // whenever a local filter empties an otherwise populated directory, so users can
  // reach the display menu to reveal their work again.
  const sidebarFilterEmpty = hasProjectsBeforeFilter && projects.length === 0;

  // Project mode is the one that keeps its project headers; every other grouping mode is a flat
  // list of grouped rows, so a new mode lands in the grouped branch rather than silently in this
  // one's `else`.
  const content =
    groupMode !== "project" ? (
      <SidebarGroupedModeList
        workspaceGroups={workspaceGroups}
        pinnedGroups={pinnedGroups}
        workspaceEntriesByKey={workspaceEntriesByKey}
        projectIconByProjectViewKey={projectIconByProjectViewKey}
        shortcutIndexByWorkspaceKey={shortcutIndexByWorkspaceKey}
        onWorkspacePress={onWorkspacePress}
        hostBadgeByServerId={hostBadgeByServerId}
        supportsPinningByServerId={supportsPinningByServerId}
        onToggleWorkspacePin={onToggleWorkspacePin}
        onPinnedWorkspaceReorder={handlePinnedWorkspaceReorder}
        sidebarFilterEmpty={sidebarFilterEmpty}
        hasActiveSearchQuery={hasActiveSearchQuery}
        matchedAgentByWorkspaceKey={matchedAgentByWorkspaceKey}
        parentGestureRef={parentGestureRef}
        dragGestureHostActive={dragGestureHostActive}
        leading={leading}
        filterBar={compactFilterBar}
      />
    ) : (
      <ProjectModeList
        projects={projects}
        pinnedGroups={pinnedGroups}
        entriesStore={entriesStore}
        projectIconByProjectViewKey={projectIconByProjectViewKey}
        collapsedProjectKeys={collapsedProjectKeys}
        onToggleProjectCollapsed={onToggleProjectCollapsed}
        shortcutIndexByWorkspaceKey={shortcutIndexByWorkspaceKey}
        onWorkspacePress={onWorkspacePress}
        onAddProject={onAddProject}
        onImportSession={onImportSession}
        sidebarFilterEmpty={sidebarFilterEmpty}
        hasActiveProjectFilter={hasActiveProjectFilter}
        hasActiveSearchQuery={hasActiveSearchQuery}
        matchedAgentByWorkspaceKey={matchedAgentByWorkspaceKey}
        parentGestureRef={parentGestureRef}
        dragGestureHostActive={dragGestureHostActive}
        pathname={pathname}
        hostBadgeByServerId={hostBadgeByServerId}
        supportsMultiplicityByServerId={supportsMultiplicityByServerId}
        supportsPinningByServerId={supportsPinningByServerId}
        onToggleWorkspacePin={onToggleWorkspacePin}
        onPinnedWorkspaceReorder={handlePinnedWorkspaceReorder}
        leading={leading}
        filterBar={compactFilterBar}
      />
    );

  // Archived sits outside the scroll, so it stays above the footer at every scroll position. The
  // toast stage ends on Archived's top edge, so a toast never covers it. A phone reaches Archived
  // from its More sheet instead, and its toasts end above the controls floating over the list.
  return (
    <View style={styles.container} onLayout={handleLayout}>
      {!isCompact ? <SidebarFilterBar onSubmitMatch={handleSubmitFirstMatch} /> : null}
      <View style={styles.listArea}>
        <SidebarRevealRowRegistryProvider>{content}</SidebarRevealRowRegistryProvider>
      </View>
      {isCompact ? (
        <View style={toastAreaStyle} pointerEvents="box-none">
          <SidebarToastStage />
        </View>
      ) : (
        <SidebarArchivedGroup
          space={space}
          hostBadgeByServerId={hostBadgeByServerId}
          onNavigate={onWorkspacePress}
        >
          <SidebarToastStage />
        </SidebarArchivedGroup>
      )}
    </View>
  );
}

/**
 * Every grouping mode except project: the rows are grouped by something that is not a project, so
 * each row carries its own project icon. Named for what it does rather than for the first mode
 * that needed it — `SidebarStatusModeWrapper` is what made a label-mode reader believe the data
 * above it was status-only.
 */
function SidebarGroupedModeList({
  workspaceGroups,
  pinnedGroups,
  workspaceEntriesByKey,
  projectIconByProjectViewKey,
  shortcutIndexByWorkspaceKey: _projectShortcutIndex,
  onWorkspacePress,
  hostBadgeByServerId,
  supportsPinningByServerId,
  onToggleWorkspacePin,
  onPinnedWorkspaceReorder,
  sidebarFilterEmpty,
  hasActiveSearchQuery,
  matchedAgentByWorkspaceKey,
  parentGestureRef,
  dragGestureHostActive,
  leading,
  filterBar,
}: {
  workspaceGroups: SidebarWorkspaceGroup[];
  pinnedGroups: PinnedSidebarGroups;
  workspaceEntriesByKey: ReadonlyMap<string, SidebarWorkspaceEntry>;
  projectIconByProjectViewKey: ReadonlyMap<string, string | null>;
  shortcutIndexByWorkspaceKey: Map<string, number>;
  onWorkspacePress?: () => void;
  hostBadgeByServerId: ReadonlyMap<string, HostBadgeModel>;
  supportsPinningByServerId: ReadonlyMap<string, boolean>;
  onToggleWorkspacePin: ToggleSidebarWorkspacePin;
  onPinnedWorkspaceReorder: (workspaces: SidebarWorkspacePlacement[], movedKey: string) => void;
  sidebarFilterEmpty: boolean;
  hasActiveSearchQuery: boolean;
  matchedAgentByWorkspaceKey: ReadonlyMap<string, CommandCenterWorkspaceAgent>;
  parentGestureRef?: MutableRefObject<GestureType | undefined>;
  dragGestureHostActive?: boolean;
  leading?: ReactNode;
  filterBar?: ReactNode;
}) {
  const showShortcutBadges = useShowShortcutBadges();
  const pinnedWorkspaces = useMemo(
    () =>
      pinnedGroups.pinnedChats.flatMap((workspace) => {
        const entry = workspaceEntriesByKey.get(workspace.workspaceKey);
        return entry ? [entry] : [];
      }),
    [pinnedGroups.pinnedChats, workspaceEntriesByKey],
  );

  return (
    <SidebarStatusWorkspaceList
      groups={workspaceGroups}
      pinnedWorkspaces={pinnedWorkspaces}
      projectIconByProjectViewKey={projectIconByProjectViewKey}
      shortcutIndexByWorkspaceKey={_projectShortcutIndex}
      showShortcutBadges={showShortcutBadges}
      onWorkspacePress={onWorkspacePress}
      hostBadgeByServerId={hostBadgeByServerId}
      supportsPinningByServerId={supportsPinningByServerId}
      onToggleWorkspacePin={onToggleWorkspacePin}
      onPinnedWorkspaceReorder={onPinnedWorkspaceReorder}
      sidebarFilterEmpty={sidebarFilterEmpty}
      hasActiveSearchQuery={hasActiveSearchQuery}
      matchedAgentByWorkspaceKey={matchedAgentByWorkspaceKey}
      parentGestureRef={parentGestureRef}
      dragGestureHostActive={dragGestureHostActive}
      leading={leading}
      filterBar={filterBar}
    />
  );
}

function resolveWorkspacesSectionLayout({
  projectCount,
  unpinnedProjectCount,
  hasActiveHostFilter,
  hasActiveProjectFilter,
  hasActiveSearchQuery,
  sidebarFilterEmpty,
}: {
  projectCount: number;
  unpinnedProjectCount: number;
  hasActiveHostFilter: boolean;
  hasActiveProjectFilter: boolean;
  hasActiveSearchQuery: boolean;
  sidebarFilterEmpty: boolean;
}): { showHeader: boolean; firstItem: "row" | "groupHeader" } {
  return {
    showHeader:
      projectCount === 0 ||
      unpinnedProjectCount > 0 ||
      hasActiveHostFilter ||
      hasActiveProjectFilter ||
      hasActiveSearchQuery ||
      sidebarFilterEmpty,
    firstItem: sidebarFilterEmpty || projectCount === 0 ? "row" : "groupHeader",
  };
}

function ProjectModeList({
  projects,
  pinnedGroups,
  entriesStore,
  projectIconByProjectViewKey,
  collapsedProjectKeys,
  onToggleProjectCollapsed,
  shortcutIndexByWorkspaceKey,
  onWorkspacePress,
  onAddProject,
  onImportSession,
  sidebarFilterEmpty,
  hasActiveProjectFilter,
  hasActiveSearchQuery = false,
  matchedAgentByWorkspaceKey = EMPTY_MATCHED_AGENTS,
  parentGestureRef,
  dragGestureHostActive,
  pathname,
  hostBadgeByServerId,
  supportsMultiplicityByServerId,
  supportsPinningByServerId,
  onToggleWorkspacePin,
  onPinnedWorkspaceReorder,
  leading,
  filterBar,
}: Omit<
  SidebarWorkspaceListProps,
  | "workspaceGroups"
  | "workspaceEntriesByKey"
  | "projectIconTargets"
  | "groupMode"
  | "hasProjectsBeforeFilter"
  | "isRefreshing"
  | "onRefresh"
> & {
  /** Swaps the list body for the label filter's empty state. Never the header above it. */
  sidebarFilterEmpty: boolean;
  projectIconByProjectViewKey: ReadonlyMap<string, string | null>;
  pathname: string;
  hostBadgeByServerId: ReadonlyMap<string, HostBadgeModel>;
  supportsMultiplicityByServerId: ReadonlyMap<string, boolean>;
  supportsPinningByServerId: ReadonlyMap<string, boolean>;
  onToggleWorkspacePin: ToggleSidebarWorkspacePin;
  onPinnedWorkspaceReorder: (workspaces: SidebarWorkspacePlacement[], movedKey: string) => void;
  filterBar?: ReactNode;
}) {
  const { t } = useTranslation();
  const hasActiveHostFilter = useSidebarViewStore((state) => state.hostFilters.length > 0);
  const [creatingWorkspaceIds, setCreatingWorkspaceIds] = useState<Set<string>>(() => new Set());
  const creatingWorkspaceTimeoutsRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(
    new Map(),
  );
  const showShortcutBadges = useShowShortcutBadges();
  const pinnedCollapsed = useSidebarCollapsedSectionsStore((state) => state.collapsedPinned);
  const togglePinnedCollapsed = useSidebarCollapsedSectionsStore(
    (state) => state.togglePinnedCollapsed,
  );
  const workspacesCollapsed = useSidebarCollapsedSectionsStore(
    (state) => state.collapsedWorkspaces,
  );

  const manualSort = useSidebarViewStore((state) => state.workspaceSort === "manual");
  const getWorkspaceOrder = useSidebarOrderStore((state) => state.getWorkspaceOrder);
  const setWorkspaceOrder = useSidebarOrderStore((state) => state.setWorkspaceOrder);
  const getProjectOrder = useSidebarOrderStore((state) => state.getProjectOrder);
  const setProjectOrder = useSidebarOrderStore((state) => state.setProjectOrder);

  const selectionEnabled = useSidebarWorkspaceHighlightEnabled(pathname);
  const activeWorkspaceSelection = useSidebarSelectedWorkspace();
  const { pinnedChats, unpinnedProjects } = pinnedGroups;
  const [pinnedChatsExpanded, setPinnedChatsExpanded] = useState(false);
  const togglePinnedChatsExpanded = useCallback(
    () => setPinnedChatsExpanded((current) => !current),
    [],
  );
  const [expandedProjectKeys, setExpandedProjectKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const toggleProjectWorkspacesExpanded = useCallback((projectViewKey: string) => {
    setExpandedProjectKeys((current) => {
      const next = new Set(current);
      if (!next.delete(projectViewKey)) next.add(projectViewKey);
      return next;
    });
  }, []);
  const effectivePinnedCollapsed = pinnedCollapsed && !hasActiveSearchQuery;
  const effectiveWorkspacesCollapsed = workspacesCollapsed && !hasActiveSearchQuery;
  const {
    leadingItem: leadingPinnedChat,
    visibleItems: visiblePinnedChats,
    canToggle: canTogglePinnedChats,
    hiddenCount: hiddenPinnedChatCount,
  } = useLimitedSidebarGroup({
    items: pinnedChats,
    selection: selectionEnabled ? activeWorkspaceSelection : null,
    expanded: pinnedChatsExpanded || hasActiveSearchQuery,
    collapsed: effectivePinnedCollapsed,
  });
  const workspacesPeek = useMemo(
    () =>
      effectiveWorkspacesCollapsed
        ? selectCollapsedRow(
            unpinnedProjects.flatMap((project) => project.workspaces),
            selectionEnabled ? activeWorkspaceSelection : null,
          )
        : null,
    [activeWorkspaceSelection, effectiveWorkspacesCollapsed, selectionEnabled, unpinnedProjects],
  );

  const visibleOrderInputRef = useRef({
    workspacesCollapsed: effectiveWorkspacesCollapsed,
    workspacesPeek,
    leadingPinnedChat,
    visiblePinnedChats,
    unpinnedProjects,
    collapsedProjectKeys,
    expandedProjectKeys,
    hasActiveSearchQuery,
    selectionEnabled,
    activeWorkspaceSelection,
    entriesStore,
  });
  visibleOrderInputRef.current = {
    workspacesCollapsed: effectiveWorkspacesCollapsed,
    workspacesPeek,
    leadingPinnedChat,
    visiblePinnedChats,
    unpinnedProjects,
    collapsedProjectKeys,
    expandedProjectKeys,
    hasActiveSearchQuery,
    selectionEnabled,
    activeWorkspaceSelection,
    entriesStore,
  };

  useEffect(() => {
    return registerSidebarVisibleWorkspaceKeysReader(() => {
      const current = visibleOrderInputRef.current;
      const keys: string[] = [];
      if (current.leadingPinnedChat) keys.push(current.leadingPinnedChat.workspaceKey);
      for (const item of current.visiblePinnedChats) {
        keys.push(item.workspaceKey);
      }
      if (current.workspacesPeek) {
        keys.push(current.workspacesPeek.workspaceKey);
        return keys;
      }
      if (current.workspacesCollapsed) return keys;
      const policy = createWorkspaceVisibilityPolicy<SidebarWorkspacePlacement>(
        current.entriesStore.getSnapshot(),
      );
      const selection = current.selectionEnabled ? current.activeWorkspaceSelection : null;
      for (const project of current.unpinnedProjects) {
        const { leadingItem, visibleItems } = selectSidebarGroupVisibility({
          items: project.workspaces,
          selection,
          expanded:
            current.hasActiveSearchQuery || current.expandedProjectKeys.has(project.viewKey),
          collapsed:
            !current.hasActiveSearchQuery && current.collapsedProjectKeys.has(project.viewKey),
          policy,
        });
        if (leadingItem) keys.push(leadingItem.workspaceKey);
        for (const item of visibleItems) {
          keys.push(item.workspaceKey);
        }
      }
      return keys;
    });
  }, []);
  useEffect(() => {
    const timeouts = creatingWorkspaceTimeoutsRef.current;
    return () => {
      for (const timeout of timeouts.values()) {
        clearTimeout(timeout);
      }
      timeouts.clear();
    };
  }, []);

  useEffect(() => {
    if (creatingWorkspaceIds.size === 0) {
      return;
    }

    const visibleWorkspaceIds = new Set<string>();
    for (const project of projects) {
      for (const workspace of project.workspaces) {
        visibleWorkspaceIds.add(workspace.workspaceId);
      }
    }

    const removedWorkspaceIds = Array.from(creatingWorkspaceIds).filter(
      (workspaceId) => !visibleWorkspaceIds.has(workspaceId),
    );
    if (removedWorkspaceIds.length === 0) {
      return;
    }

    for (const workspaceId of removedWorkspaceIds) {
      const timeout = creatingWorkspaceTimeoutsRef.current.get(workspaceId);
      if (timeout) {
        clearTimeout(timeout);
        creatingWorkspaceTimeoutsRef.current.delete(workspaceId);
      }
    }

    setCreatingWorkspaceIds((current) => {
      const next = new Set(current);
      for (const workspaceId of removedWorkspaceIds) {
        next.delete(workspaceId);
      }
      return next;
    });
  }, [creatingWorkspaceIds, projects]);

  const handleProjectDragEnd = useCallback(
    (reorderedProjects: SidebarProjectEntry[]) => {
      const reorderedProjectKeys = reorderedProjects.map((project) => project.viewKey);
      const currentProjectOrder = getProjectOrder();
      if (
        !hasVisibleOrderChanged({
          currentOrder: currentProjectOrder,
          reorderedVisibleKeys: reorderedProjectKeys,
        })
      ) {
        return;
      }

      setProjectOrder(
        mergeWithRemainder({
          currentOrder: currentProjectOrder,
          reorderedVisibleKeys: reorderedProjectKeys,
        }),
      );
    },
    [getProjectOrder, setProjectOrder],
  );

  const handleWorkspaceReorder = useCallback(
    (
      projectViewKey: string,
      reorderedWorkspaces: SidebarWorkspacePlacement[],
      movedKey: string,
    ) => {
      const reorderedWorkspaceKeys = reorderedWorkspaces.map((workspace) => workspace.workspaceKey);
      const currentWorkspaceOrder = getWorkspaceOrder(projectViewKey);
      if (
        !hasVisibleOrderChanged({
          currentOrder: currentWorkspaceOrder,
          reorderedVisibleKeys: reorderedWorkspaceKeys,
        })
      ) {
        return;
      }

      setWorkspaceOrder(
        projectViewKey,
        mergeWithRemainder({
          currentOrder: currentWorkspaceOrder,
          reorderedVisibleKeys: reorderedWorkspaceKeys,
        }),
        { userInitiated: true, movedKey },
      );
    },
    [getWorkspaceOrder, setWorkspaceOrder],
  );

  const handleWorktreeCreated = useCallback((workspaceId: string) => {
    setCreatingWorkspaceIds((current) => {
      const next = new Set(current);
      next.add(workspaceId);
      return next;
    });
    const existingTimeout = creatingWorkspaceTimeoutsRef.current.get(workspaceId);
    if (existingTimeout) {
      clearTimeout(existingTimeout);
    }
    creatingWorkspaceTimeoutsRef.current.set(
      workspaceId,
      setTimeout(() => {
        creatingWorkspaceTimeoutsRef.current.delete(workspaceId);
        setCreatingWorkspaceIds((current) => {
          if (!current.has(workspaceId)) {
            return current;
          }
          const next = new Set(current);
          next.delete(workspaceId);
          return next;
        });
      }, 3000),
    );
  }, []);

  const handleTogglePinnedCollapsed = useCallback(() => {
    if (!hasActiveSearchQuery) togglePinnedCollapsed();
  }, [hasActiveSearchQuery, togglePinnedCollapsed]);
  const handleToggleProjectCollapsed = useCallback(
    (projectViewKey: string) => {
      if (!hasActiveSearchQuery) onToggleProjectCollapsed(projectViewKey);
    },
    [hasActiveSearchQuery, onToggleProjectCollapsed],
  );

  const renderProjectBlock = useCallback(
    (
      item: SidebarProjectEntry,
      dragState: {
        drag?: () => void;
        isDragging: boolean;
        dragHandleProps?: DraggableRenderItemInfo<SidebarProjectEntry>["dragHandleProps"];
      },
    ) => {
      return (
        <MemoProjectBlock
          key={item.viewKey}
          project={item}
          entriesStore={entriesStore}
          collapsed={!hasActiveSearchQuery && collapsedProjectKeys.has(item.viewKey)}
          displayName={item.projectName}
          iconDataUri={projectIconByProjectViewKey.get(item.viewKey) ?? null}
          selectionEnabled={selectionEnabled}
          showShortcutBadges={showShortcutBadges}
          shortcutIndexByWorkspaceKey={shortcutIndexByWorkspaceKey}
          onToggleCollapsed={handleToggleProjectCollapsed}
          hasActiveSearchQuery={hasActiveSearchQuery}
          workspacesExpanded={hasActiveSearchQuery || expandedProjectKeys.has(item.viewKey)}
          onToggleWorkspacesExpanded={toggleProjectWorkspacesExpanded}
          onWorkspacePress={onWorkspacePress}
          manualSort={manualSort && !hasActiveSearchQuery}
          parentGestureRef={parentGestureRef}
          onWorkspaceReorder={handleWorkspaceReorder}
          useNestable={platformIsNative}
          dragGestureHostActive={dragGestureHostActive}
          onWorktreeCreated={handleWorktreeCreated}
          drag={dragState.drag}
          isDragging={dragState.isDragging}
          dragHandleProps={dragState.dragHandleProps}
          creatingWorkspaceIds={creatingWorkspaceIds}
          activeWorkspaceSelection={activeWorkspaceSelection}
          hostBadgeByServerId={hostBadgeByServerId}
          supportsMultiplicityByServerId={supportsMultiplicityByServerId}
          supportsPinningByServerId={supportsPinningByServerId}
          onToggleWorkspacePin={onToggleWorkspacePin}
          matchedAgentByWorkspaceKey={matchedAgentByWorkspaceKey}
        />
      );
    },
    [
      collapsedProjectKeys,
      expandedProjectKeys,
      hasActiveSearchQuery,
      matchedAgentByWorkspaceKey,
      toggleProjectWorkspacesExpanded,
      activeWorkspaceSelection,
      handleWorktreeCreated,
      manualSort,
      parentGestureRef,
      dragGestureHostActive,
      handleWorkspaceReorder,
      hostBadgeByServerId,
      supportsMultiplicityByServerId,
      supportsPinningByServerId,
      onToggleWorkspacePin,
      onWorkspacePress,
      handleToggleProjectCollapsed,
      projectIconByProjectViewKey,
      selectionEnabled,
      shortcutIndexByWorkspaceKey,
      showShortcutBadges,
      entriesStore,
      creatingWorkspaceIds,
    ],
  );

  const renderProject = useCallback(
    ({ item, drag, isActive, dragHandleProps }: DraggableRenderItemInfo<SidebarProjectEntry>) =>
      renderProjectBlock(item, { drag, isDragging: isActive, dragHandleProps }),
    [renderProjectBlock],
  );

  // A row that names its project, for rows with no project header above them.
  const renderLabelledRow = useCallback(
    (
      workspace: SidebarWorkspacePlacement,
      input?: {
        drag?: () => void;
        isDragging?: boolean;
        dragHandleProps?: DraggableListDragHandleProps;
      },
    ) => (
      <MemoLabelledWorkspaceRowItem
        key={workspace.workspaceKey}
        workspace={workspace}
        entriesStore={entriesStore}
        hostBadge={hostBadgeByServerId.get(workspace.serverId) ?? null}
        leadingProjectName={workspace.projectName}
        leadingProjectIconDataUri={
          projectIconByProjectViewKey.get(workspace.projectViewKey) ?? null
        }
        shortcutNumber={shortcutIndexByWorkspaceKey.get(workspace.workspaceKey) ?? null}
        showShortcutBadge={showShortcutBadges}
        canCopyBranchName={workspace.projectKind === "git"}
        canPin={supportsPinningByServerId.get(workspace.serverId) === true}
        onToggleWorkspacePin={onToggleWorkspacePin}
        matchedAgent={matchedAgentByWorkspaceKey.get(workspace.workspaceKey) ?? null}
        isCreating={creatingWorkspaceIds.has(workspace.workspaceId)}
        selectionEnabled={selectionEnabled}
        activeWorkspaceSelection={activeWorkspaceSelection}
        onWorkspacePress={onWorkspacePress}
        drag={input?.drag}
        isDragging={input?.isDragging}
        dragHandleProps={input?.dragHandleProps}
      />
    ),
    [
      activeWorkspaceSelection,
      creatingWorkspaceIds,
      hostBadgeByServerId,
      onWorkspacePress,
      selectionEnabled,
      shortcutIndexByWorkspaceKey,
      showShortcutBadges,
      supportsPinningByServerId,
      onToggleWorkspacePin,
      matchedAgentByWorkspaceKey,
      projectIconByProjectViewKey,
      entriesStore,
    ],
  );

  const renderPinnedChat = useCallback(
    ({
      item: workspace,
      drag,
      isActive,
      dragHandleProps,
    }: DraggableRenderItemInfo<SidebarWorkspacePlacement>) => {
      return renderLabelledRow(workspace, {
        drag,
        isDragging: isActive,
        dragHandleProps,
      });
    },
    [renderLabelledRow],
  );

  const projectBody =
    projects.length === 0 ? (
      <SidebarProjectEmptyState onAddProject={onAddProject} onImportSession={onImportSession} />
    ) : (
      <ProjectModeProjectRows
        hasActiveSearchQuery={hasActiveSearchQuery}
        unpinnedProjects={unpinnedProjects}
        renderProjectBlock={renderProjectBlock}
        renderProject={renderProject}
        onProjectDragEnd={handleProjectDragEnd}
        activeWorkspaceSelection={activeWorkspaceSelection}
        parentGestureRef={parentGestureRef}
        dragGestureHostActive={dragGestureHostActive}
      />
    );

  // The header carries the display menu, which is the only way back out of a filter, and it
  // grounds the zero-project action rows right where projects will appear. It is absent only when
  // projects exist and every project has been hoisted into Pinned with no active filters. Every
  // filter that can empty this branch needs a term here: a project filter pinned to a project
  // whose chats are all pinned leaves `unpinnedProjects` empty, and without its term the header
  // would go with it, taking the only route back to the filter page.
  const { showHeader: showWorkspacesHeader, firstItem: workspacesFirstItem } =
    resolveWorkspacesSectionLayout({
      projectCount: projects.length,
      unpinnedProjectCount: unpinnedProjects.length,
      hasActiveHostFilter,
      hasActiveProjectFilter,
      hasActiveSearchQuery,
      sidebarFilterEmpty,
    });
  const workspacesBody = sidebarFilterEmpty ? <SidebarFilterEmptyState /> : projectBody;
  const workspacesPeekBody = workspacesPeek ? (
    <SidebarSectionBody first="row" last="row">
      {renderLabelledRow(workspacesPeek)}
    </SidebarSectionBody>
  ) : null;
  const workspacesSectionBody = effectiveWorkspacesCollapsed ? (
    workspacesPeekBody
  ) : (
    <SidebarSectionBody first={workspacesFirstItem}>{workspacesBody}</SidebarSectionBody>
  );
  const content = (
    <>
      {filterBar}
      <ProjectModePinnedSection
        pinnedCount={pinnedChats.length}
        title={t("sidebar.pinned.title")}
        collapsed={effectivePinnedCollapsed}
        onToggleCollapsed={handleTogglePinnedCollapsed}
        leadingPinnedChat={leadingPinnedChat}
        visiblePinnedChats={visiblePinnedChats}
        canTogglePinnedChats={canTogglePinnedChats}
        pinnedChatsExpanded={pinnedChatsExpanded}
        hiddenPinnedChatCount={hiddenPinnedChatCount}
        onTogglePinnedChatsExpanded={togglePinnedChatsExpanded}
        hasActiveSearchQuery={hasActiveSearchQuery}
        renderLabelledRow={renderLabelledRow}
        renderPinnedChat={renderPinnedChat}
        onPinnedWorkspaceReorder={onPinnedWorkspaceReorder}
        activeWorkspaceSelection={activeWorkspaceSelection}
        parentGestureRef={parentGestureRef}
        dragGestureHostActive={dragGestureHostActive}
      />
      {showWorkspacesHeader ? (
        <WorkspacesSectionHeader
          ruled={pinnedChats.length > 0}
          peek={workspacesPeek !== null}
          hasActiveSearchQuery={hasActiveSearchQuery}
        />
      ) : null}
      {showWorkspacesHeader ? workspacesSectionBody : workspacesBody}
    </>
  );

  const revealRequest = useSidebarRevealStore((state) => state.request);

  // If the reveal target sits behind a "Show more" limit in the pinned section or a project,
  // expand that group so the row mounts and can be scrolled into view.
  useEffect(() => {
    if (!revealRequest || hasActiveSearchQuery) {
      return;
    }
    const { workspaceKey } = revealRequest;
    const isInPinned = pinnedChats.some((item) => item.workspaceKey === workspaceKey);
    if (isInPinned && !pinnedChatsExpanded) {
      const visibleInPinned =
        leadingPinnedChat?.workspaceKey === workspaceKey ||
        visiblePinnedChats.some((item) => item.workspaceKey === workspaceKey);
      if (!visibleInPinned) {
        setPinnedChatsExpanded(true);
        return;
      }
    }
    if (!isInPinned) {
      const policy = createWorkspaceVisibilityPolicy<SidebarWorkspacePlacement>(
        entriesStore.getSnapshot(),
      );
      const selection = selectionEnabled ? activeWorkspaceSelection : null;
      for (const project of unpinnedProjects) {
        if (!project.workspaces.some((item) => item.workspaceKey === workspaceKey)) {
          continue;
        }
        if (!expandedProjectKeys.has(project.viewKey)) {
          const { leadingItem, visibleItems } = selectSidebarGroupVisibility({
            items: project.workspaces,
            selection,
            expanded: false,
            collapsed: false,
            policy,
          });
          const isVisible =
            leadingItem?.workspaceKey === workspaceKey ||
            visibleItems.some((item) => item.workspaceKey === workspaceKey);
          if (!isVisible) {
            setExpandedProjectKeys((current) => {
              const next = new Set(current);
              next.add(project.viewKey);
              return next;
            });
            return;
          }
        }
        break;
      }
    }
  }, [
    hasActiveSearchQuery,
    activeWorkspaceSelection,
    expandedProjectKeys,
    leadingPinnedChat,
    pinnedChats,
    pinnedChatsExpanded,
    revealRequest,
    selectionEnabled,
    unpinnedProjects,
    visiblePinnedChats,
    entriesStore,
  ]);

  return (
    <View style={styles.container}>
      <SidebarListScroll leading={leading} testID="sidebar-project-workspace-list-scroll">
        {content}
      </SidebarListScroll>
    </View>
  );
}

function ProjectModePinnedSection({
  pinnedCount,
  title,
  collapsed,
  onToggleCollapsed,
  leadingPinnedChat,
  visiblePinnedChats,
  canTogglePinnedChats,
  pinnedChatsExpanded,
  hiddenPinnedChatCount,
  onTogglePinnedChatsExpanded,
  hasActiveSearchQuery,
  renderLabelledRow,
  renderPinnedChat,
  onPinnedWorkspaceReorder,
  activeWorkspaceSelection,
  parentGestureRef,
  dragGestureHostActive,
}: {
  pinnedCount: number;
  title: string;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  leadingPinnedChat: SidebarWorkspacePlacement | null;
  visiblePinnedChats: SidebarWorkspacePlacement[];
  canTogglePinnedChats: boolean;
  pinnedChatsExpanded: boolean;
  hiddenPinnedChatCount: number;
  onTogglePinnedChatsExpanded: () => void;
  hasActiveSearchQuery: boolean;
  renderLabelledRow: (workspace: SidebarWorkspacePlacement) => ReactElement;
  renderPinnedChat: (info: DraggableRenderItemInfo<SidebarWorkspacePlacement>) => ReactElement;
  onPinnedWorkspaceReorder: (workspaces: SidebarWorkspacePlacement[], movedKey: string) => void;
  activeWorkspaceSelection: ActiveWorkspaceSelection | null;
  parentGestureRef?: MutableRefObject<GestureType | undefined>;
  dragGestureHostActive?: boolean;
}) {
  if (pinnedCount === 0) return null;
  const showPinnedShowMore = !hasActiveSearchQuery && canTogglePinnedChats;
  return (
    <View testID="sidebar-pinned-section">
      <SidebarSectionHeader
        title={title}
        collapsed={collapsed}
        onToggle={onToggleCollapsed}
        ruled={false}
        peek={leadingPinnedChat !== null}
        testID="sidebar-pinned-section-header"
      />
      {collapsed && !leadingPinnedChat ? null : (
        <SidebarSectionBody first="row" last={showPinnedShowMore ? "link" : "row"}>
          {leadingPinnedChat ? renderLabelledRow(leadingPinnedChat) : null}
          {collapsed ? null : (
            <ProjectModePinnedRows
              hasActiveSearchQuery={hasActiveSearchQuery}
              visiblePinnedChats={visiblePinnedChats}
              renderLabelledRow={renderLabelledRow}
              renderPinnedChat={renderPinnedChat}
              onPinnedWorkspaceReorder={onPinnedWorkspaceReorder}
              activeWorkspaceSelection={activeWorkspaceSelection}
              parentGestureRef={parentGestureRef}
              dragGestureHostActive={dragGestureHostActive}
            />
          )}
          {showPinnedShowMore ? (
            <SidebarShowMoreLink
              expanded={pinnedChatsExpanded}
              hiddenCount={hiddenPinnedChatCount}
              onPress={onTogglePinnedChatsExpanded}
              testID="sidebar-pinned-show-more"
            />
          ) : null}
        </SidebarSectionBody>
      )}
    </View>
  );
}

function ProjectModeProjectRows({
  hasActiveSearchQuery,
  unpinnedProjects,
  renderProjectBlock,
  renderProject,
  onProjectDragEnd,
  activeWorkspaceSelection,
  parentGestureRef,
  dragGestureHostActive,
}: {
  hasActiveSearchQuery: boolean;
  unpinnedProjects: SidebarProjectEntry[];
  renderProjectBlock: (
    item: SidebarProjectEntry,
    dragState: {
      drag?: () => void;
      isDragging: boolean;
      dragHandleProps?: DraggableRenderItemInfo<SidebarProjectEntry>["dragHandleProps"];
    },
  ) => ReactElement;
  renderProject: (info: DraggableRenderItemInfo<SidebarProjectEntry>) => ReactElement;
  onProjectDragEnd: (projects: SidebarProjectEntry[]) => void;
  activeWorkspaceSelection: ActiveWorkspaceSelection | null;
  parentGestureRef?: MutableRefObject<GestureType | undefined>;
  dragGestureHostActive?: boolean;
}) {
  const revealNeedsRow = useSidebarRevealStore(
    (state) =>
      platformIsNative &&
      unpinnedProjects.some((project) =>
        project.workspaces.some((row) => row.workspaceKey === state.request?.workspaceKey),
      ),
  );
  if (hasActiveSearchQuery) {
    return (
      <View testID="sidebar-project-list" style={styles.projectListContainer}>
        {unpinnedProjects.map((project) => renderProjectBlock(project, { isDragging: false }))}
      </View>
    );
  }
  return (
    <DraggableList
      testID="sidebar-project-list"
      data={unpinnedProjects}
      renderOffscreenRows={revealNeedsRow}
      keyExtractor={projectViewKeyExtractor}
      renderItem={renderProject}
      onDragEnd={onProjectDragEnd}
      extraData={activeWorkspaceSelectionKey(activeWorkspaceSelection)}
      scrollEnabled={false}
      useDragHandle
      nestable={platformIsNative}
      simultaneousGestureRef={parentGestureRef}
      gestureHostPresented={dragGestureHostActive}
      containerStyle={styles.projectListContainer}
    />
  );
}

function ProjectModePinnedRows({
  hasActiveSearchQuery,
  visiblePinnedChats,
  renderLabelledRow,
  renderPinnedChat,
  onPinnedWorkspaceReorder,
  activeWorkspaceSelection,
  parentGestureRef,
  dragGestureHostActive,
}: {
  hasActiveSearchQuery: boolean;
  visiblePinnedChats: SidebarWorkspacePlacement[];
  renderLabelledRow: (workspace: SidebarWorkspacePlacement) => ReactElement;
  renderPinnedChat: (info: DraggableRenderItemInfo<SidebarWorkspacePlacement>) => ReactElement;
  onPinnedWorkspaceReorder: (workspaces: SidebarWorkspacePlacement[], movedKey: string) => void;
  activeWorkspaceSelection: ActiveWorkspaceSelection | null;
  parentGestureRef?: MutableRefObject<GestureType | undefined>;
  dragGestureHostActive?: boolean;
}) {
  const revealNeedsRow = useSidebarRevealStore(
    (state) =>
      platformIsNative &&
      visiblePinnedChats.some((row) => row.workspaceKey === state.request?.workspaceKey),
  );
  if (hasActiveSearchQuery) {
    return (
      <View testID="sidebar-pinned-list" style={styles.workspaceListContainer}>
        {visiblePinnedChats.map((workspace) => renderLabelledRow(workspace))}
      </View>
    );
  }
  return (
    <DraggableList
      testID="sidebar-pinned-list"
      data={visiblePinnedChats}
      renderOffscreenRows={revealNeedsRow}
      keyExtractor={workspaceKeyExtractor}
      renderItem={renderPinnedChat}
      onDragEnd={onPinnedWorkspaceReorder}
      extraData={activeWorkspaceSelectionKey(activeWorkspaceSelection)}
      scrollEnabled={false}
      useDragHandle
      nestable={platformIsNative}
      simultaneousGestureRef={parentGestureRef}
      gestureHostPresented={dragGestureHostActive}
      containerStyle={styles.workspaceListContainer}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
  },
  listArea: {
    flex: 1,
    minHeight: 0,
  },
  toastArea: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
  },
  projectListContainer: {
    width: "100%",
  },
  workspaceListContainer: {},
  // Layered over `sidebarGroupStyles.header`: the shortcut badge is placed against this row.
  projectRow: {
    position: "relative",
    justifyContent: "space-between",
  },
  projectRowDragging: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
    borderWidth: 1,
    borderColor: theme.colors.border,
    transform: [{ scale: 1.02 }],
    zIndex: 3,
    ...theme.shadow.md,
  },
  projectRowLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flex: 1,
    minWidth: 0,
  },
  projectTitleGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flex: 1,
    minWidth: 0,
  },
  projectActionButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1],
    borderRadius: theme.borderRadius.md,
    flexShrink: 0,
  },
  projectActionButtonHovered: {
    backgroundColor: theme.colors.surfaceSidebarHover,
  },
  projectActionButtonText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  projectIconActionButton: {
    width: bySizing({ touch: TOUCH_TARGET, pointer: 24 }),
    height: bySizing({ touch: TOUCH_TARGET, pointer: 24 }),
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  projectIconActionVisual: {
    width: bySizing({ touch: 28, pointer: 24 }),
    height: bySizing({ touch: 28, pointer: 24 }),
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
  },
  projectIconActionButtonHovered: {
    backgroundColor: theme.colors.surfaceSidebarHover,
  },
  projectIconActionButtonHidden: {
    opacity: 0,
  },
  projectTrailingActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: SIDEBAR_TRAILING_CONTROL_GAP,
    flexShrink: 0,
  },
  projectTrailingControlSlot: {
    width: bySizing({ touch: TOUCH_TARGET, pointer: 24 }),
    height: bySizing({ touch: TOUCH_TARGET, pointer: 24 }),
    marginRight: bySizing({ touch: TRAILING_GLYPH_INSET - TOUCH_TARGET / 2, pointer: 0 }),
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  projectActionTooltipRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  projectActionTooltipText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  projectShortcutBadgeOverlay: {
    position: "absolute",
    top: theme.spacing[2] + 1,
    right: theme.spacing[2],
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
    justifyContent: "center",
    gap: theme.spacing[1],
    userSelect: "none",
  },
  workspaceRowMain: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    width: "100%",
  },
  workspaceRowLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flex: 1,
    minWidth: 0,
  },
  workspaceRowRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flexShrink: 0,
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
  workspaceRowContainer: {
    position: "relative",
  },
  workspaceStatusDot: {
    position: "relative",
    width: WORKSPACE_STATUS_DOT_WIDTH,
    height: 16,
    borderRadius: theme.borderRadius.full,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  workspaceArchivingOverlay: {
    ...StyleSheet.absoluteFill,
    borderRadius: theme.borderRadius.lg,
    backgroundColor: `${theme.colors.surface0}cc`,
    alignItems: "center",
    justifyContent: "center",
    flexDirection: "row",
    gap: theme.spacing[2],
    zIndex: 1,
  },
  workspaceArchivingText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: "600",
  },
  workspaceBranchText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: "400",
    lineHeight: 20,
    opacity: 0.76,
    flex: 1,
    minWidth: 0,
  },
  workspaceBranchTextCreating: {
    opacity: 0.92,
  },
  workspaceBranchTextHovered: {
    opacity: 1,
  },
  workspacePrBadgeRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingLeft: WORKSPACE_STATUS_DOT_WIDTH + theme.spacing[2],
  },
  workspaceCreatingText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    flexShrink: 0,
  },
  kebabButton: {
    padding: 2,
    borderRadius: 4,
    marginLeft: 2,
  },
  kebabButtonHovered: {
    backgroundColor: theme.colors.interactionHighlight,
  },
}));
