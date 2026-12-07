import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { View, type PressableStateCallbackType } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import ArchiveRestore from "lucide-react-native/icons/archive-restore";
import MoreVertical from "lucide-react-native/icons/ellipsis-vertical";
import {
  openArchivedWorkspace,
  restoreArchivedWorkspace,
  type ArchivedWorkspace,
} from "@/archived-workspaces";
import { getSidebarRowBackdrop } from "@/components/sidebar/sidebar-row-backdrop";
import { resolveSidebarWorkspaceAccessibilityLabel } from "@/components/sidebar/sidebar-workspace-title";
import {
  SidebarWorkspaceRowContent,
  SidebarWorkspaceTrailingActionBase,
  SidebarWorkspaceTrailingActionOverlay,
  SidebarWorkspaceTrailingActionSlot,
  type SidebarWorkspaceRowSubject,
} from "@/components/sidebar/sidebar-workspace-row-content";
import { useOpenKebabMenuVisibility } from "@/components/sidebar/use-open-kebab-menu-visibility";
import { WorkspaceTimestamp } from "@/components/sidebar/workspace-trailing";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { bySizing } from "@/components/ui/control-geometry";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useToast } from "@/contexts/toast-api-context";
import { isWeb } from "@/constants/platform";
import type { HostBadgeModel } from "@/hosts/appearance";
import { useRevealsWithoutHover } from "@/hooks/hover-reveal";
import { useAppSettings } from "@/hooks/use-settings";
import { density, densityIconProps } from "@/styles/density";
import type { SidebarSurfaceBackdrop } from "@/styles/surface-backdrop";
import type { Theme } from "@/styles/theme";
import { toErrorMessage } from "@/utils/error-messages";
import type { RowProject } from "./use-row-projects";

const ThemedArchiveRestore = withUnistyles(ArchiveRestore);
const ThemedMoreVertical = withUnistyles(MoreVertical);
const mutedMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const triggerIconProps = densityIconProps("sm", mutedMapping);
const triggerIconHoveredProps = densityIconProps("sm", (theme: Theme) => ({
  color: theme.colors.foreground,
}));
const restoreLeadingIcon = <ThemedArchiveRestore size={14} uniProps={mutedMapping} />;
const NO_LABELS: string[] = [];

function renderTriggerIcon({ hovered }: { hovered?: boolean }) {
  return <ThemedMoreVertical uniProps={hovered ? triggerIconHoveredProps : triggerIconProps} />;
}

function triggerStyle({ hovered = false }: PressableStateCallbackType & { hovered?: boolean }) {
  return [styles.trigger, hovered && styles.triggerHovered];
}

/** An archived workspace row has no status: what it shows on the right is when it was archived. */
function toRowSubject(
  workspace: ArchivedWorkspace,
  projectViewKey: string,
): SidebarWorkspaceRowSubject {
  return {
    workspaceKey: workspace.key,
    serverId: workspace.serverId,
    workspaceId: workspace.workspaceId,
    projectViewKey,
    name: workspace.name,
    currentBranch: workspace.branch,
    statusBucket: "done",
    workspaceKind: "directory",
    labels: NO_LABELS,
    waitingOn: 0,
    prHint: null,
  };
}

function useRestore(workspace: ArchivedWorkspace) {
  const toast = useToast();
  const [restoring, setRestoring] = useState(false);
  const restore = useCallback(() => {
    setRestoring(true);
    restoreArchivedWorkspace(workspace)
      .catch((error: unknown) => toast.error(toErrorMessage(error)))
      .finally(() => setRestoring(false));
  }, [toast, workspace]);
  return { restoring, restore };
}

/** The archive time, and the menu that overlays it. */
function ArchivedRowTrailing({
  workspace,
  backdrop,
  isHovered,
  restoring,
  onRestore,
}: {
  workspace: ArchivedWorkspace;
  backdrop: SidebarSurfaceBackdrop;
  isHovered: boolean;
  restoring: boolean;
  onRestore: () => void;
}) {
  const { t } = useTranslation();
  const revealsWithoutHover = useRevealsWithoutHover();
  const kebab = useOpenKebabMenuVisibility((isHovered || revealsWithoutHover) && !restoring);
  return (
    <SidebarWorkspaceTrailingActionSlot reserveWidth>
      {/* A touch screen shows the menu all the time, so the time steps aside for it. */}
      <View style={revealsWithoutHover ? styles.timeBesideMenu : undefined}>
        <SidebarWorkspaceTrailingActionBase presentation={restoring ? "hidden" : "visible"}>
          <WorkspaceTimestamp enteredAt={workspace.archivedAt} backdrop={backdrop} />
        </SidebarWorkspaceTrailingActionBase>
      </View>
      <SidebarWorkspaceTrailingActionOverlay
        visible={kebab.showKebab}
        scrimBackdrop={isHovered && !revealsWithoutHover ? backdrop : undefined}
        workspaceKey={workspace.key}
        showArchiveIndicator={restoring}
        indicatorLabel={t("sidebar.archived.restoring")}
      >
        <ArchivedRowMenu workspaceKey={workspace.key} onRestore={onRestore} {...kebab.menuProps} />
      </SidebarWorkspaceTrailingActionOverlay>
    </SidebarWorkspaceTrailingActionSlot>
  );
}

function ArchivedRowMenu({
  workspaceKey,
  onRestore,
  open,
  onOpenChange,
}: {
  workspaceKey: string;
  onRestore: () => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  return (
    <DropdownMenu compactMode="sheet" open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger
        hitSlop={8}
        style={triggerStyle}
        accessibilityRole={isWeb ? undefined : "button"}
        accessibilityLabel={t("sidebar.workspace.actions.menu")}
        testID={`sidebar-archived-kebab-${workspaceKey}`}
      >
        {renderTriggerIcon}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" width={200} sheetTitle={t("sidebar.workspace.actions.menu")}>
        <DropdownMenuItem
          leading={restoreLeadingIcon}
          onSelect={onRestore}
          testID={`sidebar-archived-menu-restore-${workspaceKey}`}
        >
          {t("sidebar.archived.restore")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function ArchivedRow({
  workspace,
  project,
  hostBadge,
  selected,
}: {
  workspace: ArchivedWorkspace;
  project: RowProject | undefined;
  hostBadge: HostBadgeModel | null;
  selected: boolean;
}) {
  const { t } = useTranslation();
  const {
    settings: { workspaceTitleSource },
  } = useAppSettings();
  const [pointerInside, setPointerInside] = useState(false);
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const [isHighlighted, setIsHighlighted] = useState(false);
  const { restoring, restore } = useRestore(workspace);
  const isHovered = pointerInside && !contextMenuOpen;

  const handlePointerEnter = useCallback(() => setPointerInside(true), []);
  const handlePointerLeave = useCallback(() => setPointerInside(false), []);
  const handlePress = useCallback(() => openArchivedWorkspace(workspace), [workspace]);

  const subject = useMemo(
    () => toRowSubject(workspace, project?.viewKey ?? `archived:${workspace.key}`),
    [project?.viewKey, workspace],
  );
  const projectName = project?.name ?? workspace.projectName ?? workspace.name;
  const backdrop = getSidebarRowBackdrop({ isHighlighted, selected, isHovered });
  const rowStyle = useMemo(
    () => [styles.row, isHovered && styles.rowHovered, selected && styles.rowSelected],
    [isHovered, selected],
  );
  const accessibilityLabel = resolveSidebarWorkspaceAccessibilityLabel({
    workspace: subject,
    workspaceTitleSource,
    leadingProjectName: projectName,
    hostBadgeLabel: hostBadge?.label,
    t,
  });

  return (
    <View onPointerEnter={handlePointerEnter} onPointerLeave={handlePointerLeave}>
      <ContextMenu open={contextMenuOpen} onOpenChange={setContextMenuOpen}>
        <ContextMenuTrigger
          enabledOnMobile={false}
          disabled={restoring}
          accessibilityRole="button"
          accessibilityLabel={accessibilityLabel}
          aria-selected={selected}
          style={rowStyle}
          highlightStyle={styles.rowSelected}
          onHighlightChange={setIsHighlighted}
          onPress={handlePress}
          testID={`sidebar-archived-row-${workspace.key}`}
        >
          <SidebarWorkspaceRowContent
            workspace={subject}
            hostBadge={hostBadge}
            leadingProjectName={projectName}
            leadingProjectIconDataUri={project?.iconDataUri ?? null}
            backdrop={backdrop}
            isHovered={isHovered}
            isLoading={false}
            showArchiveIndicator={restoring}
          >
            <ArchivedRowTrailing
              workspace={workspace}
              backdrop={backdrop}
              isHovered={isHovered}
              restoring={restoring}
              onRestore={restore}
            />
          </SidebarWorkspaceRowContent>
        </ContextMenuTrigger>
        <ContextMenuContent align="start" width={200}>
          <ContextMenuItem
            leading={restoreLeadingIcon}
            onSelect={restore}
            testID={`sidebar-archived-context-restore-${workspace.key}`}
          >
            {t("sidebar.archived.restore")}
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    </View>
  );
}

// Kept in step with `workspaceRow` in sidebar-workspace-list.tsx.
const styles = StyleSheet.create((theme) => ({
  row: {
    minHeight: density.rowHeight,
    marginBottom: theme.spacing[0.5],
    paddingVertical: theme.spacing[2],
    paddingLeft: theme.spacing[2],
    paddingRight: theme.spacing[3],
    borderRadius: theme.borderRadius.lg,
    // A touch row is taller than its one line of text.
    justifyContent: "center",
    userSelect: "none",
  },
  rowHovered: {
    backgroundColor: theme.colors.surfaceSidebarHover,
  },
  rowSelected: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
  },
  timeBesideMenu: {
    marginRight: bySizing({ touch: 24, pointer: 16 }),
  },
  trigger: {
    width: bySizing({ touch: 32, pointer: 18 }),
    height: bySizing({ touch: 32, pointer: 18 }),
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 4,
    marginTop: bySizing({ touch: -6, pointer: 0 }),
    marginRight: bySizing({ touch: -14, pointer: -7 }),
  },
  triggerHovered: {
    backgroundColor: theme.colors.interactionHighlight,
  },
}));
