import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ComponentProps,
  type PropsWithChildren,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import type { GestureResponderEvent, PressableStateCallbackType } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import Archive from "lucide-react-native/icons/archive";
import CheckSquare from "lucide-react-native/icons/square-check-big";
import Circle from "lucide-react-native/icons/circle";
import CircleCheck from "lucide-react-native/icons/circle-check";
import ImportIcon from "lucide-react-native/icons/import";
import Copy from "lucide-react-native/icons/copy";
import MoreVertical from "lucide-react-native/icons/ellipsis-vertical";
import Pencil from "lucide-react-native/icons/pencil";
import Pin from "lucide-react-native/icons/pin";
import PinOff from "lucide-react-native/icons/pin-off";
import Tag from "lucide-react-native/icons/tag";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ImportSessionSheet } from "@/components/import-session-sheet";
import { useNavigateToImportedAgent } from "@/hooks/use-import-session";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { isWeb } from "@/constants/platform";
import { usePointerCapabilities } from "@/hooks/pointer-capabilities";
import { getForgePresentation, normalizeForge } from "@/git/forge";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import { useMountedOnceNeeded } from "@/hooks/use-mounted-once-needed";
import { useAppSettings } from "@/hooks/use-settings";
import { densityIconProps } from "@/styles/density";
import type { Theme } from "@/styles/theme";
import type { ShortcutKey } from "@/utils/format-shortcut";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Shortcut } from "@/components/ui/shortcut";
import { useViewportWindowHold } from "@/components/viewport-window";
import { OpenInFileManagerMenuItem } from "@/workspace/open-in-file-manager/menu-item";
import { resolveSidebarWorkspaceAccessibilityLabel } from "@/components/sidebar/sidebar-workspace-title";
import { bySizing } from "@/components/ui/control-geometry";
import { trailingRailMargin } from "@/components/sidebar/sidebar-metrics";
import {
  workspaceServiceLabelKey,
  type WorkspaceServiceSummary,
} from "@/components/sidebar/workspace-meta-row";
import {
  useWorkspaceLabelMenuPages,
  WORKSPACE_LABEL_PAGE_ID,
  type WorkspaceLabelTarget,
} from "@/workspace-labels/picker";

const foregroundColorMapping = (theme: Theme) => ({ color: theme.colors.foreground });
const foregroundMutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});

const ThemedMoreVertical = withUnistyles(MoreVertical);
/** Larger on touch so the kebab is an easy tap target. */
const KEBAB_BOX = { touch: 32, pointer: 18 };
/** Trimmed top slop prevents overlap with the touch project '+' button immediately above. */
const KEBAB_HIT_SLOP = { top: 4, bottom: 8, left: 8, right: 8 } as const;
const ThemedImport = withUnistyles(ImportIcon);
const importLeadingIcon = <ThemedImport size={14} uniProps={foregroundMutedColorMapping} />;
const ThemedCopy = withUnistyles(Copy);
const ThemedArchive = withUnistyles(Archive);
const ThemedCheckSquare = withUnistyles(CheckSquare);
const ThemedCircle = withUnistyles(Circle);
const ThemedPencil = withUnistyles(Pencil);
const ThemedCircleCheck = withUnistyles(CircleCheck);
const ThemedPin = withUnistyles(Pin);
const ThemedPinOff = withUnistyles(PinOff);
const ThemedTag = withUnistyles(Tag);

const copyLeadingIcon = <ThemedCopy size={14} uniProps={foregroundMutedColorMapping} />;
const renameLeadingIcon = <ThemedPencil size={14} uniProps={foregroundMutedColorMapping} />;
const markAsReadLeadingIcon = (
  <ThemedCircleCheck size={14} uniProps={foregroundMutedColorMapping} />
);
const markAsUnreadLeadingIcon = <ThemedCircle size={14} uniProps={foregroundMutedColorMapping} />;
const selectLeadingIcon = <ThemedCheckSquare size={14} uniProps={foregroundMutedColorMapping} />;
const archiveLeadingIcon = <ThemedArchive size={14} uniProps={foregroundMutedColorMapping} />;
const pinLeadingIcon = <ThemedPin size={14} uniProps={foregroundMutedColorMapping} />;
const unpinLeadingIcon = <ThemedPinOff size={14} uniProps={foregroundMutedColorMapping} />;

/** Pointer-only, so it is always the kebab's pointer size. */
const ARCHIVE_BUTTON_SIZE = 18;
/** Keeps a press aimed at the kebab from landing on the one-click archive. */
const ARCHIVE_BUTTON_KEBAB_GAP = 8;
/** The width the archive button and its gap take up left of the kebab. */
export const ARCHIVE_BUTTON_FOOTPRINT = ARCHIVE_BUTTON_SIZE + ARCHIVE_BUTTON_KEBAB_GAP;

const triggerIconProps = densityIconProps("sm", foregroundMutedColorMapping);
const triggerIconHoveredProps = densityIconProps("sm", foregroundColorMapping);

function renderTriggerIcon({ hovered }: { hovered?: boolean }) {
  return <ThemedMoreVertical uniProps={hovered ? triggerIconHoveredProps : triggerIconProps} />;
}

function renderArchiveIcon({ hovered }: PressableStateCallbackType & { hovered?: boolean }) {
  return <ThemedArchive uniProps={hovered ? triggerIconHoveredProps : triggerIconProps} />;
}

/** One-click archive beside the kebab, for pointer rows that reveal it on hover. */
export function SidebarWorkspaceArchiveButton({
  workspaceKey,
  onArchive,
}: {
  workspaceKey: string;
  onArchive: () => void;
}) {
  const { t } = useTranslation();
  return (
    <PressHighlight
      hitSlop={4}
      style={archiveButtonStyle}
      onPress={onArchive}
      accessibilityRole={isWeb ? undefined : "button"}
      accessibilityLabel={t("sidebar.workspace.actions.archiveWorkspace")}
      testID={`sidebar-workspace-archive-button-${workspaceKey}`}
    >
      {renderArchiveIcon}
    </PressHighlight>
  );
}

export interface SidebarWorkspaceMenuProps {
  workspaceKey: string;
  serverId?: string;
  workspaceId?: string;
  workspaceLabels?: readonly string[];
  onCopyPath?: () => void;
  onCopyBranchName?: () => void;
  onRename?: () => void;
  onMarkAsRead?: () => void;
  onMarkAsUnread?: () => void;
  onSelectWorkspace?: () => void;
  onArchive: () => void;
  archiveLabel?: string;
  archiveStatus?: "idle" | "pending" | "success";
  archivePendingLabel?: string;
  archiveShortcutKeys?: ShortcutKey[][] | null;
  isPinned?: boolean;
  onTogglePin?: () => void;
  openInFileManagerPath?: string | null;
  /**
   * Lifted so the row that reveals the kebab can keep it mounted while its menu is up. See
   * `useOpenKebabMenuVisibility`.
   */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

interface SidebarWorkspaceMenuItemsProps extends Omit<
  SidebarWorkspaceMenuProps,
  "onArchive" | "open" | "onOpenChange"
> {
  onArchive?: () => void;
}

type MenuSurface = "context" | "dropdown";

function WorkspaceMenuItem({
  surface,
  children,
  ...props
}: PropsWithChildren<
  Omit<ComponentProps<typeof DropdownMenuItem>, "children"> & {
    surface: MenuSurface;
  }
>) {
  if (surface === "context") {
    return <ContextMenuItem {...props}>{children}</ContextMenuItem>;
  }
  return <DropdownMenuItem {...props}>{children}</DropdownMenuItem>;
}

const SidebarWorkspaceImportContext = createContext<{
  workspace: SidebarWorkspaceEntry;
  openImport: () => void;
} | null>(null);

type ImportWorkspace = Pick<
  SidebarWorkspaceEntry,
  "serverId" | "workspaceId" | "workspaceDirectory"
>;
const OpenSidebarWorkspaceImportContext = createContext<
  ((workspace: ImportWorkspace) => void) | null
>(null);

export function SidebarWorkspaceImportProvider({ children }: PropsWithChildren) {
  const [target, setTarget] = useState<ImportWorkspace | null>(null);
  const close = useCallback(() => setTarget(null), []);

  return (
    <OpenSidebarWorkspaceImportContext.Provider value={setTarget}>
      {children}
      {target ? <SidebarWorkspaceImportSheet workspace={target} onClose={close} /> : null}
    </OpenSidebarWorkspaceImportContext.Provider>
  );
}

function SidebarWorkspaceImportItem({
  surface,
  workspace,
  openImport,
}: {
  surface: MenuSurface;
  workspace: SidebarWorkspaceEntry;
  openImport: () => void;
}) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(workspace.serverId);
  const connected = useHostRuntimeIsConnected(workspace.serverId);
  return (
    <WorkspaceMenuItem
      surface={surface}
      testID={`sidebar-workspace-menu-import-session-${workspace.workspaceKey}`}
      leading={importLeadingIcon}
      disabled={!client || !connected || !workspace.workspaceDirectory}
      onSelect={openImport}
    >
      {t("workspace.header.actions.importSession")}
    </WorkspaceMenuItem>
  );
}

function SidebarWorkspaceImportSheet({
  workspace,
  onClose,
}: {
  workspace: ImportWorkspace;
  onClose: () => void;
}) {
  const { serverId, workspaceId, workspaceDirectory } = workspace;
  const client = useHostRuntimeClient(serverId);
  const navigateToImportedAgent = useNavigateToImportedAgent(serverId);
  const openImportedAgent = useCallback(
    (agentId: string) => navigateToAgent({ serverId, workspaceId, agentId }),
    [serverId, workspaceId],
  );

  return (
    <ImportSessionSheet
      visible
      client={client}
      serverId={serverId}
      cwd={workspaceDirectory}
      workspaceId={workspaceId}
      onClose={onClose}
      onImportedAgent={openImportedAgent}
      onImported={navigateToImportedAgent}
    />
  );
}

function SidebarWorkspaceMenuItems({
  surface,
  workspaceKey,
  serverId,
  workspaceId,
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
  isPinned,
  onTogglePin,
  openInFileManagerPath,
}: SidebarWorkspaceMenuItemsProps & { surface: MenuSurface }): ReactNode {
  const { t } = useTranslation();
  const importTarget = useContext(SidebarWorkspaceImportContext);
  const archiveTrailing = useMemo(
    () => (archiveShortcutKeys ? <Shortcut chord={archiveShortcutKeys} /> : null),
    [archiveShortcutKeys],
  );
  const labelLeading = useMemo(
    () => <ThemedTag size={14} uniProps={foregroundMutedColorMapping} />,
    [],
  );

  return (
    <>
      {onCopyPath ? (
        <WorkspaceMenuItem
          surface={surface}
          testID={`sidebar-workspace-menu-copy-path-${workspaceKey}`}
          leading={copyLeadingIcon}
          onSelect={onCopyPath}
        >
          {t("sidebar.workspace.actions.copyPath")}
        </WorkspaceMenuItem>
      ) : null}
      {onCopyBranchName ? (
        <WorkspaceMenuItem
          surface={surface}
          testID={`sidebar-workspace-menu-copy-branch-name-${workspaceKey}`}
          leading={copyLeadingIcon}
          onSelect={onCopyBranchName}
        >
          {t("sidebar.workspace.actions.copyBranchName")}
        </WorkspaceMenuItem>
      ) : null}
      {onRename ? (
        <WorkspaceMenuItem
          surface={surface}
          testID={`sidebar-workspace-menu-rename-${workspaceKey}`}
          leading={renameLeadingIcon}
          onSelect={onRename}
        >
          {t("sidebar.workspace.actions.rename")}
        </WorkspaceMenuItem>
      ) : null}
      {importTarget ? <SidebarWorkspaceImportItem surface={surface} {...importTarget} /> : null}
      {onMarkAsRead ? (
        <WorkspaceMenuItem
          surface={surface}
          testID={`sidebar-workspace-menu-mark-as-read-${workspaceKey}`}
          leading={markAsReadLeadingIcon}
          onSelect={onMarkAsRead}
        >
          {t("sidebar.workspace.actions.markAsRead")}
        </WorkspaceMenuItem>
      ) : null}
      {onMarkAsUnread ? (
        <WorkspaceMenuItem
          surface={surface}
          testID={`sidebar-workspace-menu-mark-as-unread-${workspaceKey}`}
          leading={markAsUnreadLeadingIcon}
          onSelect={onMarkAsUnread}
        >
          {t("sidebar.workspace.actions.markAsUnread")}
        </WorkspaceMenuItem>
      ) : null}
      {onTogglePin ? (
        <WorkspaceMenuItem
          surface={surface}
          testID={`sidebar-workspace-menu-pin-${workspaceKey}`}
          leading={isPinned ? unpinLeadingIcon : pinLeadingIcon}
          onSelect={onTogglePin}
        >
          {isPinned ? t("sidebar.workspace.actions.unpin") : t("sidebar.workspace.actions.pin")}
        </WorkspaceMenuItem>
      ) : null}
      {serverId && workspaceId ? (
        <DropdownMenuSubTrigger
          id={WORKSPACE_LABEL_PAGE_ID}
          leading={labelLeading}
          testID={`sidebar-workspace-menu-labels-${workspaceKey}`}
        >
          {t("workspaceLabels.title")}
        </DropdownMenuSubTrigger>
      ) : null}
      <OpenInFileManagerMenuItem
        serverId={serverId}
        surface={surface}
        path={openInFileManagerPath}
        testID={`sidebar-workspace-menu-open-folder-${workspaceKey}`}
      />
      {onSelectWorkspace ? (
        <WorkspaceMenuItem
          surface={surface}
          testID={`sidebar-workspace-menu-select-${workspaceKey}`}
          leading={selectLeadingIcon}
          onSelect={onSelectWorkspace}
        >
          {t("sidebar.workspace.actions.select")}
        </WorkspaceMenuItem>
      ) : null}
      {onArchive ? (
        <WorkspaceMenuItem
          surface={surface}
          testID={`sidebar-workspace-menu-archive-${workspaceKey}`}
          leading={archiveLeadingIcon}
          trailing={archiveTrailing}
          status={archiveStatus}
          pendingLabel={archivePendingLabel}
          onSelect={onArchive}
        >
          {archiveLabel ?? t("sidebar.workspace.actions.archive")}
        </WorkspaceMenuItem>
      ) : null}
    </>
  );
}

export function SidebarWorkspaceMenu({
  workspaceKey,
  serverId,
  workspaceId,
  workspaceLabels,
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
  isPinned,
  onTogglePin,
  openInFileManagerPath,
  open,
  onOpenChange,
}: SidebarWorkspaceMenuProps) {
  const { t } = useTranslation();
  const workspaceTarget = useMemo<WorkspaceLabelTarget | null>(
    () =>
      serverId && workspaceId ? { serverId, workspaceId, labels: workspaceLabels ?? [] } : null,
    [serverId, workspaceId, workspaceLabels],
  );
  const pages = useWorkspaceLabelMenuPages(workspaceTarget);
  return (
    <DropdownMenu compactMode="sheet" open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger
        hitSlop={KEBAB_HIT_SLOP}
        style={triggerStyle}
        accessibilityRole={isWeb ? undefined : "button"}
        accessibilityLabel={t("sidebar.workspace.actions.menu")}
        testID={`sidebar-workspace-kebab-${workspaceKey}`}
      >
        {renderTriggerIcon}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        testID={`sidebar-workspace-dropdown-menu-${workspaceKey}`}
        width={260}
        pages={pages}
        sheetTitle={t("sidebar.workspace.actions.menu")}
      >
        <SidebarWorkspaceMenuItems
          surface="dropdown"
          workspaceKey={workspaceKey}
          serverId={serverId}
          workspaceId={workspaceId}
          workspaceLabels={workspaceLabels}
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
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

type ContextTriggerProps = Omit<
  ComponentProps<typeof ContextMenuTrigger>,
  "children" | "enabledOnMobile" | "highlightStyle"
>;

export function SidebarWorkspaceContextMenu({
  children,
  contextMenuOpen,
  onContextMenuOpenChange,
  workspace,
  leadingProjectName,
  hostBadgeLabel,
  serviceSummary,
  workspaceKey,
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
  isPinned,
  onTogglePin,
  openInFileManagerPath,
  accessibilityLabel,
  highlightStyle,
  ...triggerProps
}: PropsWithChildren<
  SidebarWorkspaceMenuItemsProps &
    ContextTriggerProps & {
      contextMenuOpen: boolean;
      onContextMenuOpenChange: (open: boolean) => void;
      workspace: SidebarWorkspaceEntry;
      leadingProjectName?: string | null;
      hostBadgeLabel?: string | null;
      serviceSummary?: WorkspaceServiceSummary | null;
      highlightStyle: ComponentProps<typeof ContextMenuTrigger>["highlightStyle"];
    }
>) {
  const {
    settings: { workspaceTitleSource },
  } = useAppSettings();
  const { t } = useTranslation();
  const pullRequestLabel = workspace.prHint
    ? t("workspace.git.pr.accessibility.pullRequest", {
        number: workspace.prHint.number,
        context: getForgePresentation(normalizeForge(workspace.prHint.forge)).changeRequestContext,
      })
    : null;
  const rowAccessibilityLabel = resolveSidebarWorkspaceAccessibilityLabel({
    workspace,
    workspaceTitleSource,
    leadingProjectName,
    hostBadgeLabel,
    pullRequestLabel,
    serviceLabel: serviceSummary
      ? t(workspaceServiceLabelKey(serviceSummary), { name: serviceSummary.name })
      : null,
    t,
  });
  const { finePointer } = usePointerCapabilities();
  const isCompact = useIsCompactFormFactor();
  const openImport = useContext(OpenSidebarWorkspaceImportContext);
  const importTarget = useMemo(
    () =>
      isWeb && !isCompact && finePointer && openImport
        ? { workspace, openImport: () => openImport(workspace) }
        : null,
    [isCompact, finePointer, openImport, workspace],
  );
  const menuMounted = useMountedOnceNeeded(contextMenuOpen);
  useViewportWindowHold(contextMenuOpen);
  const checkboxSpaceKeyProps = useMemo(() => {
    if (!isWeb || triggerProps.accessibilityRole !== "checkbox" || !triggerProps.onPress) {
      return {};
    }
    const onPress = triggerProps.onPress;
    return {
      // React Native Web's Pressable activates Space only for role="button", not checkbox.
      onKeyDown: (event: {
        key?: string;
        repeat?: boolean;
        target?: unknown;
        currentTarget?: unknown;
        preventDefault?: () => void;
      }) => {
        if (triggerProps.disabled) return;
        if (event.target !== event.currentTarget) return;
        if (event.key === " " || event.key === "Spacebar") {
          event.preventDefault?.();
          if (!event.repeat) {
            onPress(event as unknown as GestureResponderEvent);
          }
        }
      },
    };
  }, [triggerProps.accessibilityRole, triggerProps.disabled, triggerProps.onPress]);

  const menu = (
    <ContextMenu
      open={contextMenuOpen}
      onOpenChange={onContextMenuOpenChange}
      enabledOnMobile={false}
    >
      <ContextMenuTrigger
        {...triggerProps}
        {...checkboxSpaceKeyProps}
        accessibilityLabel={accessibilityLabel ?? rowAccessibilityLabel}
        highlightStyle={highlightStyle}
      >
        {children}
      </ContextMenuTrigger>
      {finePointer && menuMounted ? (
        <SidebarWorkspaceContextMenuContent
          workspace={workspace}
          workspaceKey={workspaceKey}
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
    </ContextMenu>
  );

  return (
    <SidebarWorkspaceImportContext.Provider value={importTarget}>
      {menu}
    </SidebarWorkspaceImportContext.Provider>
  );
}

function SidebarWorkspaceContextMenuContent({
  workspace,
  workspaceKey,
  ...items
}: SidebarWorkspaceMenuItemsProps & { workspace: SidebarWorkspaceEntry }) {
  const workspaceTarget = useMemo<WorkspaceLabelTarget>(
    () => ({
      serverId: workspace.serverId,
      workspaceId: workspace.workspaceId,
      labels: workspace.labels ?? [],
    }),
    [workspace],
  );
  const pages = useWorkspaceLabelMenuPages(workspaceTarget);
  return (
    <ContextMenuContent
      align="start"
      width={260}
      testID={`sidebar-workspace-context-menu-${workspaceKey}`}
      pages={pages}
    >
      <SidebarWorkspaceMenuItems
        {...items}
        surface="context"
        workspaceKey={workspaceKey}
        serverId={workspace.serverId}
        workspaceId={workspace.workspaceId}
      />
    </ContextMenuContent>
  );
}

function triggerStyle({ hovered = false }: PressableStateCallbackType & { hovered?: boolean }) {
  return [styles.trigger, hovered && styles.triggerHovered];
}

function archiveButtonStyle({
  hovered = false,
}: PressableStateCallbackType & { hovered?: boolean }) {
  return [styles.archiveButton, hovered && styles.triggerHovered];
}

const styles = StyleSheet.create((theme) => ({
  trigger: {
    width: bySizing(KEBAB_BOX),
    height: bySizing(KEBAB_BOX),
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 4,
    // The padded hit box grows out from the dots, which sit on the trailing glyph rail.
    marginRight: trailingRailMargin(KEBAB_BOX),
  },
  triggerHovered: {
    backgroundColor: theme.colors.interactionHighlight,
  },
  // The kebab's box without its offsets: the archive glyph fills its view box, so it needs
  // none of the nudging the three dots do.
  archiveButton: {
    width: ARCHIVE_BUTTON_SIZE,
    height: ARCHIVE_BUTTON_SIZE,
    marginRight: ARCHIVE_BUTTON_KEBAB_GAP,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 4,
  },
}));
