import type { WorkspaceCompactHeaderActions } from "./adaptive-workspace-chrome";
import React, { useCallback, useMemo, type ReactElement } from "react";
import { View } from "react-native";
import { useRouter, type Href } from "expo-router";
import { useTranslation } from "react-i18next";
import type { WorkspacePinToggle } from "@/hooks/use-workspace-pin-toggle";
import Archive from "lucide-react-native/icons/archive";
import Copy from "lucide-react-native/icons/copy";
import Ellipsis from "lucide-react-native/icons/ellipsis";
import Globe from "lucide-react-native/icons/globe";
import ImportIcon from "lucide-react-native/icons/import";
import Pin from "lucide-react-native/icons/pin";
import PinOff from "lucide-react-native/icons/pin-off";
import RotateCcw from "lucide-react-native/icons/rotate-ccw";
import Settings from "lucide-react-native/icons/settings";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { TerminalProfile } from "@getpaseo/protocol/messages";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  extraMutedIconColorMapping,
  iconButtonChromeGlyphSize,
  iconButtonChromeStyle,
  useIconButtonChromeStyle,
} from "@/components/ui/icon-button-chrome";
import { useArchivedAgentsMenu } from "@/archived-agents";
import { Shortcut } from "@/components/ui/shortcut";
import { TerminalProfileIcon } from "@/components/terminal-profile-icon";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useKeyedState } from "@/hooks/use-keyed-state";
import { useShortcutKeys } from "@/keyboard";
import { useWorkspaceArchiveAction } from "@/workspace/use-workspace-archive-action";
import type { WorkspaceRef } from "@/workspace/ref";
import {
  getTerminalProfileIcon,
  resolveTerminalProfiles,
} from "@getpaseo/protocol/terminal-profiles";
import { buildSettingsHostSectionRoute } from "@/utils/host-routes";
import type { Theme } from "@/styles/theme";
import {
  useWorkspaceScriptsMenuPages,
  type UseWorkspaceScriptsMenuPagesInput,
} from "@/screens/workspace/scripts";
import { usePluginWorkspaceMenu } from "@/plugins";

const ThemedEllipsis = withUnistyles(Ellipsis);
const ThemedArchive = withUnistyles(Archive);
const ThemedCopy = withUnistyles(Copy);
const ThemedGlobe = withUnistyles(Globe);
const ThemedImport = withUnistyles(ImportIcon);
const ThemedPin = withUnistyles(Pin);
const ThemedPinOff = withUnistyles(PinOff);
const ThemedRotateCcw = withUnistyles(RotateCcw);
const ThemedSettings = withUnistyles(Settings);

const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const MENU_NEW_BROWSER_ICON = <ThemedGlobe size={16} uniProps={mutedColorMapping} />;
const MENU_IMPORT_ICON = <ThemedImport size={16} uniProps={mutedColorMapping} />;
const MENU_COPY_ICON = <ThemedCopy size={16} uniProps={mutedColorMapping} />;
const MENU_PIN_ICON = <ThemedPin size={16} uniProps={mutedColorMapping} />;
const MENU_UNPIN_ICON = <ThemedPinOff size={16} uniProps={mutedColorMapping} />;
const MENU_REOPEN_CLOSED_ICON = <ThemedRotateCcw size={16} uniProps={mutedColorMapping} />;
const MENU_ARCHIVE_ICON = <ThemedArchive size={16} uniProps={mutedColorMapping} />;
const MENU_SETTINGS_ICON = <ThemedSettings size={16} uniProps={mutedColorMapping} />;
function WorkspaceHeaderMenuTriggerIcon() {
  return (
    <ThemedEllipsis
      size={iconButtonChromeGlyphSize("large")}
      uniProps={extraMutedIconColorMapping}
    />
  );
}

/** The ⋯ with a dot on it, for when something inside the menu needs looking at. */
function WorkspaceHeaderMenuAttentionTriggerIcon() {
  return (
    <View>
      <WorkspaceHeaderMenuTriggerIcon />
      <View style={styles.attentionDot} testID="workspace-header-menu-attention" />
    </View>
  );
}

/**
 * The compact header buttons draw at 32pt, under the 44pt touch minimum, and sit flush against
 * each other — so the slop can only grow vertically. Widening it would put two buttons' slop over
 * the same pixels, which is a worse miss than a small target.
 */
const COMPACT_HEADER_BUTTON_HIT_SLOP = { top: 8, bottom: 8 } as const;

/**
 * Actions that belong to the workspace itself rather than to a tab. Both header menus render them,
 * from the same callbacks, so the two surfaces can't drift.
 */
export interface WorkspaceHeaderWorkspaceActions {
  currentBranchName: string | null;
  showWorkspaceSetup: boolean;
  importAgentDisabled: boolean;
  copyPathDisabled: boolean;
  onOpenImportSheet: () => void;
  onCopyWorkspacePath: () => void;
  onCopyBranchName: () => void;
  /** Null when the host can't pin, which hides the item, as in the sidebar row menu. */
  pin?: WorkspacePinToggle | null;
  onOpenSetupTab: () => void;
}

interface WorkspaceHeaderWorkspaceActionItemsProps extends WorkspaceHeaderWorkspaceActions {
  /** Compact sheet only: restores the most recently closed tab in the workspace. */
  reopenClosedTabItem?: ReactElement | null;
  /** The row leading to the workspace's archived agents, when its host can list them. */
  archivedAgentsTrigger: ReactElement | null;
}

function WorkspaceHeaderWorkspaceActionItems({
  currentBranchName,
  showWorkspaceSetup,
  importAgentDisabled,
  copyPathDisabled,
  onOpenImportSheet,
  onCopyWorkspacePath,
  onCopyBranchName,
  pin,
  onOpenSetupTab,
  reopenClosedTabItem,
  archivedAgentsTrigger,
}: WorkspaceHeaderWorkspaceActionItemsProps) {
  const { t } = useTranslation();
  return (
    <>
      <DropdownMenuItem
        testID="workspace-header-copy-path"
        leading={MENU_COPY_ICON}
        disabled={copyPathDisabled}
        onSelect={onCopyWorkspacePath}
      >
        {t("workspace.header.actions.copyPath")}
      </DropdownMenuItem>
      {currentBranchName ? (
        <DropdownMenuItem
          testID="workspace-header-copy-branch-name"
          leading={MENU_COPY_ICON}
          onSelect={onCopyBranchName}
        >
          {t("workspace.header.actions.copyBranchName")}
        </DropdownMenuItem>
      ) : null}
      {pin ? (
        <DropdownMenuItem
          testID="workspace-header-pin"
          leading={pin.isPinned ? MENU_UNPIN_ICON : MENU_PIN_ICON}
          onSelect={pin.toggle}
        >
          {pin.isPinned ? t("workspace.header.actions.unpin") : t("workspace.header.actions.pin")}
        </DropdownMenuItem>
      ) : null}
      <DropdownMenuItem
        testID="workspace-header-import-agent"
        leading={MENU_IMPORT_ICON}
        disabled={importAgentDisabled}
        onSelect={onOpenImportSheet}
      >
        {t("workspace.header.actions.importSession")}
      </DropdownMenuItem>
      {reopenClosedTabItem}
      {archivedAgentsTrigger}
      {showWorkspaceSetup ? (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            testID="workspace-header-show-setup"
            leading={MENU_SETTINGS_ICON}
            onSelect={onOpenSetupTab}
          >
            {t("workspace.header.actions.showSetup")}
          </DropdownMenuItem>
        </>
      ) : null}
    </>
  );
}

function workspaceHeaderMenuButtonStyle({
  hovered,
  pressed,
  open,
}: {
  hovered: boolean;
  pressed: boolean;
  open: boolean;
}) {
  return iconButtonChromeStyle({ size: "large", state: { hovered, pressed, open } });
}

/**
 * Wide layouts make tabs from the tab strip's `+` menu, so this one carries workspace actions only.
 */
export interface WorkspaceHeaderMenuDesktopProps extends WorkspaceHeaderWorkspaceActions {
  workspace: WorkspaceRef;
}

export function WorkspaceHeaderMenuDesktop({
  workspace,
  ...workspaceActions
}: WorkspaceHeaderMenuDesktopProps) {
  const { t } = useTranslation();
  const archivedAgents = useArchivedAgentsMenu(workspace);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        testID="workspace-header-menu-trigger"
        style={workspaceHeaderMenuButtonStyle}
        accessibilityRole="button"
        accessibilityLabel={t("workspace.header.actions.workspaceActions")}
      >
        <WorkspaceHeaderMenuTriggerIcon />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        width={220}
        testID="workspace-header-menu"
        pages={archivedAgents.pages}
      >
        <WorkspaceHeaderWorkspaceActionItems
          {...workspaceActions}
          archivedAgentsTrigger={archivedAgents.trigger}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

interface HeaderMenuProfileItemProps {
  profile: TerminalProfile;
  disabled: boolean;
  onCreateTerminalWithProfile: (profile: TerminalProfile) => void;
}

function HeaderMenuProfileItem({
  profile,
  disabled,
  onCreateTerminalWithProfile,
}: HeaderMenuProfileItemProps) {
  const handleSelect = useCallback(() => {
    onCreateTerminalWithProfile(profile);
  }, [onCreateTerminalWithProfile, profile]);

  const leading = useMemo(
    () => (
      <View style={styles.headerMenuProfileIconWrapper}>
        <TerminalProfileIcon iconKey={getTerminalProfileIcon(profile)} size={16} />
      </View>
    ),
    [profile],
  );

  return (
    <DropdownMenuItem leading={leading} disabled={disabled} onSelect={handleSelect}>
      {profile.name}
    </DropdownMenuItem>
  );
}

export interface WorkspaceHeaderMenuMobileProps extends WorkspaceHeaderWorkspaceActions {
  pane?: WorkspaceCompactHeaderActions["pane"];
  onExitFocusMode?: () => void;
  workspace: WorkspaceRef;
  scripts: UseWorkspaceScriptsMenuPagesInput;
  showCreateBrowserTab: boolean;
  createTerminalDisabled: boolean;
  canReopenClosedTab: boolean;
  onReopenClosedTab: () => void;
  onCreateTerminal: (input: { profile: TerminalProfile; paneId?: string }) => void;
  onCreateBrowser: (input?: { paneId?: string }) => void;
}

/**
 * Compact layouts have no tab strip. New agent and New terminal sit in the tab switcher's footer;
 * the rarer launches stay here alongside the workspace actions.
 *
 * The header has no room for a scripts button either, so scripts are a page of this menu, and the
 * ⋯ carries a dot while a running service is unhealthy. Plugin header buttons are rows here for the
 * same reason.
 */
export function WorkspaceHeaderMenuMobile({
  workspace,
  scripts,
  showCreateBrowserTab,
  createTerminalDisabled,
  canReopenClosedTab,
  onReopenClosedTab,
  onCreateTerminal,
  onCreateBrowser,
  pane,
  onExitFocusMode,
  ...workspaceActions
}: WorkspaceHeaderMenuMobileProps) {
  const { serverId, workspaceId } = workspace;
  // The button stays mounted across workspaces; an open menu belongs to the one it acts on.
  const [isOpen, setIsOpen] = useKeyedState(workspace.key, false);
  const paneId = pane?.id;
  const handleCreateBrowser = useCallback(
    () => onCreateBrowser({ paneId }),
    [onCreateBrowser, paneId],
  );
  const handleCreateTerminalWithProfile = useCallback(
    (profile: TerminalProfile) => onCreateTerminal({ profile, paneId }),
    [onCreateTerminal, paneId],
  );
  const { t } = useTranslation();
  const router = useRouter();
  const triggerStyle = useIconButtonChromeStyle({ size: "large" });
  const { config } = useDaemonConfig(serverId);
  const profiles = useMemo(
    () => resolveTerminalProfiles(config?.terminalProfiles),
    [config?.terminalProfiles],
  );

  const handleEditProfiles = useCallback(() => {
    router.push(buildSettingsHostSectionRoute(serverId, "terminals") as Href);
  }, [serverId, router]);
  const { canArchive, archive } = useWorkspaceArchiveAction(workspace);
  const handleArchiveWorkspace = useCallback(() => {
    archive();
  }, [archive]);
  const scriptsMenu = useWorkspaceScriptsMenuPages(scripts);
  const pluginMenu = usePluginWorkspaceMenu(serverId, workspaceId);
  const archivedAgents = useArchivedAgentsMenu(workspace);
  const reopenShortcutKeys = useShortcutKeys("paseo/workspace.tab.reopen-closed");
  const reopenShortcut = useMemo(
    () => (reopenShortcutKeys ? <Shortcut chord={reopenShortcutKeys} /> : undefined),
    [reopenShortcutKeys],
  );
  const pages = useMemo(
    () => [...scriptsMenu.pages, ...pluginMenu.pages, ...archivedAgents.pages],
    [scriptsMenu.pages, pluginMenu.pages, archivedAgents.pages],
  );
  const reopenClosedTabItem = useMemo(
    () => (
      <DropdownMenuItem
        testID="workspace-header-reopen-closed-tab"
        leading={MENU_REOPEN_CLOSED_ICON}
        trailing={reopenShortcut}
        disabled={!canReopenClosedTab}
        onSelect={onReopenClosedTab}
      >
        {t("workspace.tabs.actions.reopenClosedTab")}
      </DropdownMenuItem>
    ),
    [canReopenClosedTab, onReopenClosedTab, reopenShortcut, t],
  );

  return (
    <DropdownMenu open={isOpen} onOpenChange={setIsOpen} compactMode="sheet">
      <DropdownMenuTrigger
        testID="workspace-header-menu-trigger"
        style={triggerStyle}
        hitSlop={COMPACT_HEADER_BUTTON_HIT_SLOP}
        accessibilityRole="button"
        accessibilityLabel={
          scriptsMenu.needsAttention
            ? t("workspace.header.actions.workspaceActionsUnhealthy")
            : t("workspace.header.actions.workspaceActions")
        }
      >
        {scriptsMenu.needsAttention ? (
          <WorkspaceHeaderMenuAttentionTriggerIcon />
        ) : (
          <WorkspaceHeaderMenuTriggerIcon />
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        width={220}
        testID="workspace-header-menu"
        pages={pages}
        sheetTitle={t("workspace.header.actions.workspaceActions")}
      >
        {onExitFocusMode ? (
          <DropdownMenuItem onSelect={onExitFocusMode}>
            {t("workspace.tabs.actions.exitFocusMode")}
          </DropdownMenuItem>
        ) : null}
        {pane?.splitRight ? (
          <DropdownMenuItem onSelect={pane.splitRight}>
            {t("workspace.tabs.actions.splitRight")}
          </DropdownMenuItem>
        ) : null}
        {pane?.splitDown ? (
          <DropdownMenuItem onSelect={pane.splitDown}>
            {t("workspace.tabs.actions.splitDown")}
          </DropdownMenuItem>
        ) : null}
        {pane?.toggleMaximized ? (
          <DropdownMenuItem onSelect={pane.toggleMaximized}>
            {t(
              pane.maximized
                ? "workspace.tabs.actions.restorePane"
                : "workspace.tabs.actions.maximizePane",
            )}
          </DropdownMenuItem>
        ) : null}
        {scriptsMenu.trigger}
        {pluginMenu.rows}
        {pluginMenu.rows.length > 0 ? <DropdownMenuSeparator /> : null}
        {showCreateBrowserTab ? (
          <DropdownMenuItem
            testID="workspace-header-new-browser"
            leading={MENU_NEW_BROWSER_ICON}
            onSelect={handleCreateBrowser}
          >
            {t("workspace.header.actions.newBrowser")}
          </DropdownMenuItem>
        ) : null}
        <WorkspaceHeaderWorkspaceActionItems
          {...workspaceActions}
          reopenClosedTabItem={reopenClosedTabItem}
          archivedAgentsTrigger={archivedAgents.trigger}
        />
        <DropdownMenuSeparator />
        <DropdownMenuItem
          testID="workspace-header-archive-workspace"
          leading={MENU_ARCHIVE_ICON}
          disabled={!canArchive}
          onSelect={handleArchiveWorkspace}
        >
          {t("sidebar.workspace.actions.archiveWorkspace")}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>{t("workspace.tabs.actions.terminalProfilesMenu")}</DropdownMenuLabel>
        {profiles.map((profile) => (
          <HeaderMenuProfileItem
            key={profile.id}
            profile={profile}
            disabled={createTerminalDisabled}
            onCreateTerminalWithProfile={handleCreateTerminalWithProfile}
          />
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          testID="workspace-header-edit-terminal-profiles"
          onSelect={handleEditProfiles}
        >
          {t("workspace.tabs.actions.editTerminalProfiles")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const ATTENTION_DOT_SIZE = 6;

const styles = StyleSheet.create((theme) => ({
  headerMenuProfileIconWrapper: {
    width: 16,
    height: 16,
  },
  // Same red as the Scripts row's unhealthy ▶, so the dot and the row it leads to agree.
  attentionDot: {
    position: "absolute",
    top: -1,
    right: -2,
    width: ATTENTION_DOT_SIZE,
    height: ATTENTION_DOT_SIZE,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.palette.red[500],
  },
}));
