import type { WorkspaceCompactHeaderActions } from "./adaptive-workspace-chrome";
import React, { Fragment, useCallback, useMemo, useRef, useState, type ReactElement } from "react";
import { View } from "react-native";
import { useRouter, type Href } from "expo-router";
import { useTranslation } from "react-i18next";
import Archive from "lucide-react-native/icons/archive";
import Copy from "lucide-react-native/icons/copy";
import Ellipsis from "lucide-react-native/icons/ellipsis";
import Globe from "lucide-react-native/icons/globe";
import ImportIcon from "lucide-react-native/icons/import";
import RotateCcw from "lucide-react-native/icons/rotate-ccw";
import Settings from "lucide-react-native/icons/settings";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { TerminalProfile } from "@getpaseo/protocol/messages";
import { useRetainedPanelActive } from "@/components/retained-panel";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  type MenuPageDefinition,
} from "@/components/ui/dropdown-menu";
import {
  extraMutedIconColorMapping,
  mutedIconColorMapping,
  useIconButtonChromeGlyphSize,
  useIconButtonChromeHitSlop,
  useIconButtonChromeScope,
  useIconButtonChromeStyle,
} from "@/components/ui/icon-button-chrome";
import { useWorkspaceGitMenuPage } from "@/git/workspace-actions";
import { useVerticalBarOverflow } from "@/window-layout";
import type { WorkspaceFileLocation } from "@/workspace/file-open";
import { useWorkspaceOpenInEditorMenuPage } from "@/workspace/open-in-editor/button";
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
  hasUnhealthyScripts,
  useWorkspaceScriptsMenuPages,
  type UseWorkspaceScriptsMenuPagesInput,
} from "@/screens/workspace/scripts";
import { usePluginWorkspaceMenu } from "@/plugins";

const ThemedEllipsis = withUnistyles(Ellipsis);
const ThemedArchive = withUnistyles(Archive);
const ThemedCopy = withUnistyles(Copy);
const ThemedGlobe = withUnistyles(Globe);
const ThemedImport = withUnistyles(ImportIcon);
const ThemedRotateCcw = withUnistyles(RotateCcw);
const ThemedSettings = withUnistyles(Settings);

const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const MENU_NEW_BROWSER_ICON = <ThemedGlobe size={16} uniProps={mutedColorMapping} />;
const MENU_IMPORT_ICON = <ThemedImport size={16} uniProps={mutedColorMapping} />;
const MENU_COPY_ICON = <ThemedCopy size={16} uniProps={mutedColorMapping} />;
const MENU_REOPEN_CLOSED_ICON = <ThemedRotateCcw size={16} uniProps={mutedColorMapping} />;
const MENU_ARCHIVE_ICON = <ThemedArchive size={16} uniProps={mutedColorMapping} />;
const MENU_SETTINGS_ICON = <ThemedSettings size={16} uniProps={mutedColorMapping} />;
function WorkspaceHeaderMenuTriggerIcon() {
  const chromeScope = useIconButtonChromeScope();
  const glyphSize = useIconButtonChromeGlyphSize("large");
  return (
    <ThemedEllipsis
      size={glyphSize}
      uniProps={chromeScope === "pill" ? mutedIconColorMapping : extraMutedIconColorMapping}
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

export interface WorkspaceHeaderCollapsedAccessories {
  cwd: string | null;
  projectId: string | null;
  activeFile?: WorkspaceFileLocation | null;
  scripts: UseWorkspaceScriptsMenuPagesInput;
}

/**
 * Wide layouts make tabs from the tab strip's `+` menu, so this one carries workspace actions only,
 * plus any labelled workspace accessories folded in on narrow wide-touch top rows.
 */
export interface WorkspaceHeaderMenuDesktopProps extends WorkspaceHeaderWorkspaceActions {
  workspace: WorkspaceRef;
  collapsedAccessories?: WorkspaceHeaderCollapsedAccessories | null;
}

function VerticalBarOverflowMenuSection() {
  const overflowTriggers = useVerticalBarOverflow();
  if (overflowTriggers.length === 0) return null;
  return (
    <>
      {overflowTriggers.map((trigger) => (
        <Fragment key={trigger.id}>{trigger.overflowMenuItem}</Fragment>
      ))}
      <DropdownMenuSeparator />
    </>
  );
}

function WorkspaceHeaderMenuDesktopFrame({
  workspace,
  extraPages,
  extraItems,
  needsAttention = false,
  ...workspaceActions
}: WorkspaceHeaderWorkspaceActions & {
  workspace: WorkspaceRef;
  extraPages?: readonly MenuPageDefinition[];
  extraItems?: ReactElement | null;
  needsAttention?: boolean;
}) {
  const { t } = useTranslation();
  const [isOpen, setIsOpen] = useKeyedState(workspace.key, false);
  const chromeScope = useIconButtonChromeScope();
  const triggerStyle = useIconButtonChromeStyle({ size: "large" });
  const chromeHitSlop = useIconButtonChromeHitSlop("large");
  const archivedAgents = useArchivedAgentsMenu(workspace);
  const pages = useMemo(
    () => (extraPages ? [...extraPages, ...archivedAgents.pages] : archivedAgents.pages),
    [archivedAgents.pages, extraPages],
  );
  return (
    <DropdownMenu open={isOpen} onOpenChange={setIsOpen}>
      <DropdownMenuTrigger
        testID="workspace-header-menu-trigger"
        style={triggerStyle}
        hitSlop={chromeHitSlop}
        accessibilityRole="button"
        accessibilityLabel={
          needsAttention
            ? t("workspace.header.actions.workspaceActionsUnhealthy")
            : t("workspace.header.actions.workspaceActions")
        }
      >
        {needsAttention ? (
          <WorkspaceHeaderMenuAttentionTriggerIcon />
        ) : (
          <WorkspaceHeaderMenuTriggerIcon />
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align={chromeScope === "pill" ? "end" : "start"}
        width={220}
        testID="workspace-header-menu"
        pages={pages}
      >
        <VerticalBarOverflowMenuSection />
        {extraItems}
        <WorkspaceHeaderWorkspaceActionItems
          {...workspaceActions}
          archivedAgentsTrigger={archivedAgents.trigger}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function WorkspaceHeaderMenuCollapsedDesktop({
  workspace,
  collapsedAccessories,
  ...workspaceActions
}: Omit<WorkspaceHeaderMenuDesktopProps, "collapsedAccessories"> & {
  collapsedAccessories: WorkspaceHeaderCollapsedAccessories;
}) {
  const gitMenu = useWorkspaceGitMenuPage({
    serverId: workspace.serverId,
    workspaceId: workspace.workspaceId,
    cwd: collapsedAccessories.cwd,
  });
  const openInEditorMenu = useWorkspaceOpenInEditorMenuPage({
    serverId: workspace.serverId,
    cwd: collapsedAccessories.cwd,
    projectId: collapsedAccessories.projectId,
    activeFile: collapsedAccessories.activeFile,
  });
  const scriptsMenu = useWorkspaceScriptsMenuPages(collapsedAccessories.scripts);
  const pluginMenu = usePluginWorkspaceMenu(workspace.serverId, workspace.workspaceId);
  const extraPages = useMemo(
    () => [...gitMenu.pages, ...scriptsMenu.pages, ...pluginMenu.pages, ...openInEditorMenu.pages],
    [gitMenu.pages, openInEditorMenu.pages, pluginMenu.pages, scriptsMenu.pages],
  );
  const hasAny = Boolean(
    gitMenu.trigger ||
    openInEditorMenu.trigger ||
    scriptsMenu.trigger ||
    pluginMenu.rows.length > 0,
  );
  const extraItems = hasAny ? (
    <>
      {gitMenu.trigger}
      {scriptsMenu.trigger}
      {pluginMenu.rows}
      {openInEditorMenu.trigger}
      <DropdownMenuSeparator />
    </>
  ) : null;
  return (
    <WorkspaceHeaderMenuDesktopFrame
      workspace={workspace}
      extraPages={extraPages}
      extraItems={extraItems}
      needsAttention={scriptsMenu.needsAttention}
      {...workspaceActions}
    />
  );
}

export function WorkspaceHeaderMenuDesktop({
  workspace,
  collapsedAccessories,
  ...workspaceActions
}: WorkspaceHeaderMenuDesktopProps) {
  if (collapsedAccessories) {
    return (
      <WorkspaceHeaderMenuCollapsedDesktop
        workspace={workspace}
        collapsedAccessories={collapsedAccessories}
        {...workspaceActions}
      />
    );
  }
  return <WorkspaceHeaderMenuDesktopFrame workspace={workspace} {...workspaceActions} />;
}

interface HeaderMenuProfileItemProps {
  profile: TerminalProfile;
  onCreateTerminalWithProfile: (profile: TerminalProfile) => void;
}

function HeaderMenuProfileItem({
  profile,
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
    <DropdownMenuItem leading={leading} onSelect={handleSelect}>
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
  canReopenClosedTab: boolean;
  onReopenClosedTab: () => void;
  onCreateTerminal: (input: { profile: TerminalProfile; paneId?: string }) => void;
  onCreateBrowser: (input?: { paneId?: string }) => void;
}

/**
 * Keyed open state paired with sheet-dismissal presence. While closed (`openKey === null`),
 * rebinding `key` performs zero render-phase `setState` calls; opening mounts the sheet on the
 * same render; closing keeps it mounted until the surface calls `release` on dismissal completion
 * (or until `key` / panel activity changes).
 */
export function useKeyedSheetOpenState(key: string) {
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [heldKey, setHeldKey] = useState<string | null>(null);
  const rawOpen = openKey === key;
  const held = heldKey === key;
  const panelActive = useRetainedPanelActive({ subscribe: rawOpen || held });
  const open = panelActive && rawOpen;
  const mounted = panelActive && (rawOpen || held);
  const nextHeldKey = mounted ? key : null;
  if (openKey !== null && !open) {
    setOpenKey(null);
  }
  if (heldKey !== nextHeldKey) {
    setHeldKey(nextHeldKey);
  }
  const openRef = useRef(open);
  openRef.current = open;
  const setOpen = useCallback(
    (next: boolean) => {
      setOpenKey((current) => {
        if (next) return key;
        return current === key ? null : current;
      });
    },
    [key],
  );
  const release = useCallback(() => {
    if (openRef.current) return;
    setHeldKey((current) => (current === key ? null : current));
  }, [key]);
  return { open, setOpen, mounted, release };
}

export interface WorkspaceHeaderMenuMobileShellProps {
  workspaceKey: string;
  needsAttention: boolean;
  renderContent: (onDismissed: () => void) => ReactElement;
}

/**
 * Closed trigger + keyed sheet-presence host for the compact workspace header menu. Keeps all menu
 * queries, action bindings, and item trees unmounted until the user opens the menu, and tears them
 * down again once the surface dismisses.
 */
export function WorkspaceHeaderMenuMobileShell({
  workspaceKey,
  needsAttention,
  renderContent,
}: WorkspaceHeaderMenuMobileShellProps) {
  const {
    open: isOpen,
    setOpen: setIsOpen,
    mounted,
    release,
  } = useKeyedSheetOpenState(workspaceKey);
  const { t } = useTranslation();
  const triggerStyle = useIconButtonChromeStyle({ size: "large" });
  const chromeHitSlop = useIconButtonChromeHitSlop("large");

  return (
    <DropdownMenu open={isOpen} onOpenChange={setIsOpen} compactMode="sheet">
      <DropdownMenuTrigger
        testID="workspace-header-menu-trigger"
        style={triggerStyle}
        hitSlop={chromeHitSlop ?? COMPACT_HEADER_BUTTON_HIT_SLOP}
        accessibilityRole="button"
        accessibilityLabel={
          needsAttention
            ? t("workspace.header.actions.workspaceActionsUnhealthy")
            : t("workspace.header.actions.workspaceActions")
        }
      >
        {needsAttention ? (
          <WorkspaceHeaderMenuAttentionTriggerIcon />
        ) : (
          <WorkspaceHeaderMenuTriggerIcon />
        )}
      </DropdownMenuTrigger>
      {mounted ? renderContent(release) : null}
    </DropdownMenu>
  );
}

export function WorkspaceHeaderMenuMobileContent({
  workspace,
  scripts,
  showCreateBrowserTab,
  canReopenClosedTab,
  onReopenClosedTab,
  onCreateTerminal,
  onCreateBrowser,
  pane,
  onExitFocusMode,
  onDismissed,
  ...workspaceActions
}: WorkspaceHeaderMenuMobileProps & { onDismissed?: () => void }) {
  const { serverId, workspaceId } = workspace;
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
    <DropdownMenuContent
      align="start"
      width={220}
      testID="workspace-header-menu"
      pages={pages}
      sheetTitle={t("workspace.header.actions.workspaceActions")}
      onDismissed={onDismissed}
    >
      <VerticalBarOverflowMenuSection />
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
  );
}

/**
 * Compact layouts have no tab strip. New agent and New terminal sit in the tab switcher's footer;
 * the rarer launches stay here alongside the workspace actions.
 *
 * The header has no room for a scripts button either, so scripts are a page of this menu, and the
 * ⋯ carries a dot while a running service is unhealthy. Plugin header buttons are rows here for the
 * same reason.
 */
export function WorkspaceHeaderMenuMobile(props: WorkspaceHeaderMenuMobileProps) {
  const needsAttention = hasUnhealthyScripts(props.scripts.scripts);
  const renderContent = useCallback(
    (onDismissed: () => void) => (
      <WorkspaceHeaderMenuMobileContent {...props} onDismissed={onDismissed} />
    ),
    [props],
  );
  return (
    <WorkspaceHeaderMenuMobileShell
      workspaceKey={props.workspace.key}
      needsAttention={needsAttention}
      renderContent={renderContent}
    />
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
