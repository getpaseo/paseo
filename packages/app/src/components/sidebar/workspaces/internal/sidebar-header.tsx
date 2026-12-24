import { memo, useCallback, useMemo, useState, type Ref } from "react";
import { router, type Href } from "expo-router";
import { useTranslation } from "react-i18next";
import { Text, View, type PointerEvent } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import CircleAlert from "lucide-react-native/icons/circle-alert";
import CircleCheck from "lucide-react-native/icons/circle-check";
import CircleX from "lucide-react-native/icons/circle-x";
import ExternalLink from "lucide-react-native/icons/external-link";
import ListChevronsDownUp from "lucide-react-native/icons/list-chevrons-down-up";
import ListChevronsUpDown from "lucide-react-native/icons/list-chevrons-up-down";
import Settings from "lucide-react-native/icons/settings";
import Trash2 from "lucide-react-native/icons/trash";
import type { DraggableListDragHandleProps } from "@/components/draggable-list.types";
import { NoProjectFolderIcon } from "@/components/icons/no-project-folder-icon";
import { PieCircleIcon } from "@/components/icons/pie-circle-icon";
import {
  SIDEBAR_DISPLAY_MENU_TRIGGER_SIZE,
  SidebarDisplayPreferencesMenu,
} from "@/components/sidebar/display-preferences/menu";
import { ProjectLeadingVisual } from "@/components/sidebar/project-leading-visual";
import {
  SidebarGroupChevron,
  SidebarGroupNewWorkspaceButton,
  SidebarInlineChevron,
  sidebarGroupStyles,
} from "@/components/sidebar/sidebar-group-header";
import { sectionActionSlot } from "@/components/sidebar/sidebar-metrics";
import { getSidebarRowBackdrop } from "@/components/sidebar/sidebar-row-backdrop";
import { SidebarSectionHeader } from "@/components/sidebar/sidebar-section-header";
import { useLongPressDragInteraction } from "@/components/sidebar/use-long-press-drag-interaction";
import { WaitingRingIcon } from "@/components/status-ring/waiting";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { controlSizingForLayout } from "@/components/ui/control-geometry";
import { DensityIcon } from "@/components/ui/density-icon";
import { isHoverPointer } from "@/components/ui/menu/menu-pointer";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useIsCompactFormFactor } from "@/constants/layout";
import { getIsElectron, isWeb as platformIsWeb } from "@/constants/platform";
import { useToast } from "@/contexts/toast-context";
import { getDesktopHost } from "@/desktop/host";
import { useRevealsWithoutHover } from "@/hooks/hover-reveal";
import type { StatusBucket } from "@/hooks/sidebar-status-view-model";
import { useLocalDaemonServerId } from "@/hooks/use-is-local-daemon";
import { useRemoveProject } from "@/projects/use-remove-project";
import { densityIconBox, densityIconProps } from "@/styles/density";
import type { SidebarSurfaceBackdrop } from "@/styles/surface-backdrop";
import type { Theme } from "@/styles/theme";
import { buildNewWorkspaceRoute, buildProjectSettingsRoute } from "@/utils/host-routes";
import { resolveProjectCreateHost } from "@/utils/sidebar-project-row-model";
import { getStatusDotColor } from "@/utils/status-dot-color";
import { OpenInFileManagerMenuItem } from "@/workspace/open-in-file-manager/menu-item";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { useSidebarDisplayModel, useSidebarModelStores } from "./model-provider";
import { resolveNoProjectCreateServerId } from "./projection";
import type { CreateTarget, Fold, Header, Mark, ProjectHeaderMenu } from "./types";

const ThemedExternalLink = withUnistyles(ExternalLink);
const ThemedListChevronsDownUp = withUnistyles(ListChevronsDownUp);
const ThemedListChevronsUpDown = withUnistyles(ListChevronsUpDown);
const ThemedTrash2 = withUnistyles(Trash2);
const ThemedSettings = withUnistyles(Settings);
const ThemedCircleAlert = withUnistyles(CircleAlert);
const ThemedCircleCheck = withUnistyles(CircleCheck);
const ThemedWaitingRingIcon = withUnistyles(WaitingRingIcon);
const ThemedHalfCircle = withUnistyles(function HalfCircle(props: { size: number; color: string }) {
  return <PieCircleIcon {...props} fraction={0.5} />;
});
const ThemedCircleX = withUnistyles(CircleX);

const foregroundMutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});
const mutedGroupIconProps = densityIconProps("sm", (theme) => ({
  color: theme.colors.foregroundMuted,
}));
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

const trash2LeadingIcon = <ThemedTrash2 size={14} uniProps={foregroundMutedColorMapping} />;
const settingsLeadingIcon = <ThemedSettings size={14} uniProps={foregroundMutedColorMapping} />;
const openInNewWindowLeadingIcon = (
  <ThemedExternalLink size={14} uniProps={foregroundMutedColorMapping} />
);

function CollapseAllProjectsAction() {
  const { t } = useTranslation();
  const groupMode = useSidebarViewStore((state) => state.groupMode);
  const { allProjects, resolvedProjectFilters } = useSidebarDisplayModel();
  const collapsedProjectKeys = useSidebarCollapsedSectionsStore(
    (state) => state.collapsedProjectKeys,
  );
  const setProjectsCollapsed = useSidebarCollapsedSectionsStore(
    (state) => state.setProjectsCollapsed,
  );

  const visibleProjectKeys = useMemo(() => {
    if (resolvedProjectFilters.length === 0) {
      return allProjects.map((project) => project.viewKey);
    }
    const allowed = new Set(resolvedProjectFilters);
    return allProjects
      .filter((project) => allowed.has(project.viewKey))
      .map((project) => project.viewKey);
  }, [allProjects, resolvedProjectFilters]);

  const allCollapsed =
    visibleProjectKeys.length > 0 &&
    visibleProjectKeys.every((key) => collapsedProjectKeys.has(key));

  const handlePress = useCallback(() => {
    setProjectsCollapsed(visibleProjectKeys, !allCollapsed);
  }, [allCollapsed, setProjectsCollapsed, visibleProjectKeys]);

  if (groupMode !== "project" || visibleProjectKeys.length === 0) {
    return null;
  }

  const label = t(
    allCollapsed
      ? "sidebar.display.expandAllProjects"
      : "sidebar.display.collapseAllProjects",
  );

  return (
    <Tooltip delayDuration={300}>
      <TooltipTrigger asChild>
        <PressHighlight
          onPress={handlePress}
          accessibilityRole="button"
          accessibilityLabel={label}
          testID="sidebar-header-toggle-collapse-all-projects"
          style={styles.headerIconButton}
        >
          {allCollapsed ? (
            <ThemedListChevronsUpDown size={14} uniProps={foregroundMutedColorMapping} />
          ) : (
            <ThemedListChevronsDownUp size={14} uniProps={foregroundMutedColorMapping} />
          )}
        </PressHighlight>
      </TooltipTrigger>
      <TooltipContent side="bottom" align="center" offset={8}>
        <Text style={styles.tooltipText}>{label}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

function DisplayMenuAction() {
  const { t } = useTranslation();
  return (
    <View style={styles.headerActionsRow}>
      <CollapseAllProjectsAction />
      <Tooltip delayDuration={300}>
        <TooltipTrigger asChild>
          <View style={styles.displayMenuRailSlot}>
            <SidebarDisplayPreferencesMenu />
          </View>
        </TooltipTrigger>
        <TooltipContent side="bottom" align="center" offset={8}>
          <Text style={styles.tooltipText}>{t("sidebar.display.trigger")}</Text>
        </TooltipContent>
      </Tooltip>
    </View>
  );
}

// One element for every render, so SidebarSectionHeader's `actions` prop keeps its identity.
const displayMenuAction = <DisplayMenuAction />;

function navigateToCreateTarget(
  target: CreateTarget,
  activeServerId: string | null,
  onBeforeCreateNavigate?: () => void,
): void {
  onBeforeCreateNavigate?.();
  if (target.kind === "inProject") {
    const host = resolveProjectCreateHost(target, activeServerId);
    router.navigate(
      buildNewWorkspaceRoute({
        serverId: host.serverId,
        sourceDirectory: host.iconWorkingDir,
        displayName: target.displayName,
        projectId: host.projectId,
      }) as Href,
    );
    return;
  }
  const serverId = resolveNoProjectCreateServerId(target, activeServerId);
  router.navigate(buildNewWorkspaceRoute({ serverId, noProject: true }) as Href);
}

export interface SidebarHeaderProps {
  header: Header;
  peek?: boolean;
  onToggleFold: (fold: Fold) => void;
  onExpand?: () => void;
  onBeforeCreateNavigate?: () => void;
  drag?: () => void;
  isDragging?: boolean;
  dragHandleProps?: DraggableListDragHandleProps;
}

/**
 * Generic header renderer for both section-level and group-level sidebar headers.
 * Switches solely on `header.level`, `header.mark`, `header.chevron`, `header.create`,
 * `header.displayMenu`, and `header.menu`.
 */
export const SidebarHeader = memo(function SidebarHeader({
  header,
  peek = false,
  onToggleFold,
  onExpand,
  onBeforeCreateNavigate,
  drag,
  isDragging = false,
  dragHandleProps,
}: SidebarHeaderProps) {
  if (header.level === "section") {
    return <SectionLevelHeader header={header} peek={peek} onToggleFold={onToggleFold} />;
  }
  return (
    <GroupLevelHeader
      header={header}
      onToggleFold={onToggleFold}
      onExpand={onExpand}
      onBeforeCreateNavigate={onBeforeCreateNavigate}
      drag={drag}
      isDragging={isDragging}
      dragHandleProps={dragHandleProps}
    />
  );
});

function SectionLevelHeader({
  header,
  peek,
  onToggleFold,
}: {
  header: Header;
  peek: boolean;
  onToggleFold: (fold: Fold) => void;
}) {
  const isCompact = useIsCompactFormFactor();
  const handleToggle = useCallback(() => {
    onToggleFold(header.fold);
  }, [header.fold, onToggleFold]);

  return (
    <SidebarSectionHeader
      title={header.title}
      collapsed={header.collapsed}
      onToggle={handleToggle}
      ruled={header.ruled ?? true}
      showRule={header.showRule ?? true}
      peek={peek}
      chevron={header.chevron === "trailing" ? "trailing" : "afterTitle"}
      actions={header.displayMenu && !isCompact ? displayMenuAction : undefined}
      testID={header.testID}
    />
  );
}

function GroupLevelHeader({
  header,
  onToggleFold,
  onExpand,
  onBeforeCreateNavigate,
  drag,
  isDragging,
  dragHandleProps,
}: {
  header: Header;
  onToggleFold: (fold: Fold) => void;
  onExpand?: () => void;
  onBeforeCreateNavigate?: () => void;
  drag?: () => void;
  isDragging: boolean;
  dragHandleProps?: DraggableListDragHandleProps;
}) {
  if (header.menu) {
    return (
      <GroupHeaderWithMenu
        header={header}
        menu={header.menu}
        onToggleFold={onToggleFold}
        onExpand={onExpand}
        onBeforeCreateNavigate={onBeforeCreateNavigate}
        drag={drag}
        isDragging={isDragging}
        dragHandleProps={dragHandleProps}
      />
    );
  }
  return (
    <PlainGroupHeader
      header={header}
      onToggleFold={onToggleFold}
      onExpand={onExpand}
      onBeforeCreateNavigate={onBeforeCreateNavigate}
      drag={drag}
      isDragging={isDragging}
      dragHandleProps={dragHandleProps}
    />
  );
}

function resolveProjectLocalPath(menu: ProjectHeaderMenu, localServerId: string | null): string {
  if (!localServerId) return "";
  return menu.hosts.find((host) => host.serverId === localServerId)?.iconWorkingDir.trim() ?? "";
}

function GroupHeaderWithMenu({
  header,
  menu,
  onToggleFold,
  onExpand,
  onBeforeCreateNavigate,
  drag,
  isDragging,
  dragHandleProps,
}: {
  header: Header;
  menu: ProjectHeaderMenu;
  onToggleFold: (fold: Fold) => void;
  onExpand?: () => void;
  onBeforeCreateNavigate?: () => void;
  drag?: () => void;
  isDragging: boolean;
  dragHandleProps?: DraggableListDragHandleProps;
}) {
  const [isHovered, setIsHovered] = useState(false);
  const [isHighlighted, setIsHighlighted] = useState(false);
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const localDaemonServerId = useLocalDaemonServerId();
  const projectPath = resolveProjectLocalPath(menu, localDaemonServerId);
  const settingsTarget = menu.hosts[0] ?? null;
  const { isRemoving, removeProject } = useRemoveProject({
    displayName: menu.projectName,
    hosts: menu.hosts,
  });

  const interaction = useLongPressDragInteraction({
    drag,
    menuController: null,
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
    if (header.collapsed) onExpand?.();
    onToggleFold(header.fold);
  }, [header.collapsed, header.fold, interaction.didLongPressRef, onExpand, onToggleFold]);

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

  const rowStyle = useMemo(
    () => [
      sidebarGroupStyles.header,
      styles.groupHeaderWithMenu,
      isDragging && styles.groupHeaderDragging,
      isHovered && sidebarGroupStyles.headerHovered,
    ],
    [isDragging, isHovered],
  );
  const backdrop = getSidebarRowBackdrop({
    isDragging,
    isHighlighted,
    selected: false,
    isHovered,
  });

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
          aria-expanded={!header.collapsed}
          style={rowStyle}
          highlightStyle={sidebarGroupStyles.headerPressed}
          onHighlightChange={setIsHighlighted}
          onPressIn={interaction.handlePressIn}
          onTouchMove={interaction.handleTouchMove}
          onPressOut={interaction.handlePressOut}
          onPress={handlePress}
          testID={header.testID}
        >
          <GroupHeaderBody
            header={header}
            isHovered={isHovered}
            backdrop={backdrop}
            isArchiving={isRemoving}
            onBeforeCreateNavigate={onBeforeCreateNavigate}
          />
        </ContextMenuTrigger>
      </View>
      <ContextMenuContent
        align="start"
        width={220}
        testID={`sidebar-project-context-menu-${menu.viewKey}`}
      >
        <ProjectMenuItems
          projectViewKey={menu.viewKey}
          settingsTarget={settingsTarget}
          projectPath={projectPath}
          onRemoveProject={removeProject}
          removeProjectStatus={isRemoving ? "pending" : "idle"}
        />
      </ContextMenuContent>
    </ContextMenu>
  );
}

function PlainGroupHeader({
  header,
  onToggleFold,
  onExpand,
  onBeforeCreateNavigate,
  drag,
  isDragging,
  dragHandleProps,
}: {
  header: Header;
  onToggleFold: (fold: Fold) => void;
  onExpand?: () => void;
  onBeforeCreateNavigate?: () => void;
  drag?: () => void;
  isDragging: boolean;
  dragHandleProps?: DraggableListDragHandleProps;
}) {
  const [isHovered, setIsHovered] = useState(false);
  const [isHighlighted, setIsHighlighted] = useState(false);

  const interaction = useLongPressDragInteraction({
    drag,
    menuController: null,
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
    if (header.collapsed) onExpand?.();
    onToggleFold(header.fold);
  }, [header.collapsed, header.fold, interaction.didLongPressRef, onExpand, onToggleFold]);

  const handlePointerEnter = useCallback((event: PointerEvent) => {
    if (isHoverPointer(event)) setIsHovered(true);
  }, []);
  const handlePointerLeave = useCallback((event: PointerEvent) => {
    if (isHoverPointer(event)) setIsHovered(false);
  }, []);

  const rowStyle = useMemo(
    () => [
      sidebarGroupStyles.header,
      isDragging && styles.groupHeaderDragging,
      isHovered && sidebarGroupStyles.headerHovered,
    ],
    [isDragging, isHovered],
  );
  const backdrop = getSidebarRowBackdrop({
    isDragging,
    isHighlighted,
    selected: false,
    isHovered,
  });
  const hasExplicitLabel = header.label !== header.title;
  const accessibilityState = useMemo(
    () => (hasExplicitLabel ? { expanded: !header.collapsed } : undefined),
    [hasExplicitLabel, header.collapsed],
  );

  return (
    <View
      {...dragAttributes}
      {...dragHandleProps?.listeners}
      ref={dragHandleProps?.setActivatorNodeRef as unknown as Ref<View>}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
    >
      <PressHighlight
        accessibilityRole={hasExplicitLabel && platformIsWeb ? undefined : "button"}
        accessibilityLabel={hasExplicitLabel ? header.label : undefined}
        accessibilityState={accessibilityState}
        aria-expanded={!header.collapsed}
        style={rowStyle}
        highlightStyle={sidebarGroupStyles.headerPressed}
        onHighlightChange={setIsHighlighted}
        onPressIn={drag ? interaction.handlePressIn : undefined}
        onTouchMove={drag ? interaction.handleTouchMove : undefined}
        onPressOut={drag ? interaction.handlePressOut : undefined}
        onPress={handlePress}
        testID={header.testID}
      >
        <GroupHeaderBody
          header={header}
          isHovered={isHovered}
          backdrop={backdrop}
          isArchiving={false}
          onBeforeCreateNavigate={onBeforeCreateNavigate}
        />
      </PressHighlight>
    </View>
  );
}

function GroupHeaderBody({
  header,
  isHovered,
  backdrop,
  isArchiving,
  onBeforeCreateNavigate,
}: {
  header: Header;
  isHovered: boolean;
  backdrop: SidebarSurfaceBackdrop;
  isArchiving: boolean;
  onBeforeCreateNavigate?: () => void;
}) {
  const { t } = useTranslation();
  const revealsWithoutHover = useRevealsWithoutHover();
  const isTouchSizing = controlSizingForLayout(useIsCompactFormFactor()) === "touch";

  const stores = useSidebarModelStores();
  const create = header.create;
  const handleCreate = useCallback(() => {
    if (!create) return;
    navigateToCreateTarget(create, stores.selectionStore.getRawServerId(), onBeforeCreateNavigate);
  }, [create, onBeforeCreateNavigate, stores]);

  const showInlineChevron =
    header.chevron === "afterTitle" || (header.chevron === "adaptive" && isTouchSizing);
  const showTrailingChevron =
    header.chevron === "trailing" || (header.chevron === "adaptive" && !isTouchSizing);
  const hasTrailingActions = create !== null || showTrailingChevron;

  let createAccessibilityLabel = "";
  if (create) {
    createAccessibilityLabel =
      create.kind === "inProject"
        ? t("sidebar.workspace.actions.createWorkspaceFor", { projectName: create.displayName })
        : t("sidebar.noProject.createWorkspace");
  }

  return (
    <>
      <View style={styles.groupHeaderLeft}>
        {header.mark ? (
          <GroupHeaderMark
            mark={header.mark}
            title={header.title}
            backdrop={backdrop}
            isArchiving={isArchiving}
          />
        ) : null}
        <View style={styles.titleGroup}>
          <Text style={sidebarGroupStyles.name} numberOfLines={1}>
            {header.title}
          </Text>
          {showInlineChevron ? (
            <SidebarInlineChevron
              collapsed={header.collapsed}
              testID={header.inlineChevronTestID}
            />
          ) : null}
        </View>
      </View>
      {hasTrailingActions ? (
        <View style={sidebarGroupStyles.trailingActions}>
          {create ? (
            <SidebarGroupNewWorkspaceButton
              accessibilityLabel={createAccessibilityLabel}
              onPress={handleCreate}
              visible={isHovered || revealsWithoutHover}
              testID={create.testID}
            />
          ) : null}
          {showTrailingChevron ? <SidebarGroupChevron collapsed={header.collapsed} /> : null}
        </View>
      ) : null}
    </>
  );
}

function GroupHeaderMark({
  mark,
  title,
  backdrop,
  isArchiving,
}: {
  mark: Mark;
  title: string;
  backdrop: SidebarSurfaceBackdrop;
  isArchiving: boolean;
}) {
  switch (mark.kind) {
    case "icon":
      return (
        <ProjectLeadingVisual
          displayName={title}
          iconDataUri={mark.uri}
          statusBucket={mark.status}
          projectViewKey={mark.viewKey}
          backdrop={backdrop}
          isArchiving={isArchiving}
        />
      );
    case "folder":
      return (
        <View style={styles.leadingVisualSlot}>
          <DensityIcon icon={NoProjectFolderIcon} size="md" color="foregroundMuted" />
        </View>
      );
    case "bucket":
      return (
        <View style={styles.leadingVisualSlot}>
          <StatusBucketIcon bucket={mark.bucket} />
        </View>
      );
  }
}

function StatusBucketIcon({ bucket }: { bucket: StatusBucket }) {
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
      return <ThemedWaitingRingIcon uniProps={waitingGroupIconProps} />;
    case "done":
      return <ThemedCircleCheck uniProps={mutedGroupIconProps} />;
  }
}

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

const styles = StyleSheet.create((theme) => ({
  headerActionsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  headerIconButton: {
    width: 28,
    height: 28,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.md,
  },
  displayMenuRailSlot: sectionActionSlot(SIDEBAR_DISPLAY_MENU_TRIGGER_SIZE),
  tooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.popoverForeground,
  },
  groupHeaderWithMenu: {
    position: "relative",
    justifyContent: "space-between",
  },
  groupHeaderDragging: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
    borderWidth: 1,
    borderColor: theme.colors.border,
    transform: [{ scale: 1.02 }],
    zIndex: 3,
    ...theme.shadow.md,
  },
  groupHeaderLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flex: 1,
    minWidth: 0,
  },
  titleGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flex: 1,
    minWidth: 0,
  },
  leadingVisualSlot: {
    position: "relative",
    width: densityIconBox("md"),
    height: densityIconBox("md"),
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
}));
