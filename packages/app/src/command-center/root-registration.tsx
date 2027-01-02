import { scheduleKeywords } from "./schedules";
import { useMemo } from "react";
import { router, type Href } from "expo-router";
import { useTranslation } from "react-i18next";
import ArrowLeftRight from "lucide-react-native/icons/arrow-left-right";
import Blocks from "lucide-react-native/icons/blocks";
import CalendarClock from "lucide-react-native/icons/calendar-clock";
import CircleDashed from "lucide-react-native/icons/circle-dashed";
import Copy from "lucide-react-native/icons/copy";
import Folder from "lucide-react-native/icons/folder";
import FolderPlus from "lucide-react-native/icons/folder-plus";
import Home from "lucide-react-native/icons/house";
import Import from "lucide-react-native/icons/import";
import Keyboard from "lucide-react-native/icons/keyboard";
import Palette from "lucide-react-native/icons/palette";
import Plus from "lucide-react-native/icons/plus";
import Settings from "lucide-react-native/icons/settings";
import { withUnistyles } from "react-native-unistyles";
import { lucideIcon } from "@/components/ui/icon";
import { useThemeOptions } from "@/appearance/theme-options";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useToast } from "@/contexts/toast-context";
import { getDesktopHost } from "@/desktop/host";
import { useOpenAddProject } from "@/hooks/use-open-add-project";
import { useImportSession } from "@/hooks/use-import-session";
import { useHardwareKeyboardPresent } from "@/keyboard";
import { displayKeysFor, getDisplayPlatform, useKeybindings } from "@/keyboard";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { usePanelStore } from "@/stores/panel-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { useGetCurrentRouteLocation } from "@/navigation/route-location";
import { openWorkspaceSwitcherSticky, readCurrentPluginScreen } from "@/workspace-switcher";
import { clearCommandCenterFocusRestoreElement } from "@/utils/command-center-focus-restore";
import { copyToClipboard } from "@/utils/copy-to-clipboard";
import {
  buildNewWorkspaceRoute,
  buildPluginsRoute,
  buildSchedulesRoute,
  buildSettingsRoute,
} from "@/utils/host-routes";
import type { CommandCenterContribution, CommandCenterIconProps } from "./contributions";
import { getCommandCenterIcon } from "./icon";
import { useCommandCenterActionRunner, useCommandCenterActions } from "./provider";
import { buildGroupingContribution, buildThemeSublistContribution } from "./root-contributions";
import { getThemeCommandCenterIcon } from "./theme-icon";

const ThemedPlus = withUnistyles(Plus, (theme) => ({ color: theme.colors.foregroundMuted }));
const ThemedFolderPlus = withUnistyles(FolderPlus, (theme) => ({
  color: theme.colors.foregroundMuted,
}));
const ThemedBlocks = withUnistyles(Blocks, (theme) => ({ color: theme.colors.foregroundMuted }));
const ThemedCalendarClock = withUnistyles(CalendarClock, (theme) => ({
  color: theme.colors.foregroundMuted,
}));
const ThemedKeyboard = withUnistyles(Keyboard, (theme) => ({
  color: theme.colors.foregroundMuted,
}));
const ThemedSettings = withUnistyles(Settings, (theme) => ({
  color: theme.colors.foregroundMuted,
}));
const ThemedHome = withUnistyles(Home, (theme) => ({ color: theme.colors.foregroundMuted }));
const ThemedImport = withUnistyles(Import, (theme) => ({ color: theme.colors.foregroundMuted }));
const ThemedFolder = withUnistyles(Folder, (theme) => ({ color: theme.colors.foregroundMuted }));
const ThemedCircleDashed = withUnistyles(CircleDashed, (theme) => ({
  color: theme.colors.foregroundMuted,
}));
const ThemedPanelLeft = withUnistyles(lucideIcon("sidebar-left"), (theme) => ({
  color: theme.colors.foregroundMuted,
}));
const ThemedArrowLeftRight = withUnistyles(ArrowLeftRight, (theme) => ({
  color: theme.colors.foregroundMuted,
}));
const BrowserHostCopyIcon = getCommandCenterIcon(Copy);
const ThemeIcon = getCommandCenterIcon(Palette);

function PlusIcon({ size }: CommandCenterIconProps) {
  return <ThemedPlus size={size} strokeWidth={2.4} />;
}

function AddProjectIcon({ size }: CommandCenterIconProps) {
  return <ThemedFolderPlus size={size} strokeWidth={2.2} />;
}

function SettingsIcon({ size }: CommandCenterIconProps) {
  return <ThemedSettings size={size} strokeWidth={2.2} />;
}

function SchedulesIcon({ size }: CommandCenterIconProps) {
  return <ThemedCalendarClock size={size} strokeWidth={2.2} />;
}

function PluginsIcon({ size }: CommandCenterIconProps) {
  return <ThemedBlocks size={size} strokeWidth={2.2} />;
}

function KeyboardIcon({ size }: CommandCenterIconProps) {
  return <ThemedKeyboard size={size} strokeWidth={2.2} />;
}

function HomeIcon({ size }: CommandCenterIconProps) {
  return <ThemedHome size={size} strokeWidth={2.2} />;
}

function ImportIcon({ size }: CommandCenterIconProps) {
  return <ThemedImport size={size} strokeWidth={2.2} />;
}

function FolderIcon({ size }: CommandCenterIconProps) {
  return <ThemedFolder size={size} strokeWidth={2.2} />;
}

function CircleDashedIcon({ size }: CommandCenterIconProps) {
  return <ThemedCircleDashed size={size} strokeWidth={2.2} />;
}

function PanelLeftIcon({ size }: CommandCenterIconProps) {
  return <ThemedPanelLeft size={size} strokeWidth={2.2} />;
}

function SwitchWorkspaceIcon({ size }: CommandCenterIconProps) {
  return <ThemedArrowLeftRight size={size} strokeWidth={2.2} />;
}

export function CommandCenterRootActions() {
  const actionRegistry = useCommandCenterActionRunner();
  const bindings = useKeybindings();
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const browserHostLabel = getDesktopHost()?.browserHostLabel;
  const shortcutsAvailable = useHardwareKeyboardPresent();
  const openAddProject = useOpenAddProject();
  const { open: openImportSession, sheet: importSessionSheet } = useImportSession();
  const settingsRoute = useMemo<Href>(() => buildSettingsRoute(), []);
  const homeRoute = useMemo<Href>(() => buildNewWorkspaceRoute(), []);
  const schedulesRoute = useMemo<Href>(() => buildSchedulesRoute(), []);
  const setShortcutsDialogOpen = useKeyboardShortcutsStore((state) => state.setShortcutsDialogOpen);
  // Narrow selector on purpose: a whole-store subscription would re-register every root action
  // each time host filters are reconciled.
  const groupMode = useSidebarViewStore((state) => state.groupMode);
  const setGroupMode = useSidebarViewStore((state) => state.setGroupMode);
  const isCompact = useIsCompactFormFactor();
  const getRouteLocation = useGetCurrentRouteLocation();
  const toggleMobileAgentList = usePanelStore((state) => state.toggleMobileAgentList);
  const toggleDesktopAgentList = usePanelStore((state) => state.toggleDesktopAgentList);
  const toggleAgentList = isCompact ? toggleMobileAgentList : toggleDesktopAgentList;
  const themeOptions = useThemeOptions();
  const actions = useMemo<CommandCenterContribution[]>(() => {
    const platform = getDisplayPlatform();
    const shortcutKeys = (actionId: string) =>
      displayKeysFor(bindings, actionId, platform) ?? undefined;
    const availableActions: CommandCenterContribution[] = [
      {
        id: "add-project",
        group: "actions",
        groupRank: 0,
        rank: 0,
        keywords: ["open", "project", "folder", "workspace", "repo"],
        visibility: "query",
        run: () => {
          clearCommandCenterFocusRestoreElement();
          openAddProject();
        },
        presentation: {
          kind: "action",
          title: t("shell.commandCenter.addProject"),
          sectionTitle: t("shell.commandCenter.actions"),
          icon: AddProjectIcon,
          // The help id remains "new-agent" because user overrides are keyed by its binding id.
          shortcutKeys: shortcutKeys("paseo.project.open"),
        },
      },
      {
        id: "new-workspace",
        group: "actions",
        groupRank: 0,
        rank: 1,
        keywords: ["new", "workspace", "worktree", "branch"],
        visibility: "always",
        run: () => {
          actionRegistry.dispatch("paseo.workspace.new");
        },
        presentation: {
          kind: "action",
          title: t("sidebar.actions.newWorkspace"),
          sectionTitle: t("shell.commandCenter.actions"),
          icon: PlusIcon,
          shortcutKeys: shortcutKeys("paseo.workspace.new"),
        },
      },
      {
        id: "switch-recent-workspace",
        group: "actions",
        groupRank: 0,
        rank: 1.5,
        keywords: ["switch", "recent", "workspace", "mru", "previous", "ctrl-tab"],
        visibility: "query",
        run: () => {
          clearCommandCenterFocusRestoreElement();
          const location = getRouteLocation();
          openWorkspaceSwitcherSticky(
            location.activeWorkspace ?? readCurrentPluginScreen(location.pathname),
          );
        },
        presentation: {
          kind: "action",
          title: t("settings.shortcuts.help.switchRecentWorkspace"),
          sectionTitle: t("shell.commandCenter.actions"),
          icon: SwitchWorkspaceIcon,
          shortcutKeys: shortcutKeys("paseo.workspace.switcher.next"),
        },
      },
      {
        id: "import-session",
        group: "actions",
        groupRank: 0,
        rank: 2,
        keywords: ["import", "session", "terminal"],
        visibility: "always",
        run: () => {
          clearCommandCenterFocusRestoreElement();
          openImportSession();
        },
        presentation: {
          kind: "action",
          title: t("importSession.title"),
          sectionTitle: t("shell.commandCenter.actions"),
          icon: ImportIcon,
        },
      },
      {
        id: "home",
        group: "actions",
        groupRank: 0,
        rank: 3,
        keywords: ["home", "start", "pair", "device", "providers"],
        visibility: "query",
        run: () => {
          clearCommandCenterFocusRestoreElement();
          router.navigate(homeRoute);
        },
        presentation: {
          kind: "action",
          title: t("shell.commandCenter.home"),
          sectionTitle: t("shell.commandCenter.actions"),
          icon: HomeIcon,
        },
      },
      {
        id: "schedules",
        group: "actions",
        groupRank: 0,
        rank: 5,
        keywords: scheduleKeywords(i18n.language),
        visibility: "always",
        run: () => {
          clearCommandCenterFocusRestoreElement();
          router.push(schedulesRoute);
        },
        presentation: {
          kind: "action",
          title: t("sidebar.sections.schedules"),
          sectionTitle: t("shell.commandCenter.actions"),
          icon: SchedulesIcon,
        },
      },
      {
        id: "plugins",
        group: "actions",
        groupRank: 0,
        rank: 5.5,
        keywords: ["plugins", "extensions", "directory", "install"],
        visibility: "always",
        run: () => {
          clearCommandCenterFocusRestoreElement();
          router.push(buildPluginsRoute());
        },
        presentation: {
          kind: "action",
          title: t("sidebar.plugins.title"),
          sectionTitle: t("shell.commandCenter.actions"),
          icon: PluginsIcon,
        },
      },
      {
        id: "settings",
        group: "actions",
        groupRank: 0,
        rank: 6,
        keywords: ["settings", "preferences", "config", "configuration"],
        visibility: "always",
        run: () => {
          clearCommandCenterFocusRestoreElement();
          router.push(settingsRoute);
        },
        presentation: {
          kind: "action",
          title: t("sidebar.actions.settings"),
          sectionTitle: t("shell.commandCenter.actions"),
          icon: SettingsIcon,
          shortcutKeys: shortcutKeys("paseo.settings.toggle"),
        },
      },
      // Toggle left sidebar is global: it calls the panel store directly and works on every route.
      // The right sidebar and focus toggles do NOT belong here — their handlers live in
      // workspace-screen.tsx behind `enabled: isRouteFocused && ...`, so registering them globally
      // would list entries that silently no-op off a workspace route. They live in
      // workspace-contributions.ts instead. That is why the three toggles render in two
      // non-adjacent sections; don't "tidy" them back together.
      {
        id: "toggle-left-sidebar",
        group: "actions",
        groupRank: 0,
        rank: 8,
        keywords: ["toggle", "sidebar", "left", "panel", "workspaces"],
        visibility: "query",
        run: () => {
          clearCommandCenterFocusRestoreElement();
          toggleAgentList();
        },
        presentation: {
          kind: "action",
          title: t("settings.shortcuts.help.toggleLeftSidebar"),
          sectionTitle: t("shell.commandCenter.actions"),
          icon: PanelLeftIcon,
          shortcutKeys: shortcutKeys("paseo.sidebar.toggle.left"),
        },
      },
    ];

    if (browserHostLabel) {
      availableActions.push({
        id: "copy-browser-host-name",
        group: "actions",
        groupRank: 0,
        rank: 9,
        keywords: ["browser", "host", "window", browserHostLabel],
        visibility: "query",
        run: async () => {
          try {
            await copyToClipboard(browserHostLabel);
            toast.copied();
          } catch {
            toast.error(t("common.errors.unableToCopy"));
          }
        },
        presentation: {
          kind: "action",
          title: t("shell.commandCenter.copyBrowserHostName"),
          subtitle: browserHostLabel,
          sectionTitle: t("shell.commandCenter.actions"),
          icon: BrowserHostCopyIcon,
        },
      });
    }

    if (shortcutsAvailable) {
      availableActions.push({
        id: "keyboard-shortcuts",
        group: "actions",
        groupRank: 0,
        rank: 7,
        keywords: ["keyboard", "shortcuts", "keys", "hotkeys"],
        visibility: "always",
        run: () => setShortcutsDialogOpen(true),
        presentation: {
          kind: "action",
          title: t("sidebar.help.shortcuts"),
          sectionTitle: t("shell.commandCenter.actions"),
          icon: KeyboardIcon,
          shortcutKeys: shortcutKeys("paseo.shortcuts-dialog.toggle"),
        },
      });
    }

    availableActions.push(
      buildThemeSublistContribution({
        labels: {
          section: t("shell.commandCenter.actions"),
          changeTheme: t("shell.commandCenter.changeTheme"),
          placeholder: t("shell.commandCenter.themePlaceholder"),
          themeKeyword: t("settings.appearance.theme.title"),
          searchKeywords: t("shell.commandCenter.themeSearchKeywords"),
        },
        icon: ThemeIcon,
        options: themeOptions.map((option) => ({
          key: option.key,
          id: option.id,
          label: option.label,
          keywords: [
            option.id,
            ...(option.colorScheme
              ? [option.colorScheme, t(`settings.appearance.theme.options.${option.colorScheme}`)]
              : []),
          ],
          icon: getThemeCommandCenterIcon(option.swatch),
          selected: option.selected,
          select: option.select,
        })),
      }),
      buildGroupingContribution({
        groupMode,
        labels: {
          section: t("shell.commandCenter.actions"),
          groupByProject: t("shell.commandCenter.groupByProject"),
          groupByStatus: t("shell.commandCenter.groupByStatus"),
        },
        icons: { project: FolderIcon, status: CircleDashedIcon },
        setGroupMode,
      }),
    );

    return availableActions;
  }, [
    browserHostLabel,
    getRouteLocation,
    groupMode,
    homeRoute,
    actionRegistry,
    bindings,
    openAddProject,
    openImportSession,
    schedulesRoute,
    setGroupMode,
    setShortcutsDialogOpen,
    settingsRoute,
    shortcutsAvailable,
    t,
    i18n.language,
    themeOptions,
    toast,
    toggleAgentList,
  ]);

  useCommandCenterActions({ sourceId: "root", enabled: true, actions });
  return importSessionSheet;
}
