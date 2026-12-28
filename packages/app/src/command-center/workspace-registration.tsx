import { displayKeysFor, getDisplayPlatform, useKeybindings } from "@/keyboard";
import type { ShortcutKey } from "@/utils/format-shortcut";
import { useCallback, useMemo, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import ArrowDownToLine from "lucide-react-native/icons/arrow-down-to-line";
import ArrowLeft from "lucide-react-native/icons/arrow-left";
import ArrowRight from "lucide-react-native/icons/arrow-right";
import Columns2 from "lucide-react-native/icons/columns-2";
import Copy from "lucide-react-native/icons/copy";
import FileSearch from "lucide-react-native/icons/file-search";
import Files from "lucide-react-native/icons/files";
import Focus from "lucide-react-native/icons/focus";
import GitBranch from "lucide-react-native/icons/git-branch";
import GitCompareArrows from "lucide-react-native/icons/git-compare-arrows";
import GitPullRequest from "lucide-react-native/icons/git-pull-request";
import Globe from "lucide-react-native/icons/globe";
import ListChecks from "lucide-react-native/icons/list-checks";
import Maximize from "lucide-react-native/icons/maximize";
import Move from "lucide-react-native/icons/move";
import Pencil from "lucide-react-native/icons/pencil";
import Pin from "lucide-react-native/icons/pin";
import PinOff from "lucide-react-native/icons/pin-off";
import RotateCcw from "lucide-react-native/icons/rotate-ccw";
import RotateCw from "lucide-react-native/icons/rotate-cw";
import Rows2 from "lucide-react-native/icons/rows-2";
import SquarePen from "lucide-react-native/icons/square-pen";
import SquareTerminal from "lucide-react-native/icons/square-terminal";
import X from "lucide-react-native/icons/x";
import { lucideIcon } from "@/components/ui/icon";
import { getIsElectron } from "@/constants/platform";
import { supportsDesktopPaneSplits, useIsCompactFormFactor } from "@/constants/layout";
import { GIT_ACTION_ICONS } from "@/git/action-icons";
import { useGitActionRunner, useGitActions } from "@/git/use-actions";
import { useGitCommandHandlers } from "@/git/use-command-handlers";
import { useWorkspaceClipboardActions } from "@/hooks/use-workspace-clipboard-actions";
import { useToast } from "@/contexts/toast-context";
import { useHostFeature } from "@/runtime/host-features";
import { useOffscreenWorkspaceSelection } from "@/mobile-panels/offscreen-workspace";
import { useWorkspaceDirectory, useWorkspaceFields } from "@/stores/session-store-hooks";
import {
  collectAllTabs,
  findPaneById,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import { shouldShowWorkspaceSetup } from "@/stores/workspace-setup-store";
import { clearCommandCenterFocusRestoreElement } from "@/utils/command-center-focus-restore";
import {
  buildWorkspaceLabelPickerRows,
  useWorkspaceLabelProjection,
  workspaceLabelErrorMessage,
  workspaceLabels,
  type WorkspaceLabelHostSnapshot,
} from "@/workspace-labels";
import type { WorkspaceLabelDefinition } from "@getpaseo/protocol/workspace-labels";
import { getLabelCommandCenterIcon } from "@/workspace-labels/command-center-icon";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import { getCommandCenterIcon } from "./icon";
import type { CommandCenterIcon } from "./contributions";
import { useCommandCenterActionRunner, useCommandCenterActions } from "./provider";
import {
  buildWorkspaceCommandCenterContributions,
  buildWorkspaceFileSearchContribution,
  type WorkspaceCommandCenterLabelChoice,
} from "./workspace-contributions";
import { useWorkspaceArchiveAction } from "@/workspace/use-workspace-archive-action";

const WORKSPACE_COMMAND_CENTER_ICONS = {
  newAgent: getCommandCenterIcon(SquarePen),
  searchFiles: getCommandCenterIcon(FileSearch),
  newTerminal: getCommandCenterIcon(SquareTerminal),
  newBrowser: getCommandCenterIcon(Globe),
  splitRight: getCommandCenterIcon(Columns2),
  splitDown: getCommandCenterIcon(Rows2),
  changes: getCommandCenterIcon(GitCompareArrows),
  files: getCommandCenterIcon(Files),
  pullRequest: getCommandCenterIcon(GitPullRequest),
  previousTab: getCommandCenterIcon(ArrowLeft),
  nextTab: getCommandCenterIcon(ArrowRight),
  close: getCommandCenterIcon(X),
  reopenClosedTab: getCommandCenterIcon(RotateCcw),
  rename: getCommandCenterIcon(Pencil),
  reload: getCommandCenterIcon(RotateCw),
  copy: getCommandCenterIcon(Copy),
  focusPane: getCommandCenterIcon(Focus),
  moveTab: getCommandCenterIcon(Move),
  maximizePane: getCommandCenterIcon(Maximize),
  focusMode: getCommandCenterIcon(ArrowDownToLine),
  explorerSidebar: getCommandCenterIcon(lucideIcon("sidebar-right")),
  // Workspace management action icons
  copyPath: getCommandCenterIcon(Copy),
  copyBranchName: getCommandCenterIcon(GitBranch),
  pin: getCommandCenterIcon(Pin),
  unpin: getCommandCenterIcon(PinOff),
  showSetup: getCommandCenterIcon(ListChecks),
  toggleFocusMode: getCommandCenterIcon(Focus),
};

const OPEN_PANEL_LABEL_KEYS = {
  supporting: "shell.commandCenter.open",
  "side-pane": "shell.commandCenter.openInSidePane",
  "focused-pane": "shell.commandCenter.openInFocusedPane",
} as const;

function staticIcon(element: ReactElement | undefined): CommandCenterIcon | undefined {
  if (!element) return undefined;
  function StaticIcon() {
    return element;
  }
  return StaticIcon;
}

/**
 * Resolves the Command Center workspace label choices for a host. Returns null while the host's
 * catalog has not loaded (or is unsupported), while keeping cached labels visible across
 * transient disconnects.
 */
export function resolveWorkspaceLabelCatalog(input: {
  labelHost: Pick<WorkspaceLabelHostSnapshot, "status"> | undefined;
  labelDefinitions: readonly WorkspaceLabelDefinition[];
  assignedLabels: readonly string[] | undefined;
  disconnectedHint: string;
}): readonly WorkspaceCommandCenterLabelChoice[] | null {
  const { labelHost, labelDefinitions, assignedLabels, disconnectedHint } = input;
  if (!assignedLabels || !labelHost || labelHost.status === "unsupported") return null;
  const offline = labelHost.status === "offline";
  if (offline && labelDefinitions.length === 0) return null;
  return buildWorkspaceLabelPickerRows({
    labels: labelDefinitions,
    assigned: assignedLabels,
  }).map((row): WorkspaceCommandCenterLabelChoice => {
    const choice: WorkspaceCommandCenterLabelChoice = {
      name: row.name,
      assigned: row.assigned,
      icon: getLabelCommandCenterIcon(row.color),
    };
    if (offline) {
      choice.disabled = true;
      choice.hint = disconnectedHint;
    }
    return choice;
  });
}

/**
 * The label catalog and its toggle callback, pulled out of `useWorkspaceCommandCenterActions` to
 * keep that hook under the complexity limit. Null while the host's catalog hasn't loaded, so the
 * group is omitted rather than shown empty — the same rule `WorkspaceLabelPickerPage` follows for
 * the sidebar's own picker.
 */
function useWorkspaceLabelCatalog(
  serverId: string | null,
  fields: { id: string; labels: readonly string[] } | null,
): {
  labelCatalog: readonly WorkspaceCommandCenterLabelChoice[] | null;
  toggleLabel: (name: string, assigned: boolean) => void;
} {
  const { t } = useTranslation();
  const { labels: labelDefinitions, targetHost: labelHost } = useWorkspaceLabelProjection(
    serverId ?? undefined,
  );
  const toast = useToast();
  const assignedLabels = fields?.labels;
  const disconnectedHint = t("workspace.terminal.hostDisconnected");
  const labelCatalog = useMemo<readonly WorkspaceCommandCenterLabelChoice[] | null>(
    () =>
      resolveWorkspaceLabelCatalog({
        labelHost,
        labelDefinitions,
        assignedLabels,
        disconnectedHint,
      }),
    [assignedLabels, disconnectedHint, labelDefinitions, labelHost],
  );
  const toggleLabel = useCallback(
    async (name: string, assigned: boolean) => {
      if (!serverId || !fields) return;
      const definition = labelDefinitions.find((label) => label.name === name);
      if (!definition) return;
      try {
        await workspaceLabels.setAssignment({
          serverId,
          workspaceId: fields.id,
          label: definition,
          assigned,
        });
      } catch (cause) {
        toast.error(workspaceLabelErrorMessage(cause));
      }
    },
    [fields, labelDefinitions, serverId, toast],
  );
  return { labelCatalog, toggleLabel };
}

function useWorkspaceFileSearchAction(
  serverId: string | null,
  workspaceId: string | null,
  shortcutKeys: ShortcutKey[][] | undefined,
) {
  const { t } = useTranslation();
  const actions = useMemo(
    () => [
      buildWorkspaceFileSearchContribution({
        sectionTitle: t("workspace.header.actions.workspaceActions"),
        title: t("shell.commandCenter.searchFiles"),
        placeholder: t("shell.commandCenter.filePlaceholder"),
        icon: WORKSPACE_COMMAND_CENTER_ICONS.searchFiles,
        shortcutKeys,
      }),
    ],
    [shortcutKeys, t],
  );
  useCommandCenterActions({
    sourceId: "workspace-files",
    enabled: Boolean(serverId && workspaceId),
    actions,
  });
}

/** The workspace's Git actions, listed here and attached to their `paseo.git.*` ids. */
function useWorkspaceGitCommands({
  serverId,
  workspaceId,
  cwd,
}: {
  serverId: string | null;
  workspaceId: string | null;
  cwd: string | null;
}) {
  const git = useGitActions({ workspaceId, serverId: serverId ?? "", cwd: cwd ?? "" });
  useGitCommandHandlers(git.gitActions, { serverId, workspaceId });
  return git;
}

export function useWorkspaceCommandCenterActions() {
  const actionRegistry = useCommandCenterActionRunner();
  const bindings = useKeybindings();
  const { t } = useTranslation();
  const selection = useOffscreenWorkspaceSelection();
  const serverId = selection?.serverId ?? null;
  const workspaceId = selection?.workspaceId ?? null;
  const workspaceKey =
    serverId && workspaceId ? buildWorkspaceTabPersistenceKey({ serverId, workspaceId }) : null;
  const layout = useWorkspaceLayoutStore((state) =>
    workspaceKey ? (state.layoutByWorkspace[workspaceKey] ?? null) : null,
  );
  const focusedPane = layout ? findPaneById(layout.root, layout.focusedPaneId) : null;
  const focusedTabs = layout
    ? collectAllTabs(layout.root).filter((tab) => focusedPane?.tabIds.includes(tab.tabId))
    : [];
  const activeTabIndex = focusedTabs.findIndex((tab) => tab.tabId === focusedPane?.focusedTabId);
  const activeTabKind =
    activeTabIndex >= 0 ? (focusedTabs[activeTabIndex]?.target.kind ?? null) : null;
  // One narrow projection for the workspace management contribution fields. The registry's snapshot
  // dedup is unreachable (registry.ts spreads a fresh object per contribution, then compares by
  // reference), so the array-identity guard in registry.replace() is the only thing stopping a
  // re-render — a churny subscription here rebuilds the list while the user is looking at it.
  const fields = useWorkspaceFields(serverId, workspaceId, (workspace) => ({
    id: workspace.id,
    workspaceDirectory: workspace.workspaceDirectory ?? null,
    currentBranch: workspace.gitRuntime?.currentBranch ?? null,
    pinnedAt: workspace.pinnedAt ?? null,
    setupStatus: workspace.setupStatus ?? null,
    labels: workspace.labels ?? [],
  }));
  const cwd = useWorkspaceDirectory(serverId, workspaceId);
  const currentBranch = fields?.currentBranch ?? null;
  const isPinned = fields?.pinnedAt != null;
  const isCompact = useIsCompactFormFactor();
  const canPin = useHostFeature(serverId, "workspacePinning");
  const supportsSetupObservation = useHostFeature(serverId, "workspaceSetupObservation");
  const canShowSetup = shouldShowWorkspaceSetup(
    fields?.setupStatus ?? null,
    supportsSetupObservation,
  );
  const { canArchive } = useWorkspaceArchiveAction(
    serverId && workspaceId ? { serverId, workspaceId } : null,
  );
  const { gitActions, isGit, watchDialog } = useWorkspaceGitCommands({
    serverId,
    workspaceId,
    cwd,
  });
  const runGitAction = useGitActionRunner();
  const clipboard = useWorkspaceClipboardActions();

  const copyPath = useCallback(() => {
    if (!fields) return;
    clipboard.copyPath({
      workspaceId: fields.id,
      workspaceDirectory: fields.workspaceDirectory,
      currentBranch: fields.currentBranch,
    });
  }, [clipboard, fields]);

  const copyBranchName = useCallback(() => {
    if (!fields) return;
    clipboard.copyBranchName({
      workspaceId: fields.id,
      workspaceDirectory: fields.workspaceDirectory,
      currentBranch: fields.currentBranch,
    });
  }, [clipboard, fields]);

  const { labelCatalog, toggleLabel } = useWorkspaceLabelCatalog(serverId, fields);
  const shortcutKeys = useCallback(
    (actionId: string) => displayKeysFor(bindings, actionId, getDisplayPlatform()) ?? undefined,
    [bindings],
  );
  const searchFilesKeys = useMemo(() => shortcutKeys("paseo.command-center.files"), [shortcutKeys]);
  useWorkspaceFileSearchAction(serverId, workspaceId, searchFilesKeys);

  const actions = useMemo(
    () =>
      buildWorkspaceCommandCenterContributions({
        gitActions,
        labels: {
          section: t("workspace.header.actions.workspaceActions"),
          newAgent: t("workspace.tabs.actions.newAgent"),
          newTerminal: t("workspace.tabs.actions.newTerminal"),
          newBrowser: t("workspace.tabs.actions.newBrowser"),
          splitRight: t("workspace.tabs.actions.splitRight"),
          splitDown: t("workspace.tabs.actions.splitDown"),
          changes: t("workspace.tabs.actions.changes"),
          files: t("workspace.tabs.actions.files"),
          pullRequest: t("workspace.tabs.actions.pullRequest"),
          openPanel: (name, placement) => t(OPEN_PANEL_LABEL_KEYS[placement], { name }),
          previousTab: t("settings.shortcuts.help.previousTab"),
          nextTab: t("settings.shortcuts.help.nextTab"),
          closeCurrentTab: t("settings.shortcuts.help.closeCurrentTab"),
          reopenClosedTab: t("workspace.tabs.actions.reopenClosedTab"),
          renameAgent: t("workspace.tabs.menu.renameAgent"),
          renameTerminal: t("workspace.tabs.menu.renameTerminal"),
          reloadAgent: t("workspace.tabs.menu.reloadAgent"),
          copyResumeCommand: t("workspace.tabs.menu.copyResumeCommand"),
          copyAgentId: t("workspace.tabs.menu.copyAgentId"),
          copyTerminalId: t("workspace.tabs.menu.copyTerminalId"),
          copyFilePath: t("workspace.tabs.menu.copyFilePath"),
          revealInFiles: t("workspace.fileActions.revealInFiles"),
          closeTabsLeft: t("workspace.tabs.menu.closeLeft"),
          closeTabsRight: t("workspace.tabs.menu.closeRight"),
          closeOtherTabs: t("workspace.tabs.menu.closeOthers"),
          focusPaneLeft: t("settings.shortcuts.help.focusPaneLeft"),
          focusPaneRight: t("settings.shortcuts.help.focusPaneRight"),
          focusPaneUp: t("settings.shortcuts.help.focusPaneUp"),
          focusPaneDown: t("settings.shortcuts.help.focusPaneDown"),
          moveTabLeft: t("settings.shortcuts.help.moveTabLeft"),
          moveTabRight: t("settings.shortcuts.help.moveTabRight"),
          moveTabUp: t("settings.shortcuts.help.moveTabUp"),
          moveTabDown: t("settings.shortcuts.help.moveTabDown"),
          toggleMaximizePane: t("settings.shortcuts.help.toggleMaximizePane"),
          closePane: t("settings.shortcuts.help.closePane"),
          toggleFocusMode: t("settings.shortcuts.help.toggleFocusMode"),
          toggleExplorerSidebar: t("workspace.tabs.explorerSidebar.toggle"),
          // Workspace management labels
          archiveWorkspace: t("workspace.git.actions.archive.label"),
          rename: t("sidebar.workspace.actions.rename"),
          copyPath: t("workspace.header.actions.copyPath"),
          copyBranchName: t("workspace.header.actions.copyBranchName"),
          pin: t("sidebar.workspace.actions.pin"),
          unpin: t("sidebar.workspace.actions.unpin"),
          showSetup: t("workspace.header.actions.showSetup"),
          labelsGroup: t("workspaceLabels.title"),
        },
        icons: {
          ...WORKSPACE_COMMAND_CENTER_ICONS,
          archiveWorkspace: staticIcon(GIT_ACTION_ICONS.archive),
          git: (action) => staticIcon(action.icon),
        },
        shortcutKeys,
        capabilities: {
          canSplitPanes: supportsDesktopPaneSplits() && !isCompact,
          canMaximizePane: actionRegistry.canDispatch("paseo.workspace.pane.maximize.toggle"),
          canOpenBrowserTabs: getIsElectron(),
          isGit,
          canPin,
          canShowSetup,
          canArchive,
        },
        activeTabKind,
        activeTabIndex,
        activeTabCount: focusedTabs.length,
        currentBranch,
        isPinned,
        labelCatalog,
        dispatch: (actionId) => {
          clearCommandCenterFocusRestoreElement();
          actionRegistry.dispatch(actionId);
        },
        runGitAction,
        copyPath,
        copyBranchName,
        toggleLabel,
      }),
    [
      activeTabIndex,
      activeTabKind,
      canArchive,
      canPin,
      canShowSetup,
      copyBranchName,
      copyPath,
      currentBranch,
      focusedTabs.length,
      gitActions,
      isCompact,
      isGit,
      isPinned,
      actionRegistry,
      labelCatalog,
      runGitAction,
      shortcutKeys,
      t,
      toggleLabel,
    ],
  );

  useCommandCenterActions({
    sourceId: "workspace",
    enabled: Boolean(serverId && cwd),
    actions,
  });
  return watchDialog;
}

export function CommandCenterWorkspaceActions() {
  return useWorkspaceCommandCenterActions();
}
