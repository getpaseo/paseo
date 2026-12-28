import {
  sidebarMetrics,
  TRAILING_TEXT_END_MARGIN,
  TRAILING_TEXT_OVERHANG,
} from "@/components/sidebar/sidebar-metrics";
import { memo, useMemo, useCallback, useState, type ComponentProps, type ReactNode } from "react";
import { Text, View, type PointerEvent, type ViewStyle } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import Check from "lucide-react-native/icons/check";
import CircleAlert from "lucide-react-native/icons/circle-alert";
import Folder from "lucide-react-native/icons/folder";
import FolderGit2 from "lucide-react-native/icons/folder-git-2";
import Monitor from "lucide-react-native/icons/monitor";
import { archivedMarkStyles, archivedRowRecedes } from "@/components/archived-mark";
import { bySizing } from "@/components/ui/control-geometry";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { ProjectStatusIndicator } from "@/components/sidebar/project-leading-visual";

import type { SidebarSurfaceBackdrop } from "@/styles/surface-backdrop";
import {
  WorkspaceMetaRow,
  type WorkspaceServiceSummary,
} from "@/components/sidebar/workspace-meta-row";
import { WorkspaceHoverCard } from "@/components/workspace-hover-card";
import { isHoverPointer } from "@/components/ui/menu/menu-pointer";
import { useRevealsWithoutHover } from "@/hooks/hover-reveal";
import type { HostBadgeModel } from "@/hosts/appearance";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import {
  hasSidebarWorkspaceTrailing,
  type SidebarWorkspaceTrailing,
} from "@/components/sidebar/workspace-trailing";
import { useAppSettings } from "@/hooks/use-settings";
import { useSidebarRowItems } from "@/components/sidebar/display-preferences/model";
import { WorkspaceHeartbeatCount } from "@/components/sidebar/workspace-heartbeat-count";
import { WorkspaceWaitingCount } from "@/components/sidebar/workspace-waiting-count";

import { densityIconBox } from "@/styles/density";
import type { Theme } from "@/styles/theme";
import type { SidebarStateBucket } from "@/utils/sidebar-agent-state";
import { getStatusDotColor } from "@/utils/status-dot-color";
import {
  STATUS_INDICATOR_ALERT_SIZE,
  STATUS_INDICATOR_DOT_SIZE,
  STATUS_INDICATOR_FILLED_DOT_SIZE,
} from "@/utils/status-indicator-geometry";
import { shouldRenderSyncedStatusLoader } from "@/utils/status-loader";
import { StatusRing } from "@/components/status-ring";
import { StatusWaitingRing } from "@/components/status-ring/waiting";
import { resolveSidebarWorkspacePrimaryLabel } from "@/components/sidebar/sidebar-workspace-title";
import { DensityIcon } from "@/components/ui/density-icon";
import { SCRIM_WIDTH, TrailingActionScrim } from "@/components/ui/trailing-action-scrim";
import { SidebarWorkspaceArchiveButton } from "@/components/sidebar/sidebar-workspace-menu";
import { SIDEBAR_WORKSPACE_ROW_BUTTON_FOOTPRINT } from "@/components/sidebar/sidebar-workspace-row-button";
import { PluginWorkspaceRowButtons } from "@/plugins/workspace-row-menu-items";
import { useWorkspaceLabelDefinitions } from "@/workspace-labels";

const needsInputColorMapping = (theme: Theme) => ({
  color: theme.colors.surface0,
  fill: getStatusDotColor({ theme, bucket: "needs_input" }) ?? undefined,
});
const checkedIconMapping = (theme: Theme) => ({
  color: theme.colors.accentForeground,
});
const foregroundMutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});

const ThemedCheck = withUnistyles(Check);
const ThemedCircleAlert = withUnistyles(CircleAlert);
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);

export function SidebarWorkspaceRowFrame({
  workspace,
  isDragging = false,
  isEditingTitle = false,
  isSelectionMode = false,
  showArchiveIndicator = false,
  children,
}: {
  workspace: SidebarWorkspaceEntry;
  isDragging?: boolean;
  /** Hover would fade the kebab in over the title being edited and open the hover card. */
  isEditingTitle?: boolean;
  /** Hover cards would cover neighbouring rows while the user clicks through a selection. */
  isSelectionMode?: boolean;
  showArchiveIndicator?: boolean;
  children: (input: {
    isHovered: boolean;
    contextMenuOpen: boolean;
    onContextMenuOpenChange: (open: boolean) => void;
    hoverHandlers: {
      onPointerEnter: (event: PointerEvent) => void;
      onPointerLeave: (event: PointerEvent) => void;
    };
  }) => ReactNode;
}) {
  const revealsWithoutHover = useRevealsWithoutHover();
  const [isHovered, setIsHovered] = useState(false);
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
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
  const hoverHandlers = useMemo(
    () => ({ onPointerEnter: handlePointerEnter, onPointerLeave: handlePointerLeave }),
    [handlePointerEnter, handlePointerLeave],
  );
  const content = children({
    isHovered: isHovered && !contextMenuOpen && !isDragging && !isEditingTitle,
    contextMenuOpen,
    onContextMenuOpenChange: handleContextMenuOpenChange,
    hoverHandlers,
  });

  if (revealsWithoutHover) {
    return content;
  }

  return (
    <WorkspaceHoverCard
      workspace={workspace}
      prHint={workspace.prHint}
      isDragging={isDragging}
      disabled={contextMenuOpen || isEditingTitle || isSelectionMode || showArchiveIndicator}
    >
      {content}
    </WorkspaceHoverCard>
  );
}

/** What a row draws about its workspace, which an archived one can supply as well. */
export type SidebarWorkspaceRowSubject = Pick<
  SidebarWorkspaceEntry,
  | "workspaceKey"
  | "serverId"
  | "workspaceId"
  | "projectViewKey"
  | "name"
  | "currentBranch"
  | "statusBucket"
  | "workspaceKind"
  | "labels"
  | "waitingOn"
  | "heartbeatCount"
  | "prHint"
>;

// A selection checkbox while selecting, the project icon on rows that sit outside their project's
// group, and the workspace status otherwise. A workspace with no project has no icon to show.
function WorkspaceRowLeadingVisual({
  workspace,
  isSelectionMode,
  isBulkSelected,
  leadingProjectName,
  leadingProjectIconDataUri,
  backdrop,
  isLoading,
  isArchived,
  reserveIdleStatusIndicatorSpace,
}: {
  workspace: SidebarWorkspaceRowSubject;
  isSelectionMode: boolean;
  isBulkSelected: boolean;
  leadingProjectName: string | null;
  leadingProjectIconDataUri: string | null;
  backdrop: SidebarSurfaceBackdrop;
  isLoading: boolean;
  isArchived: boolean;
  reserveIdleStatusIndicatorSpace: boolean;
}) {
  if (isSelectionMode) {
    return (
      <WorkspaceSelectionCheckbox checked={isBulkSelected} workspaceKey={workspace.workspaceKey} />
    );
  }
  if (leadingProjectName && workspace.projectViewKey !== null) {
    return (
      <ProjectStatusIndicator
        iconDataUri={leadingProjectIconDataUri}
        displayName={leadingProjectName}
        projectViewKey={workspace.projectViewKey}
        statusBucket={workspace.statusBucket}
        backdrop={backdrop}
        loading={isLoading}
        archived={isArchived}
        testID={`sidebar-row-project-icon-${workspace.workspaceKey}`}
      />
    );
  }
  return (
    <WorkspaceStatusIndicator
      bucket={workspace.statusBucket}
      workspaceKind={workspace.workspaceKind}
      loading={isLoading}
      reserveIdleSpace={reserveIdleStatusIndicatorSpace}
    />
  );
}

export const SidebarWorkspaceRowContent = memo(function SidebarWorkspaceRowContent({
  workspace,
  hostBadge,
  leadingProjectName = null,
  leadingProjectIconDataUri = null,
  serviceSummary = null,
  backdrop,
  isHovered,
  isLoading,
  isCreating = false,
  isArchived = false,
  showArchiveIndicator = false,
  isSelectionMode = false,
  isBulkSelected = false,
  shortcutNumber = null,
  showShortcutBadge = false,
  reserveIdleStatusIndicatorSpace = true,
  titleEditor = null,
  children,
}: {
  workspace: SidebarWorkspaceRowSubject;
  hostBadge?: HostBadgeModel | null;
  /** Hoisted rows use their project icon as the leading visual because no project row contains them. */
  leadingProjectName?: string | null;
  leadingProjectIconDataUri?: string | null;
  serviceSummary?: WorkspaceServiceSummary | null;
  /** The row's current background, so the project status badge can knock out of it. */
  backdrop: SidebarSurfaceBackdrop;
  isHovered: boolean;
  isLoading: boolean;
  isCreating?: boolean;
  /** Marks the row of an archived workspace. Needs the project icon as its leading visual. */
  isArchived?: boolean;
  /** Dims the row's status, title, and metadata while keeping the trailing spinner crisp. */
  showArchiveIndicator?: boolean;
  isSelectionMode?: boolean;
  isBulkSelected?: boolean;
  shortcutNumber?: number | null;
  showShortcutBadge?: boolean;
  /** Keep the empty leading slot when the workspace has no active status. */
  reserveIdleStatusIndicatorSpace?: boolean;
  /** Takes the title's place, in a box exactly one title line tall, while renaming in place. */
  titleEditor?: ReactNode;
  children?: ReactNode;
}) {
  const {
    settings: { workspaceTitleSource },
  } = useAppSettings();
  const workspaceLabel = resolveSidebarWorkspacePrimaryLabel({ workspace, workspaceTitleSource });
  // The workspace carries label names; their colors live in its host's catalog, so the row is
  // where the two meet — the meta line is handed finished definitions.
  const labels = useWorkspaceLabelDefinitions(workspace.serverId, workspace.labels);
  const { titleStyle, leadingStyle, metaStyle } = useRowTextStyles({
    isHovered,
    isBulkSelected,
    isCreating,
    isArchived,
    backdrop,
    isArchiving: showArchiveIndicator,
  });

  return (
    <View style={styles.workspaceRowContent}>
      <View style={styles.workspaceRowMain}>
        <View style={leadingStyle}>
          <WorkspaceRowLeadingVisual
            workspace={workspace}
            isSelectionMode={isSelectionMode}
            isBulkSelected={isBulkSelected}
            leadingProjectName={leadingProjectName}
            leadingProjectIconDataUri={leadingProjectIconDataUri}
            backdrop={backdrop}
            isLoading={isLoading}
            isArchived={isArchived}
            reserveIdleStatusIndicatorSpace={reserveIdleStatusIndicatorSpace}
          />
        </View>
        <View style={styles.workspaceContentColumn}>
          <View style={styles.workspaceTitleRow}>
            {titleEditor ? (
              <View style={styles.workspaceTitleEditorSlot}>{titleEditor}</View>
            ) : (
              <Text
                style={titleStyle}
                numberOfLines={1}
                testID={`sidebar-workspace-title-${workspace.workspaceKey}`}
              >
                {workspaceLabel}
              </Text>
            )}
            <WorkspaceTitleTrailing
              workspaceKey={workspace.workspaceKey}
              waitingOn={workspace.waitingOn}
              heartbeatCount={workspace.heartbeatCount}
            >
              {children}
            </WorkspaceTitleTrailing>
          </View>
          <View style={metaStyle}>
            <WorkspaceMetaRow
              currentBranch={workspace.currentBranch}
              projectName={leadingProjectName}
              hostBadge={hostBadge ?? null}
              prHint={workspace.prHint}
              serviceSummary={serviceSummary}
              labels={labels}
              workspace={workspace}
            />
          </View>
        </View>
      </View>
      {!isSelectionMode && showShortcutBadge && shortcutNumber !== null ? (
        <View style={styles.shortcutBadgeOverlay} pointerEvents="none">
          <SidebarWorkspaceShortcutBadge number={shortcutNumber} />
        </View>
      ) : null}
    </View>
  );
});

/** How the row's state weighs its title, leading visual and meta line. */
function useRowTextStyles({
  isHovered,
  isBulkSelected,
  isCreating,
  isArchived,
  backdrop,
  isArchiving,
}: {
  isHovered: boolean;
  isBulkSelected: boolean;
  isCreating: boolean;
  isArchived: boolean;
  backdrop: SidebarSurfaceBackdrop;
  isArchiving: boolean;
}) {
  const highlighted = isHovered || isBulkSelected;
  const receded = isArchived && archivedRowRecedes(backdrop);
  return useMemo(
    () => ({
      titleStyle: [
        styles.workspaceBranchText,
        highlighted && styles.workspaceBranchTextHovered,
        isCreating && styles.workspaceBranchTextCreating,
        receded && archivedMarkStyles.receded,
        isArchiving && styles.workspaceBranchTextArchiving,
      ],
      leadingStyle: [styles.leadingVisualWrapper, isArchiving && styles.archivingDimmed],
      metaStyle: [receded && archivedMarkStyles.receded, isArchiving && styles.archivingDimmed],
    }),
    [highlighted, isCreating, receded, isArchiving],
  );
}

/**
 * The right end of the title line: the waiting count, the heartbeat count, then the slot for the
 * time or diff.
 */
function WorkspaceTitleTrailing({
  workspaceKey,
  waitingOn,
  heartbeatCount,
  children,
}: {
  workspaceKey: string;
  waitingOn: number;
  heartbeatCount: number;
  children?: ReactNode;
}) {
  const { waitingCount: showWaitingCount, heartbeats: showHeartbeats } = useSidebarRowItems();
  return (
    <View style={styles.workspaceTitleTrailing}>
      {showWaitingCount && waitingOn > 0 ? (
        <View style={styles.titleLineBadge}>
          <WorkspaceWaitingCount
            count={waitingOn}
            testID={`sidebar-workspace-waiting-count-${workspaceKey}`}
          />
        </View>
      ) : null}
      {showHeartbeats && heartbeatCount > 0 ? (
        <View style={styles.titleLineBadge}>
          <WorkspaceHeartbeatCount
            count={heartbeatCount}
            testID={`sidebar-workspace-heartbeat-count-${workspaceKey}`}
          />
        </View>
      ) : null}
      <View style={sidebarWorkspaceRowStyles.rowRight}>{children}</View>
    </View>
  );
}

function WorkspaceSelectionCheckbox({
  checked,
  workspaceKey,
}: {
  checked: boolean;
  workspaceKey: string;
}) {
  return (
    <View style={styles.workspaceStatusDot} testID={`sidebar-workspace-checkbox-${workspaceKey}`}>
      <View style={checked ? styles.selectionCheckboxChecked : styles.selectionCheckbox}>
        {checked ? <ThemedCheck size={11} strokeWidth={2.5} uniProps={checkedIconMapping} /> : null}
      </View>
    </View>
  );
}

function WorkspaceStatusIndicator({
  bucket,
  workspaceKind,
  loading = false,
  reserveIdleSpace = true,
}: {
  bucket: SidebarWorkspaceEntry["statusBucket"];
  workspaceKind: SidebarWorkspaceEntry["workspaceKind"];
  loading?: boolean;
  reserveIdleSpace?: boolean;
}) {
  // Busy is the only status that moves, and it is the ring rather than a dot for the same
  // reason it is a dot elsewhere: every status in the sidebar sits in this one slot, so busy
  // has to fill it without displacing anything. A row starting up and a row working are both
  // busy, so they share the ring and differ only in testID.
  if (loading) {
    return (
      <View style={styles.workspaceStatusDot} testID="workspace-status-indicator-loading">
        <StatusRing />
      </View>
    );
  }

  if (shouldRenderSyncedStatusLoader({ bucket })) {
    return (
      <View style={styles.workspaceStatusDot} testID="workspace-status-indicator-running">
        <StatusRing />
      </View>
    );
  }

  if (bucket === "waiting") {
    return (
      <View style={styles.workspaceStatusDot} testID="workspace-status-indicator-waiting">
        <StatusWaitingRing />
      </View>
    );
  }

  if (bucket === "needs_input") {
    return (
      <View style={styles.workspaceStatusDot} testID="workspace-status-indicator-needs_input">
        <ThemedCircleAlert size={STATUS_INDICATOR_ALERT_SIZE} uniProps={needsInputColorMapping} />
      </View>
    );
  }

  if (bucket === "attention") {
    return (
      <View style={styles.workspaceStatusDot} testID="workspace-status-indicator-attention">
        <View style={styles.standaloneStatusDot} />
      </View>
    );
  }

  if (bucket === "done") {
    // An idle row still gets a dot rather than an empty slot. Nested rows are marked as
    // workspaces by indentation alone, and with nothing in the leading slot the rail has no
    // edge to read against — a workspace carrying its own glyph starts looking like a project
    // header. The dot is muted to half opacity so it holds the rail without reporting status.
    return reserveIdleSpace ? (
      <View style={styles.workspaceStatusDot} testID="workspace-status-indicator-done">
        <View style={styles.idleStatusDot} />
      </View>
    ) : null;
  }

  let KindIcon: typeof Monitor;
  if (workspaceKind === "local_checkout") KindIcon = Monitor;
  else if (workspaceKind === "worktree") KindIcon = FolderGit2;
  else KindIcon = Folder;

  const dotColorStyle = getStatusDotColorStyle(bucket);
  return (
    <View style={styles.workspaceStatusDot} testID={`workspace-status-indicator-${bucket}`}>
      <DensityIcon icon={KindIcon} size="sm" color="foregroundMuted" />
      {dotColorStyle ? <StatusDotOverlay dotColorStyle={dotColorStyle} /> : null}
    </View>
  );
}

function StatusDotOverlay({ dotColorStyle }: { dotColorStyle: ViewStyle }) {
  return <View style={[styles.statusDotOverlay, dotColorStyle]} />;
}

function getStatusDotColorStyle(bucket: SidebarStateBucket) {
  switch (bucket) {
    case "needs_input":
      return styles.statusDotNeedsInput;
    case "failed":
      return styles.statusDotFailed;
    case "running":
    case "waiting":
      return styles.statusDotRunning;
    case "attention":
      return styles.statusDotAttention;
    case "done":
      return null;
  }
}

export const sidebarWorkspaceRowStyles = StyleSheet.create((theme) => {
  const metrics = sidebarMetrics(theme.fontSize.base);
  return {
    rowRight: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: theme.spacing[2],
      flexShrink: 0,
    },
    shortcutBadge: {
      minWidth: 18,
      height: 18,
      paddingHorizontal: theme.spacing[1],
      alignItems: "center",
      justifyContent: "center",
      borderRadius: theme.borderRadius.sm,
      borderWidth: 1,
      borderColor: theme.colors.surface2,
      backgroundColor: theme.colors.surface0,
      flexShrink: 0,
    },
    shortcutBadgeText: {
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
      fontWeight: theme.fontWeight.medium,
      lineHeight: 14,
    },
    hidden: { opacity: 0 },
    // The time or diff ends on the rail's visible edge, past the slot's; the kebab overlay keeps the
    // slot's edge and its scrim reaches the text's.
    trailingText: { marginRight: TRAILING_TEXT_END_MARGIN },
    // Stays position:relative at zero width so the absolutely-positioned kebab keeps
    // anchoring to the same right edge whether or not the slot holds anything.
    trailingActionSlot: {
      position: "relative",
      minHeight: metrics.titleLine,
      flexShrink: 0,
      alignItems: "flex-end",
      justifyContent: metrics.scale === 1 ? "flex-start" : "center",
    },
    trailingActionSlotReserved: { minWidth: 18 },
    trailingActionOverlay: {
      position: "absolute",
      top: 0,
      right: 0,
      flexDirection: "row",
      height: metrics.titleLine,
      alignItems: "center",
    },
  };
});

export function SidebarWorkspaceShortcutBadge({ number }: { number: number }) {
  return (
    <View style={sidebarWorkspaceRowStyles.shortcutBadge}>
      <Text style={sidebarWorkspaceRowStyles.shortcutBadgeText}>{number}</Text>
    </View>
  );
}

export type SidebarWorkspaceTrailingPresentation = "visible" | "hidden" | "absent";

/**
 * What the trailing slot shows for a row. Derived in one place because three row renderers
 * share it: the two project-mode rows and the status-mode row. The rule used to be copied
 * into each of them and immediately drifted — one call site kept hiding the diff after the
 * others stopped.
 *
 * The trailing content survives the kebab on hover and fades under the scrim instead of
 * blinking out. Touch has no hover, so its permanent kebab still hides the content outright
 * rather than scrimming an unhovered row whose background doesn't match the gradient.
 */
export function resolveTrailingActionVisibility({
  workspace,
  trailing,
  hasArchiveAction,
  isHovered,
  isTouchPlatform,
  showShortcut,
  isSelectionMode = false,
  showArchiveIndicator = false,
}: {
  workspace: SidebarWorkspaceEntry;
  trailing: SidebarWorkspaceTrailing;
  hasArchiveAction: boolean;
  isHovered: boolean;
  isTouchPlatform: boolean;
  showShortcut: boolean;
  isSelectionMode?: boolean;
  showArchiveIndicator?: boolean;
}): {
  trailingPresentation: SidebarWorkspaceTrailingPresentation;
  showKebab: boolean;
  showArchiveButton: boolean;
  showArchivingSpinner: boolean;
  showScrim: boolean;
  renderSlot: boolean;
  reserveSlotWidth: boolean;
} {
  const hasTrailing = hasSidebarWorkspaceTrailing({ workspace, trailing });
  const allowRowActions = hasArchiveAction && !isSelectionMode;
  // Touch permanently replaces the stats with the menu. Only temporary shortcut hints and the
  // archiving spinner conceal content while retaining its width, so desktop rows do not shift.
  const hasContent = hasTrailing && !(allowRowActions && isTouchPlatform);
  // The slot only holds width for something that permanently sits in it. Trailing content
  // does; the kebab only does on touch, where there is no hover for it to appear on and so
  // no scrim to let it overlay the title. Keeping this invariant across archiving ensures the
  // title column never changes width.
  const reserveSlotWidth = hasContent || (allowRowActions && isTouchPlatform);

  if (showArchiveIndicator) {
    return {
      trailingPresentation: hasContent ? "hidden" : "absent",
      showKebab: false,
      showArchiveButton: false,
      showArchivingSpinner: true,
      // On a pointer row without trailing content, scrim the title tail behind the spinner
      // using the row's current backdrop so the title never reflows.
      showScrim: !hasContent && !isTouchPlatform,
      renderSlot: true,
      reserveSlotWidth,
    };
  }

  const showKebab = Boolean(allowRowActions && (isHovered || isTouchPlatform)) && !showShortcut;
  let trailingPresentation: SidebarWorkspaceTrailingPresentation = "absent";
  if (hasContent) trailingPresentation = showShortcut ? "hidden" : "visible";
  return {
    trailingPresentation,
    showKebab,
    // One-click archive is a pointer affordance: on touch it would sit a few pixels from the
    // kebab and turn a miss into an archive.
    showArchiveButton: showKebab && isHovered && !isTouchPlatform,
    showArchivingSpinner: false,
    // The scrim paints the row's own hover background, so it can only be drawn on a hovered
    // row — over an unhovered one the gradient fades to the wrong color. That is also why
    // touch, which shows the kebab without ever hovering, never gets one.
    showScrim: showKebab && isHovered,
    renderSlot: allowRowActions || hasTrailing,
    reserveSlotWidth,
  };
}

export function SidebarWorkspaceTrailingActionSlot({
  reserveWidth,
  children,
}: {
  reserveWidth: boolean;
  children: ReactNode;
}) {
  return (
    <View
      style={[
        sidebarWorkspaceRowStyles.trailingActionSlot,
        reserveWidth && sidebarWorkspaceRowStyles.trailingActionSlotReserved,
      ]}
    >
      {children}
    </View>
  );
}

export function SidebarWorkspaceTrailingActionBase({
  presentation,
  children,
}: {
  presentation: SidebarWorkspaceTrailingPresentation;
  children: ReactNode;
}) {
  if (presentation === "absent") return null;
  return (
    <View
      style={[
        sidebarWorkspaceRowStyles.trailingText,
        presentation === "hidden" && sidebarWorkspaceRowStyles.hidden,
      ]}
    >
      {children}
    </View>
  );
}

export function SidebarWorkspaceTrailingActionOverlay({
  visible,
  scrimBackdrop,
  workspace,
  onArchiveButtonPress,
  showArchiveIndicator = false,
  indicatorLabel,
  children,
}: {
  visible: boolean;
  /** Fade the row into the kebab when something (the diff stat) is still rendered behind it. */
  scrimBackdrop?: SidebarSurfaceBackdrop;
  workspace: Pick<SidebarWorkspaceEntry, "workspaceKey" | "serverId" | "workspaceId">;
  /**
   * Shows the archive button left of the kebab, and the plugins' buttons left of that. They overlay
   * the title like the kebab does, so the scrim widens to cover them rather than the slot reserving
   * their width.
   */
  onArchiveButtonPress?: () => void;
  /** Replaces hover actions with a neutral spinner in the same trailing slot. */
  showArchiveIndicator?: boolean;
  /** What the spinner stands for, when it is not archiving. */
  indicatorLabel?: string;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  if (showArchiveIndicator) {
    return (
      <>
        {scrimBackdrop ? (
          <TrailingActionScrim
            backdrop={scrimBackdrop}
            width={SCRIM_WIDTH}
            overhang={TRAILING_TEXT_OVERHANG}
            testID="sidebar-workspace-trailing-scrim"
          />
        ) : null}
        <View
          style={sidebarWorkspaceRowStyles.trailingActionOverlay}
          testID="workspace-archive-pending-indicator"
        >
          <View style={styles.archivingSpinnerSlot}>
            <ThemedLoadingSpinner
              size={14}
              uniProps={foregroundMutedColorMapping}
              accessibilityLabel={indicatorLabel ?? t("sidebar.workspace.actions.archiving")}
            />
          </View>
        </View>
      </>
    );
  }
  if (!visible || !children) return null;
  return (
    <TrailingActions
      scrimBackdrop={scrimBackdrop}
      workspace={workspace}
      onArchiveButtonPress={onArchiveButtonPress}
    >
      {children}
    </TrailingActions>
  );
}

/** Its own component so only a row that is showing its actions holds state for them. */
function TrailingActions({
  scrimBackdrop,
  workspace,
  onArchiveButtonPress,
  children,
}: Pick<
  ComponentProps<typeof SidebarWorkspaceTrailingActionOverlay>,
  "scrimBackdrop" | "workspace" | "onArchiveButtonPress" | "children"
>) {
  // Counted as they draw, not as they are registered: the scrim must not hide the title behind a
  // button that rendered nothing on this row.
  const [pluginButtonCount, setPluginButtonCount] = useState(0);
  const handlePluginButtonDrawn = useCallback(() => {
    setPluginButtonCount((count) => count + 1);
    return () => setPluginButtonCount((count) => count - 1);
  }, []);
  const buttonCount = onArchiveButtonPress ? pluginButtonCount + 1 : 0;
  return (
    <>
      {scrimBackdrop ? (
        <TrailingActionScrim
          backdrop={scrimBackdrop}
          width={SCRIM_WIDTH + buttonCount * SIDEBAR_WORKSPACE_ROW_BUTTON_FOOTPRINT}
          overhang={TRAILING_TEXT_OVERHANG}
          testID="sidebar-workspace-trailing-scrim"
        />
      ) : null}
      <View style={sidebarWorkspaceRowStyles.trailingActionOverlay}>
        {onArchiveButtonPress ? (
          <>
            <PluginWorkspaceRowButtons
              serverId={workspace.serverId}
              workspaceId={workspace.workspaceId}
              onDrawn={handlePluginButtonDrawn}
            />
            <SidebarWorkspaceArchiveButton
              workspaceKey={workspace.workspaceKey}
              onArchive={onArchiveButtonPress}
            />
          </>
        ) : null}
        {children}
      </View>
    </>
  );
}

// The status dot centres on the title's first line, so both share its line height.

const styles = StyleSheet.create((theme) => {
  const metrics = sidebarMetrics(theme.fontSize.base);
  return {
    workspaceRowContent: {
      position: "relative",
    },
    workspaceRowMain: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: theme.spacing[2],
      width: "100%",
    },
    leadingVisualWrapper: {
      flexShrink: 0,
    },
    archivingDimmed: {
      opacity: 0.55,
    },
    archivingSpinnerSlot: {
      width: 18,
      height: metrics.titleLine,
      alignItems: "center",
      justifyContent: "center",
    },
    workspaceContentColumn: {
      flex: 1,
      minWidth: 0,
    },
    workspaceTitleRow: {
      flexDirection: "row",
      alignItems: "flex-start",
      justifyContent: "space-between",
      gap: theme.spacing[2],
    },
    // The waiting count and the slot for the time or diff, as far apart as items on the meta line.
    workspaceTitleTrailing: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: theme.spacing[1.5],
      flexShrink: 0,
    },
    // A row badge on the title line: centred on the line, so it never changes the row's height.
    titleLineBadge: {
      height: metrics.titleLine,
      justifyContent: "center",
    },
    shortcutBadgeOverlay: {
      position: "absolute",
      top: 1,
      right: 0,
    },
    workspaceStatusDot: {
      position: "relative",
      width: densityIconBox("md"),
      height: metrics.titleLine,
      borderRadius: theme.borderRadius.full,
      flexShrink: 0,
      alignItems: "center",
      justifyContent: "center",
    },
    selectionCheckbox: {
      width: bySizing({ touch: 18, pointer: 15 }),
      height: bySizing({ touch: 18, pointer: 15 }),
      borderRadius: theme.borderRadius.sm,
      borderWidth: 1.5,
      borderColor: theme.colors.borderAccent,
      alignItems: "center",
      justifyContent: "center",
    },
    selectionCheckboxChecked: {
      width: bySizing({ touch: 18, pointer: 15 }),
      height: bySizing({ touch: 18, pointer: 15 }),
      borderRadius: theme.borderRadius.sm,
      borderWidth: 1.5,
      borderColor: theme.colors.accent,
      backgroundColor: theme.colors.accent,
      alignItems: "center",
      justifyContent: "center",
    },
    statusDotOverlay: {
      position: "absolute",
      right: 0,
      bottom: 0,
      width: STATUS_INDICATOR_DOT_SIZE,
      height: STATUS_INDICATOR_DOT_SIZE,
      borderRadius: theme.borderRadius.full,
      borderWidth: 1,
    },
    standaloneStatusDot: {
      width: STATUS_INDICATOR_FILLED_DOT_SIZE,
      height: STATUS_INDICATOR_FILLED_DOT_SIZE,
      borderRadius: theme.borderRadius.full,
      backgroundColor: getStatusDotColor({ theme, bucket: "attention" }) ?? undefined,
    },
    idleStatusDot: {
      width: STATUS_INDICATOR_FILLED_DOT_SIZE,
      height: STATUS_INDICATOR_FILLED_DOT_SIZE,
      borderRadius: theme.borderRadius.full,
      backgroundColor: theme.colors.foregroundExtraMuted,
      opacity: 0.3,
    },
    // The title owns the first line outright now that the host, change request and CI moved
    // to the meta row, so it takes the full width the trailing slot leaves behind.
    workspaceBranchText: {
      color: theme.colors.foreground,
      fontSize: theme.fontSize.base,
      fontWeight: "400",
      lineHeight: metrics.titleLine,
      opacity: 0.76,
      flex: 1,
      minWidth: 0,
    },
    workspaceTitleEditorSlot: {
      height: metrics.titleLine,
      flex: 1,
      minWidth: 0,
    },
    workspaceBranchTextCreating: {
      opacity: 0.92,
    },
    workspaceBranchTextHovered: {
      opacity: 1,
    },
    workspaceBranchTextArchiving: {
      opacity: 0.45,
    },
    statusDotNeedsInput: {
      backgroundColor: getStatusDotColor({ theme, bucket: "needs_input" }) ?? undefined,
      borderColor: theme.colors.surface0,
    },
    statusDotFailed: {
      backgroundColor: getStatusDotColor({ theme, bucket: "failed" }) ?? undefined,
      borderColor: theme.colors.surface0,
    },
    statusDotRunning: {
      backgroundColor: getStatusDotColor({ theme, bucket: "running" }) ?? undefined,
      borderColor: theme.colors.surface0,
    },
    statusDotAttention: {
      backgroundColor: getStatusDotColor({ theme, bucket: "attention" }) ?? undefined,
      borderColor: theme.colors.surface0,
    },
  };
});
