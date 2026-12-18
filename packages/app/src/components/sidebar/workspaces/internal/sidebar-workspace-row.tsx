import { useWorkspaceRowPress } from "../../../../../modules/paseo-press-feedback";
import { memo, useCallback, useMemo, useState, type ReactNode, type Ref } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  SIDEBAR_CONTENT_END_INSET,
  SIDEBAR_ROW_PADDING,
} from "@/components/sidebar/sidebar-metrics";
import { getSidebarRowBackdrop } from "@/components/sidebar/sidebar-row-backdrop";
import {
  SidebarWorkspaceContextMenu,
  SidebarWorkspaceMenu,
} from "@/components/sidebar/sidebar-workspace-menu";
import {
  resolveTrailingActionVisibility,
  SidebarWorkspaceRowContent,
  SidebarWorkspaceRowFrame,
  SidebarWorkspaceTrailingActionBase,
  SidebarWorkspaceTrailingActionOverlay,
  SidebarWorkspaceTrailingActionSlot,
  type SidebarWorkspaceTrailingPresentation,
} from "@/components/sidebar/sidebar-workspace-row-content";
import { useLongPressDragInteraction } from "@/components/sidebar/use-long-press-drag-interaction";
import { useOpenKebabMenuVisibility } from "@/components/sidebar/use-open-kebab-menu-visibility";
import { selectWorkspaceServiceSummary } from "@/components/sidebar/workspace-meta-row";
import {
  SidebarWorkspaceTrailingContent,
  useSidebarWorkspaceTrailing,
  type SidebarWorkspaceTrailing,
} from "@/components/sidebar/workspace-trailing";
import type { DraggableListDragHandleProps } from "@/components/draggable-list.types";
import { useIsCompactFormFactor } from "@/constants/layout";
import { showsSidebarServiceStatus } from "@/constants/presentation";
import { useToast } from "@/contexts/toast-context";
import { useRevealsWithoutHover } from "@/hooks/hover-reveal";
import type { ToggleSidebarWorkspacePin } from "@/hooks/use-sidebar-workspace-pin";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import { useWorkspaceClipboardActions } from "@/hooks/use-workspace-clipboard-actions";
import { useWorkspaceReadState } from "@/hooks/use-workspace-read-state";
import type { HostBadgeModel } from "@/hosts/appearance";
import { useShortcutKeys } from "@/keyboard";
import {
  useIsSidebarSelectionMode,
  useIsWorkspaceBulkSelected,
  useSidebarSelectionStore,
  useWorkspaceSelectionPress,
} from "@/sidebar-selection";
import { density } from "@/styles/density";
import type { SidebarSurfaceBackdrop } from "@/styles/surface-backdrop";
import type { ShortcutKey } from "@/utils/format-shortcut";
import { redirectIfArchivingActiveWorkspace } from "@/utils/sidebar-workspace-archive-redirect";
import { useWorkspaceArchive } from "@/workspace/use-workspace-archive";
import { useSidebarWorkspaceRename } from "@/workspace-rename";
import {
  useIsSidebarRowSelected,
  useSidebarModelStores,
  useSidebarRowShortcut,
  useSidebarWorkspaceEntry,
} from "./model-provider";
import { openMatchedAgent } from "./open-search-target";
import { useSidebarWorkspaceSwitch } from "./sidebar-workspace-switch-context";
import type { SidebarRowPlacement } from "./types";

export interface SidebarWorkspaceRowProps {
  row: SidebarRowPlacement;
  onToggleWorkspacePin: ToggleSidebarWorkspacePin;
  reserveIdleStatusIndicatorSpace?: boolean;
  drag?: () => void;
  isDragging?: boolean;
  dragHandleProps?: DraggableListDragHandleProps;
}

/**
 * The one live sidebar workspace row used across every placement (pinned, project, no-project,
 * status, flat, promoted overflow leaders, and collapsed peeks). Subscribes to its own entry via
 * `entriesStore` and keeps active selection / shortcut badge subscriptions inside
 * `SidebarWorkspaceRowInner` so selection switches never re-run outer row action hooks.
 */
export const SidebarWorkspaceRow = memo(function SidebarWorkspaceRow({
  row,
  onToggleWorkspacePin,
  reserveIdleStatusIndicatorSpace = true,
  drag,
  isDragging = false,
  dragHandleProps,
}: SidebarWorkspaceRowProps) {
  const workspace = useSidebarWorkspaceEntry(row.key);
  if (!workspace) return null;
  return (
    <SidebarWorkspaceRowBound
      row={row}
      workspace={workspace}
      onToggleWorkspacePin={onToggleWorkspacePin}
      reserveIdleStatusIndicatorSpace={reserveIdleStatusIndicatorSpace}
      drag={drag}
      isDragging={isDragging}
      dragHandleProps={dragHandleProps}
    />
  );
});

function SidebarWorkspaceRowBound({
  row,
  workspace,
  onToggleWorkspacePin,
  reserveIdleStatusIndicatorSpace,
  drag,
  isDragging,
  dragHandleProps,
}: SidebarWorkspaceRowProps & {
  workspace: SidebarWorkspaceEntry;
  reserveIdleStatusIndicatorSpace: boolean;
  isDragging: boolean;
}) {
  const { hostBadge, project, canPin, matchedAgent } = row;
  const leadingProjectName = project?.name ?? null;
  const leadingProjectIconDataUri = project?.icon ?? null;

  const stores = useSidebarModelStores();
  const { t } = useTranslation();
  const toast = useToast();
  const { openWorkspace } = useSidebarWorkspaceSwitch();
  const isCompactLayout = useIsCompactFormFactor();
  const [isHidingWorkspace, setIsHidingWorkspace] = useState(false);
  const rename = useSidebarWorkspaceRename(workspace);

  const handleOpen = useCallback(() => {
    if (matchedAgent) {
      openMatchedAgent({
        serverId: workspace.serverId,
        workspaceId: workspace.workspaceId,
        agent: matchedAgent,
        isCompact: isCompactLayout,
      });
      return;
    }
    openWorkspace({ serverId: workspace.serverId, workspaceId: workspace.workspaceId });
  }, [isCompactLayout, matchedAgent, openWorkspace, workspace.serverId, workspace.workspaceId]);

  const redirectAfterArchive = useCallback(() => {
    redirectIfArchivingActiveWorkspace({
      serverId: workspace.serverId,
      workspaceId: workspace.workspaceId,
      activeWorkspaceSelection: stores.selectionStore.getEffectiveSelection(),
    });
  }, [stores, workspace.serverId, workspace.workspaceId]);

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
      <SidebarWorkspaceRowInner
        workspace={workspace}
        hostBadge={hostBadge}
        leadingProjectName={leadingProjectName}
        leadingProjectIconDataUri={leadingProjectIconDataUri}
        onPress={handleOpen}
        isArchiving={isArchiving}
        showArchiveIndicator={showArchiveIndicator}
        archiveLabel={t("sidebar.workspace.actions.archive")}
        archiveStatus={showArchiveIndicator ? "pending" : "idle"}
        archivePendingLabel={t("sidebar.workspace.actions.archiving")}
        onSelectWorkspace={handleSelectWorkspace}
        onArchive={handleArchive}
        onCopyBranchName={workspace.currentBranch ? handleCopyBranchName : undefined}
        onCopyPath={handleCopyPath}
        onRename={rename.begin}
        titleEditor={rename.titleEditor}
        onMarkAsRead={hasClearableAttention ? handleMarkAsRead : undefined}
        onMarkAsUnread={canMarkUnread ? handleMarkAsUnread : undefined}
        archiveShortcutKeys={archiveShortcutKeys}
        isPinned={isPinned}
        onTogglePin={onTogglePin}
        reserveIdleStatusIndicatorSpace={reserveIdleStatusIndicatorSpace}
        matchedAgent={matchedAgent}
        drag={drag}
        isDragging={isDragging}
        dragHandleProps={dragHandleProps}
      />
      {rename.modal}
    </>
  );
}

interface SidebarWorkspaceRowInnerProps {
  workspace: SidebarWorkspaceEntry;
  hostBadge: HostBadgeModel | null;
  leadingProjectName: string | null;
  leadingProjectIconDataUri: string | null;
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
  titleEditor?: ReactNode;
  onMarkAsRead?: () => void;
  onMarkAsUnread?: () => void;
  archiveShortcutKeys?: ShortcutKey[][] | null;
  isPinned?: boolean;
  onTogglePin?: () => void;
  reserveIdleStatusIndicatorSpace?: boolean;
  matchedAgent?: SidebarRowPlacement["matchedAgent"];
  drag?: () => void;
  isDragging: boolean;
  dragHandleProps?: DraggableListDragHandleProps;
}

function SidebarWorkspaceRowInner({
  workspace,
  hostBadge,
  leadingProjectName,
  leadingProjectIconDataUri,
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
  reserveIdleStatusIndicatorSpace = true,
  matchedAgent = null,
  drag,
  isDragging,
  dragHandleProps,
}: SidebarWorkspaceRowInnerProps) {
  const selected = useIsSidebarRowSelected(workspace.workspaceKey);
  const shortcutNumber = useSidebarRowShortcut(workspace.workspaceKey);
  const showShortcutBadge = shortcutNumber !== null;
  const effectiveArchiveShortcutKeys = selected ? archiveShortcutKeys : null;
  const isTouchPlatform = useRevealsWithoutHover();
  const isCompact = useIsCompactFormFactor();
  const showsServiceStatus = showsSidebarServiceStatus && !isCompact;
  const [isHighlighted, setIsHighlighted] = useState(false);
  const isSelectionMode = useIsSidebarSelectionMode();
  const isBulkSelected = useIsWorkspaceBulkSelected(workspace.workspaceKey);
  const trailing = useSidebarWorkspaceTrailing();
  const isEditingTitle = titleEditor !== null;
  const disableDrag = isEditingTitle || isSelectionMode;

  const interaction = useLongPressDragInteraction({
    drag: disableDrag ? undefined : drag,
    menuController: null,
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

  const serviceSummary = showsServiceStatus
    ? selectWorkspaceServiceSummary(workspace.scripts)
    : null;
  const rowSelected = isSelectionMode ? isBulkSelected : selected;
  const accessibilityState = useMemo(
    () => (isSelectionMode ? { checked: isBulkSelected } : { selected }),
    [isSelectionMode, isBulkSelected, selected],
  );
  const dropdownOpenInFileManagerPath = workspace.workspaceDirectory ?? workspace.projectRootPath;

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
        const workspaceRowStyle = getSidebarWorkspaceRowStyle({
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
            ref={dragHandleProps?.setActivatorNodeRef as unknown as Ref<View>}
            style={styles.workspaceRowContainer}
            {...hoverHandlers}
          >
            <SidebarWorkspaceContextMenu
              contextMenuOpen={contextMenuOpen}
              onContextMenuOpenChange={onContextMenuOpenChange}
              workspace={workspace}
              leadingProjectName={leadingProjectName}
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
              archiveShortcutKeys={effectiveArchiveShortcutKeys}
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
              onTouchMove={isEditingTitle ? undefined : interaction.handleTouchMove}
              onPressOut={isEditingTitle ? undefined : interaction.handlePressOut}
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
                isLoading={false}
                showArchiveIndicator={showArchiveIndicator}
                isSelectionMode={isSelectionMode}
                isBulkSelected={isBulkSelected}
                shortcutNumber={shortcutNumber}
                showShortcutBadge={showShortcutBadge}
                reserveIdleStatusIndicatorSpace={reserveIdleStatusIndicatorSpace}
                titleEditor={titleEditor}
                matchedAgent={matchedAgent}
              >
                {renderSlot ? (
                  <SidebarWorkspaceActionSlot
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
                    archiveShortcutKeys={effectiveArchiveShortcutKeys}
                    openInFileManagerPath={dropdownOpenInFileManagerPath}
                  />
                ) : null}
              </SidebarWorkspaceRowContent>
              {feedback}
            </SidebarWorkspaceContextMenu>
          </View>
        );
      }}
    </SidebarWorkspaceRowFrame>
  );
}

function SidebarWorkspaceActionSlot({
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
  openInFileManagerPath,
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
  openInFileManagerPath?: string | null;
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
            openInFileManagerPath={openInFileManagerPath}
          />
        ) : null}
      </SidebarWorkspaceTrailingActionOverlay>
    </SidebarWorkspaceTrailingActionSlot>
  );
}

function getSidebarWorkspaceRowStyle({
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
