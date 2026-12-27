import { workspaceTabSwitcherPopoverLayout } from "../workspace-tab-layout";
import { memo, useCallback, useMemo, type ReactElement, type RefObject } from "react";
import { Keyboard, Pressable, View } from "react-native";
import { useTranslation } from "react-i18next";
import SquarePen from "lucide-react-native/icons/square-pen";
import SquareTerminal from "lucide-react-native/icons/square-terminal";
import { StyleSheet } from "react-native-unistyles";
import { TabCountIcon } from "@/components/ui/icon";
import { Button } from "@/components/ui/button";
import { PillGroup, PillSurface } from "@/components/ui/pill-surface";
import { isIOS } from "@/constants/platform";
import { Combobox, type ComboboxOption } from "@/components/ui/combobox";
import {
  useIconButtonChromeHitSlop,
  useIconButtonChromeStyle,
  webExpandedProps,
} from "@/components/ui/icon-button-chrome";
import {
  WorkspaceTabPresentationResolver,
  WorkspaceTabOptionRow,
  type WorkspaceTabPresentation,
} from "@/screens/workspace/workspace-tab-presentation";
import { useFilePanelOpenWithMenu, type FilePanelOpenWithMenu } from "@/file-panels";
import type { WorkspaceRef } from "@/workspace/ref";
import { useFileTabMenu } from "@/screens/workspace/use-file-tab-menu";
import { MobileTabTrailingAccessory } from "@/screens/workspace/workspace-tab-trailing-accessory";
import {
  buildWorkspaceTabMenuEntries,
  type WorkspaceTabMenuEntry,
  type WorkspaceTabMenuLabels,
} from "@/screens/workspace/workspace-tab-menu";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";

// The trigger draws at 32pt beside its island neighbours, so only vertical slop is free.
const TAB_SWITCHER_TRIGGER_HIT_SLOP = { top: 8, bottom: 8 } as const;

function getFallbackTabOptionLabel(
  tab: WorkspaceTabDescriptor,
  labels: {
    newTab: string;
    newAgent: string;
    setup: string;
    terminal: string;
    browser: string;
    agent: string;
    changes: string;
    files: string;
    pullRequest: string;
  },
): string {
  if (tab.target.kind === "new_tab") {
    return labels.newTab;
  }
  if (tab.target.kind === "draft") {
    return labels.newAgent;
  }
  if (tab.target.kind === "setup") {
    return labels.setup;
  }
  if (tab.target.kind === "terminal") {
    return labels.terminal;
  }
  if (tab.target.kind === "browser") {
    return labels.browser;
  }
  if (tab.target.kind === "file") {
    return tab.target.path.split("/").findLast(Boolean) ?? tab.target.path;
  }
  if (tab.target.kind === "working_diff" || tab.target.kind === "changes_tree") {
    return labels.changes;
  }
  if (tab.target.kind === "files") {
    return labels.files;
  }
  if (tab.target.kind === "pull_request") {
    return labels.pullRequest;
  }
  if (tab.target.kind === "commit_diff") {
    return tab.target.sha.slice(0, 7);
  }
  return labels.agent;
}

function getFallbackTabOptionDescription(
  tab: WorkspaceTabDescriptor,
  labels: {
    newTab: string;
    newAgent: string;
    workspaceSetup: string;
    agent: string;
    terminal: string;
    browser: string;
    changes: string;
    files: string;
    pullRequest: string;
  },
): string {
  if (tab.target.kind === "new_tab") {
    return labels.newTab;
  }
  if (tab.target.kind === "draft") {
    return labels.newAgent;
  }
  if (tab.target.kind === "setup") {
    return labels.workspaceSetup;
  }
  if (tab.target.kind === "agent") {
    return labels.agent;
  }
  if (tab.target.kind === "terminal") {
    return labels.terminal;
  }
  if (tab.target.kind === "browser") {
    return labels.browser;
  }
  if (tab.target.kind === "provider_subagent") {
    return labels.agent;
  }
  if (tab.target.kind === "commit_diff") {
    return tab.target.sha.slice(0, 7);
  }
  if (tab.target.kind === "working_diff" || tab.target.kind === "changes_tree") {
    return labels.changes;
  }
  if (tab.target.kind === "files") {
    return labels.files;
  }
  if (tab.target.kind === "pull_request") {
    return labels.pullRequest;
  }
  if (tab.target.kind === "plugin") {
    return tab.target.panelId;
  }
  return tab.target.path;
}

interface MobileWorkspaceTabSwitcherProps {
  paneId?: string;
  tabs: WorkspaceTabDescriptor[];
  activeTabKey: string;
  workspace: WorkspaceRef;
  onSelectSwitcherTab: (key: string) => void;
  onCreateDraftTab: (input?: { paneId?: string }) => void;
  onCreateTerminal: (input?: { paneId?: string }) => void;
  onCopyResumeCommand: (agentId: string) => Promise<void> | void;
  onCopyAgentId: (agentId: string) => Promise<void> | void;
  onCopyTerminalId: (terminalId: string) => Promise<void> | void;
  onReloadAgent: (agentId: string) => Promise<void> | void;
  onRenameTab: (tab: WorkspaceTabDescriptor) => void;
  onCloseTab: (tabId: string) => Promise<void> | void;
  onCloseTabsAbove: (tabId: string) => Promise<void> | void;
  onCloseTabsBelow: (tabId: string) => Promise<void> | void;
  onCloseOtherTabs: (tabId: string) => Promise<void> | void;
  /** Controlled open state owned by the header so the trigger and More menu share it. */
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDismissed?: () => void;
  /** Anchor ref attached to the externally mounted `MobileWorkspaceTabSwitcherTrigger`. */
  anchorRef: RefObject<View | null>;
}

export const MobileWorkspaceTabSwitcherTrigger = memo(function MobileWorkspaceTabSwitcherTrigger({
  tabCount,
  open = false,
  onOpen,
  anchorRef,
}: {
  tabCount: number;
  open?: boolean;
  onOpen: () => void;
  anchorRef?: RefObject<View | null>;
}) {
  const { t } = useTranslation();
  const triggerStyle = useIconButtonChromeStyle({ size: "large", active: open });
  const chromeHitSlop = useIconButtonChromeHitSlop("large");
  const accessibilityState = useMemo(() => ({ expanded: open }), [open]);
  const ariaExpandedProps = useMemo(() => webExpandedProps(open), [open]);
  const handlePress = useCallback(() => {
    Keyboard.dismiss();
    onOpen();
  }, [onOpen]);

  return (
    <Pressable
      ref={anchorRef}
      {...ariaExpandedProps}
      testID="workspace-tab-switcher-trigger"
      accessibilityRole="button"
      accessibilityLabel={t("workspace.tabs.switcher.trigger", { count: tabCount })}
      accessibilityState={accessibilityState}
      hitSlop={chromeHitSlop ?? TAB_SWITCHER_TRIGGER_HIT_SLOP}
      style={triggerStyle}
      onPress={handlePress}
    >
      <TabCountIcon count={tabCount} />
    </Pressable>
  );
});

function MobileWorkspaceTabOptionRow({
  presentation,
  selected,
  active,
  onPress,
  menuTestIDBase,
  fallbackLabel,
  menuEntries,
  openWith,
  fileMenu,
}: {
  presentation: WorkspaceTabPresentation;
  selected: boolean;
  active: boolean;
  onPress: () => void;
  menuTestIDBase: string;
  fallbackLabel: string;
  menuEntries: WorkspaceTabMenuEntry[];
  openWith: FilePanelOpenWithMenu;
  fileMenu: ReactElement | null;
}) {
  const presentationLabel =
    presentation.titleState === "loading" ? fallbackLabel : presentation.label;
  const trailingAccessory = useMemo(
    () => (
      <MobileTabTrailingAccessory
        menuTestIDBase={menuTestIDBase}
        presentationLabel={presentationLabel}
        menuEntries={menuEntries}
        openWith={openWith}
        fileMenu={fileMenu}
      />
    ),
    [fileMenu, menuEntries, menuTestIDBase, openWith, presentationLabel],
  );
  return (
    <WorkspaceTabOptionRow
      presentation={presentation}
      selected={selected}
      active={active}
      onPress={onPress}
      trailingAccessory={trailingAccessory}
    />
  );
}

const TabLauncherRow = isIOS ? PillGroup : View;

function TabLauncherButton({
  label,
  icon,
  onPress,
  testID,
}: {
  label: string;
  icon: typeof SquarePen;
  onPress: () => void;
  testID: string;
}) {
  const action = (
    <Button
      testID={testID}
      style={isIOS ? styles.glassButton : styles.tabSwitcherFooterButton}
      textStyle={isIOS ? styles.glassButtonLabel : undefined}
      variant={isIOS ? "ghost" : "secondary"}
      leftIcon={icon}
      onPress={onPress}
    >
      {label}
    </Button>
  );
  if (!isIOS) return action;
  return (
    <PillSurface style={styles.tabSwitcherFooterButton} interactive>
      {action}
    </PillSurface>
  );
}

function MobileWorkspaceTabOption({
  tab,
  tabIndex,
  tabCount,
  workspace,
  selected,
  active,
  onPress,
  onCopyResumeCommand,
  onCopyAgentId,
  onCopyTerminalId,
  onReloadAgent,
  onRenameTab,
  onCloseTab,
  onCloseTabsAbove,
  onCloseTabsBelow,
  onCloseOtherTabs,
  onDismissSwitcher,
}: {
  tab: WorkspaceTabDescriptor;
  tabIndex: number;
  tabCount: number;
  workspace: WorkspaceRef;
  selected: boolean;
  active: boolean;
  onPress: () => void;
  onCopyResumeCommand: (agentId: string) => Promise<void> | void;
  onCopyAgentId: (agentId: string) => Promise<void> | void;
  onCopyTerminalId: (terminalId: string) => Promise<void> | void;
  onReloadAgent: (agentId: string) => Promise<void> | void;
  onRenameTab: (tab: WorkspaceTabDescriptor) => void;
  onCloseTab: (tabId: string) => Promise<void> | void;
  onCloseTabsAbove: (tabId: string) => Promise<void> | void;
  onCloseTabsBelow: (tabId: string) => Promise<void> | void;
  onCloseOtherTabs: (tabId: string) => Promise<void> | void;
  onDismissSwitcher: () => void;
}) {
  const { t } = useTranslation();
  const tabMenuLabels = useMemo<WorkspaceTabMenuLabels>(
    () => ({
      copyResumeCommand: t("workspace.tabs.menu.copyResumeCommand"),
      copyAgentId: t("workspace.tabs.menu.copyAgentId"),
      copyTerminalId: t("workspace.tabs.menu.copyTerminalId"),
      rename: t("workspace.tabs.menu.rename"),
      closeAbove: t("workspace.tabs.menu.closeAbove"),
      closeBelow: t("workspace.tabs.menu.closeBelow"),
      closeLeft: t("workspace.tabs.menu.closeLeft"),
      closeRight: t("workspace.tabs.menu.closeRight"),
      closeOthers: t("workspace.tabs.menu.closeOthers"),
      reloadAgent: t("workspace.tabs.menu.reloadAgent"),
      reloadAgentTooltip: t("workspace.tabs.menu.reloadAgentTooltip"),
      close: t("workspace.tabs.menu.close"),
    }),
    [t],
  );
  const menuTestIDBase = `workspace-tab-menu-${tab.tabId}`;
  const menuEntries = buildWorkspaceTabMenuEntries({
    surface: "mobile",
    tab,
    index: tabIndex,
    tabCount,
    menuTestIDBase,
    onCopyResumeCommand,
    onCopyAgentId,
    onCopyTerminalId,
    onReloadAgent,
    onRenameTab,
    onCloseTab,
    onCloseTabsBefore: onCloseTabsAbove,
    onCloseTabsAfter: onCloseTabsBelow,
    onCloseOtherTabs,
    labels: tabMenuLabels,
  });

  const fallbackLabels = useMemo(
    () => ({
      newTab: t("workspace.tabs.actions.newTab"),
      newAgent: t("workspace.tabs.fallback.newAgent"),
      setup: t("workspace.tabs.fallback.setup"),
      terminal: t("workspace.tabs.fallback.terminal"),
      browser: t("workspace.tabs.fallback.browser"),
      agent: t("workspace.tabs.fallback.agent"),
      changes: t("panels.diff.changesLabel"),
      files: t("panels.files.label"),
      pullRequest: t("panels.pullRequest.label"),
    }),
    [t],
  );
  const fallbackLabel = getFallbackTabOptionLabel(tab, fallbackLabels);
  const openWith = useFilePanelOpenWithMenu({ workspace, tabId: tab.tabId }, menuTestIDBase);
  const fileMenu = useFileTabMenu({
    workspace,
    tab,
    testIDBase: menuTestIDBase,
    onRevealInFiles: onDismissSwitcher,
  });
  const renderPresentation = useCallback(
    (presentation: WorkspaceTabPresentation) => (
      <MobileWorkspaceTabOptionRow
        presentation={presentation}
        selected={selected}
        active={active}
        onPress={onPress}
        menuTestIDBase={menuTestIDBase}
        fallbackLabel={fallbackLabel}
        menuEntries={menuEntries}
        openWith={openWith}
        fileMenu={fileMenu}
      />
    ),
    [selected, active, onPress, menuTestIDBase, fallbackLabel, menuEntries, openWith, fileMenu],
  );

  return (
    <WorkspaceTabPresentationResolver tab={tab} workspace={workspace}>
      {renderPresentation}
    </WorkspaceTabPresentationResolver>
  );
}

export const MobileWorkspaceTabSwitcher = memo(function MobileWorkspaceTabSwitcher({
  tabs,
  activeTabKey,
  workspace,
  onSelectSwitcherTab,
  onCreateDraftTab,
  onCreateTerminal,
  paneId,
  onCopyResumeCommand,
  onCopyAgentId,
  onCopyTerminalId,
  onReloadAgent,
  onRenameTab,
  onCloseTab,
  onCloseTabsAbove,
  onCloseTabsBelow,
  onCloseOtherTabs,
  open,
  onOpenChange,
  onDismissed,
  anchorRef,
}: MobileWorkspaceTabSwitcherProps) {
  const { t } = useTranslation();
  const tabFallbackLabels = useMemo(
    () => ({
      newTab: t("workspace.tabs.actions.newTab"),
      newAgent: t("workspace.tabs.fallback.newAgent"),
      setup: t("workspace.tabs.fallback.setup"),
      workspaceSetup: t("workspace.tabs.fallback.workspaceSetup"),
      terminal: t("workspace.tabs.fallback.terminal"),
      browser: t("workspace.tabs.fallback.browser"),
      agent: t("workspace.tabs.fallback.agent"),
      changes: t("panels.diff.changesLabel"),
      files: t("panels.files.label"),
      pullRequest: t("panels.pullRequest.label"),
    }),
    [t],
  );

  const tabSwitcherOptions = useMemo(
    () =>
      tabs.map((tab) => ({
        id: tab.key,
        label: getFallbackTabOptionLabel(tab, tabFallbackLabels),
        description: getFallbackTabOptionDescription(tab, tabFallbackLabels),
      })),
    [tabFallbackLabels, tabs],
  );

  const tabByKey = useMemo(() => new Map(tabs.map((tab) => [tab.key, tab])), [tabs]);
  const tabIndexByKey = useMemo(() => {
    const map = new Map<string, number>();
    tabs.forEach((tab, index) => {
      map.set(tab.key, index);
    });
    return map;
  }, [tabs]);

  const handleNewAgent = useCallback(() => {
    onOpenChange(false);
    onCreateDraftTab({ paneId });
  }, [onCreateDraftTab, paneId, onOpenChange]);

  const handleNewTerminal = useCallback(() => {
    onOpenChange(false);
    onCreateTerminal({ paneId });
  }, [onCreateTerminal, paneId, onOpenChange]);

  const footer = useMemo(
    () => (
      <TabLauncherRow style={styles.tabSwitcherFooter}>
        <TabLauncherButton
          testID="workspace-tab-switcher-new-agent"
          label={t("workspace.header.actions.newAgent")}
          icon={SquarePen}
          onPress={handleNewAgent}
        />
        <TabLauncherButton
          testID="workspace-tab-switcher-new-terminal"
          label={t("workspace.header.actions.newTerminal")}
          icon={SquareTerminal}
          onPress={handleNewTerminal}
        />
      </TabLauncherRow>
    ),
    [handleNewAgent, handleNewTerminal, t],
  );

  const dismissSwitcher = useCallback(() => onOpenChange(false), [onOpenChange]);

  const renderTabOption = useCallback(
    ({
      option,
      selected,
      active,
      onPress,
    }: {
      option: ComboboxOption;
      selected: boolean;
      active: boolean;
      onPress: () => void;
    }) => {
      const tab = tabByKey.get(option.id);
      if (!tab) {
        return <View />;
      }
      const tabIndex = tabIndexByKey.get(tab.key) ?? -1;
      if (tabIndex < 0) {
        return <View />;
      }
      return (
        <MobileWorkspaceTabOption
          tab={tab}
          tabIndex={tabIndex}
          tabCount={tabs.length}
          workspace={workspace}
          selected={selected}
          active={active}
          onPress={onPress}
          onCopyResumeCommand={onCopyResumeCommand}
          onCopyAgentId={onCopyAgentId}
          onCopyTerminalId={onCopyTerminalId}
          onReloadAgent={onReloadAgent}
          onRenameTab={onRenameTab}
          onCloseTab={onCloseTab}
          onCloseTabsAbove={onCloseTabsAbove}
          onCloseTabsBelow={onCloseTabsBelow}
          onCloseOtherTabs={onCloseOtherTabs}
          onDismissSwitcher={dismissSwitcher}
        />
      );
    },
    [
      tabByKey,
      tabIndexByKey,
      tabs.length,
      workspace,
      onCopyResumeCommand,
      onCopyAgentId,
      onCopyTerminalId,
      onReloadAgent,
      onRenameTab,
      onCloseTab,
      onCloseTabsAbove,
      onCloseTabsBelow,
      onCloseOtherTabs,
      dismissSwitcher,
    ],
  );

  return (
    <Combobox
      {...workspaceTabSwitcherPopoverLayout}
      options={tabSwitcherOptions}
      value={activeTabKey}
      onSelect={onSelectSwitcherTab}
      searchable={false}
      title={t("workspace.tabs.switcher.title")}
      searchPlaceholder={t("workspace.tabs.switcher.searchPlaceholder")}
      open={open}
      onOpenChange={onOpenChange}
      onDismissed={onDismissed}
      anchorRef={anchorRef}
      renderOption={renderTabOption}
      footer={footer}
    />
  );
});

const styles = StyleSheet.create((theme) => ({
  tabSwitcherFooter: {
    flexDirection: "row",
    gap: theme.spacing[3],
    paddingHorizontal: isIOS ? theme.spacing[4] : theme.spacing[6],
    paddingVertical: theme.spacing[3],
  },
  tabSwitcherFooterButton: {
    flex: 1,
  },
  glassButton: {
    minHeight: 46,
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.full,
  },
  glassButtonLabel: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.content,
    flexShrink: 1,
  },
}));
