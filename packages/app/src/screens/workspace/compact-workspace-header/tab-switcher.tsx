import { workspaceTabSwitcherPopoverLayout } from "../workspace-tab-layout";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { Keyboard, Pressable, Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import SquarePen from "lucide-react-native/icons/square-pen";
import SquareTerminal from "lucide-react-native/icons/square-terminal";
import { StyleSheet } from "react-native-unistyles";
import { DraggableList } from "@/components/draggable-list";
import { useStoreWithEqualityFn } from "zustand/traditional";
import { useAppSettings } from "@/hooks/use-settings";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import {
  buildWorkspaceTabAgentDetails,
  selectWorkspaceTabAgents,
  workspaceTabAgentsEqual,
} from "../workspace-tab-agent-details";
import { isNative } from "@/constants/platform";
import { Button } from "@/components/ui/button";
import { Combobox } from "@/components/ui/combobox";
import { useIconButtonChromeStyle } from "@/components/ui/icon-button-chrome";
import {
  WorkspaceTabPresentationResolver,
  WorkspaceTabOptionRow,
  type WorkspaceTabPresentation,
} from "@/screens/workspace/workspace-tab-presentation";
import { useFilePanelOpenWithMenu, type FilePanelOpenWithMenu } from "@/file-panels";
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

interface TabFallbackLabels {
  newTab: string;
  newAgent: string;
  setup: string;
  terminal: string;
  browser: string;
  agent: string;
  changes: string;
  files: string;
  pullRequest: string;
}

function useTabFallbackLabels(): TabFallbackLabels {
  const { t } = useTranslation();
  return useMemo(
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
}

function getFallbackTabOptionLabel(tab: WorkspaceTabDescriptor, labels: TabFallbackLabels): string {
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

interface MobileWorkspaceTabSwitcherProps {
  paneId?: string;
  tabs: WorkspaceTabDescriptor[];
  activeTabKey: string;
  normalizedServerId: string;
  normalizedWorkspaceId: string;
  onSelectSwitcherTab: (key: string) => void;
  onReorderTabs: (tabs: WorkspaceTabDescriptor[]) => void;
  createTerminalDisabled: boolean;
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
}

function MobileWorkspaceTabOptionRow({
  presentation,
  selected,
  active,
  onPress,
  onLongPress,
  titleNumberOfLines,
  details,
  disabled,
  testID,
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
  onLongPress: () => void;
  titleNumberOfLines: number;
  details: string | undefined;
  disabled: boolean;
  testID: string;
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
      onLongPress={onLongPress}
      titleNumberOfLines={titleNumberOfLines}
      details={details}
      disabled={disabled}
      testID={testID}
      trailingAccessory={trailingAccessory}
    />
  );
}

function MobileWorkspaceTabOption({
  tab,
  tabIndex,
  tabCount,
  normalizedServerId,
  normalizedWorkspaceId,
  selected,
  active,
  onPress,
  onLongPress,
  titleNumberOfLines,
  details,
  dragging,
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
  normalizedServerId: string;
  normalizedWorkspaceId: string;
  selected: boolean;
  active: boolean;
  onPress: (key: string) => void;
  onLongPress: () => void;
  titleNumberOfLines: number;
  details: string | undefined;
  dragging: boolean;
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
  const handlePress = useCallback(() => onPress(tab.key), [onPress, tab.key]);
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

  const fallbackLabels = useTabFallbackLabels();
  const fallbackLabel = getFallbackTabOptionLabel(tab, fallbackLabels);
  const openWith = useFilePanelOpenWithMenu(
    {
      serverId: normalizedServerId,
      workspaceId: normalizedWorkspaceId,
      tabId: tab.tabId,
    },
    menuTestIDBase,
  );
  const fileMenu = useFileTabMenu({
    serverId: normalizedServerId,
    workspaceId: normalizedWorkspaceId,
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
        onPress={handlePress}
        onLongPress={onLongPress}
        titleNumberOfLines={titleNumberOfLines}
        details={details}
        // Disabled DOM buttons swallow mouseup before dnd-kit's document listener receives it.
        disabled={dragging && isNative}
        testID={`workspace-tab-option-${tab.tabId}`}
        menuTestIDBase={menuTestIDBase}
        fallbackLabel={fallbackLabel}
        menuEntries={menuEntries}
        openWith={openWith}
        fileMenu={fileMenu}
      />
    ),
    [
      selected,
      active,
      handlePress,
      onLongPress,
      titleNumberOfLines,
      details,
      dragging,
      tab.tabId,
      menuTestIDBase,
      fallbackLabel,
      menuEntries,
      openWith,
      fileMenu,
    ],
  );

  return (
    <WorkspaceTabPresentationResolver
      tab={tab}
      serverId={normalizedServerId}
      workspaceId={normalizedWorkspaceId}
    >
      {renderPresentation}
    </WorkspaceTabPresentationResolver>
  );
}

interface MobileWorkspaceTabListProps {
  tabs: WorkspaceTabDescriptor[];
  activeOptionId: string | null;
  activeTabKey: string | null;
  normalizedServerId: string;
  normalizedWorkspaceId: string;
  titleNumberOfLines: number;
  detailsByKey: ReadonlyMap<string, string>;
  onSelectTab: (key: string) => void;
  onReorderTabs: (tabs: WorkspaceTabDescriptor[]) => void;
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
  isOpen: boolean;
}

const MobileWorkspaceTabList = memo(function MobileWorkspaceTabList({
  tabs,
  activeOptionId,
  activeTabKey,
  normalizedServerId,
  normalizedWorkspaceId,
  titleNumberOfLines,
  detailsByKey,
  onSelectTab,
  onReorderTabs,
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
  isOpen,
}: MobileWorkspaceTabListProps) {
  const renderItem = useCallback(
    ({
      item: tab,
      index,
      drag,
      isActive,
    }: {
      item: WorkspaceTabDescriptor;
      index: number;
      drag: () => void;
      isActive: boolean;
    }) => (
      <MobileWorkspaceTabOption
        tab={tab}
        tabIndex={index}
        tabCount={tabs.length}
        normalizedServerId={normalizedServerId}
        normalizedWorkspaceId={normalizedWorkspaceId}
        selected={tab.key === activeTabKey}
        active={isActive || tab.key === activeOptionId}
        dragging={isActive}
        onPress={onSelectTab}
        onLongPress={drag}
        titleNumberOfLines={titleNumberOfLines}
        details={detailsByKey.get(tab.key)}
        onCopyResumeCommand={onCopyResumeCommand}
        onCopyAgentId={onCopyAgentId}
        onCopyTerminalId={onCopyTerminalId}
        onReloadAgent={onReloadAgent}
        onRenameTab={onRenameTab}
        onCloseTab={onCloseTab}
        onCloseTabsAbove={onCloseTabsAbove}
        onCloseTabsBelow={onCloseTabsBelow}
        onCloseOtherTabs={onCloseOtherTabs}
        onDismissSwitcher={onDismissSwitcher}
      />
    ),
    [
      activeOptionId,
      activeTabKey,
      detailsByKey,
      normalizedServerId,
      normalizedWorkspaceId,
      onCloseOtherTabs,
      onCloseTab,
      onCloseTabsAbove,
      onCloseTabsBelow,
      onCopyAgentId,
      onCopyResumeCommand,
      onCopyTerminalId,
      onDismissSwitcher,
      onReloadAgent,
      onRenameTab,
      onSelectTab,
      tabs.length,
      titleNumberOfLines,
    ],
  );

  return (
    <DraggableList
      testID="workspace-tab-switcher-list"
      data={tabs}
      keyExtractor={tabKeyExtractor}
      renderItem={renderItem}
      onDragEnd={onReorderTabs}
      extraData={detailsByKey}
      gestureHostPresented={isOpen}
      contentContainerStyle={styles.tabListContent}
    />
  );
});

export const MobileWorkspaceTabSwitcher = memo(function MobileWorkspaceTabSwitcher({
  tabs,
  activeTabKey,
  normalizedServerId,
  normalizedWorkspaceId,
  onSelectSwitcherTab,
  onReorderTabs,
  createTerminalDisabled,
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
}: MobileWorkspaceTabSwitcherProps) {
  const { t } = useTranslation();
  const { settings } = useAppSettings();
  const agentSelector = useCallback(
    (state: { sessions: Record<string, { agents?: Map<string, Agent> } | undefined> }) =>
      selectWorkspaceTabAgents({
        agents: state.sessions[normalizedServerId]?.agents,
        tabs,
      }),
    [normalizedServerId, tabs],
  );
  const tabAgents = useStoreWithEqualityFn(useSessionStore, agentSelector, workspaceTabAgentsEqual);
  const cwd = useMemo(() => {
    for (const tab of tabs) {
      if (tab.target.kind === "agent") return tabAgents.get(tab.key)?.cwd;
    }
    return undefined;
  }, [tabAgents, tabs]);
  const triggerStyle = useIconButtonChromeStyle({ size: "large" });
  const [isOpen, setIsOpen] = useState(false);
  const { entries } = useProvidersSnapshot(normalizedServerId, {
    cwd,
    enabled: isOpen,
  });
  const anchorRef = useRef<View>(null);
  const [now, setNow] = useState(Date.now);
  const hasRunningTabs = useMemo(
    () =>
      tabs.some(
        (tab) => tab.target.kind === "agent" && tabAgents.get(tab.key)?.turnPhase === "open",
      ),
    [tabAgents, tabs],
  );
  useEffect(() => {
    if (!isOpen || !hasRunningTabs) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [isOpen, hasRunningTabs]);
  const detailsByKey = useMemo(() => {
    const details = new Map<string, string>();
    for (const tab of tabs) {
      if (tab.target.kind !== "agent") continue;
      const agent = tabAgents.get(tab.key);
      if (agent) details.set(tab.key, buildWorkspaceTabAgentDetails({ agent, entries, now }));
    }
    return details;
  }, [entries, now, tabAgents, tabs]);
  const handleSelectTab = useCallback(
    (key: string) => {
      setIsOpen(false);
      onSelectSwitcherTab(key);
    },
    [onSelectSwitcherTab],
  );

  const handleOpenSwitcher = useCallback(() => {
    Keyboard.dismiss();
    setIsOpen(true);
  }, []);

  const handleNewAgent = useCallback(() => {
    setIsOpen(false);
    onCreateDraftTab({ paneId });
  }, [onCreateDraftTab, paneId]);

  const handleNewTerminal = useCallback(() => {
    setIsOpen(false);
    onCreateTerminal({ paneId });
  }, [onCreateTerminal, paneId]);

  const fallbackLabels = useTabFallbackLabels();
  const tabOptions = useMemo(
    () =>
      tabs.map((tab) => ({
        id: tab.key,
        label: getFallbackTabOptionLabel(tab, fallbackLabels),
      })),
    [fallbackLabels, tabs],
  );

  const footer = useMemo(
    () => (
      <View style={styles.tabSwitcherFooter}>
        <Button
          testID="workspace-tab-switcher-new-agent"
          style={styles.tabSwitcherFooterButton}
          variant="secondary"
          leftIcon={SquarePen}
          onPress={handleNewAgent}
        >
          {t("workspace.header.actions.newAgent")}
        </Button>
        <Button
          testID="workspace-tab-switcher-new-terminal"
          style={styles.tabSwitcherFooterButton}
          variant="secondary"
          leftIcon={SquareTerminal}
          disabled={createTerminalDisabled}
          onPress={handleNewTerminal}
        >
          {t("workspace.header.actions.newTerminal")}
        </Button>
      </View>
    ),
    [createTerminalDisabled, handleNewAgent, handleNewTerminal, t],
  );

  const dismissSwitcher = useCallback(() => setIsOpen(false), []);

  const renderList = useCallback(
    ({ activeOptionId }: { activeOptionId: string | null }) => (
      <MobileWorkspaceTabList
        tabs={tabs}
        activeOptionId={activeOptionId}
        activeTabKey={activeTabKey}
        normalizedServerId={normalizedServerId}
        normalizedWorkspaceId={normalizedWorkspaceId}
        titleNumberOfLines={settings.workspaceTabTitleLines}
        detailsByKey={detailsByKey}
        onSelectTab={handleSelectTab}
        onReorderTabs={onReorderTabs}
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
        isOpen={isOpen}
      />
    ),
    [
      tabs,
      activeTabKey,
      normalizedServerId,
      normalizedWorkspaceId,
      settings.workspaceTabTitleLines,
      detailsByKey,
      handleSelectTab,
      onReorderTabs,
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
      isOpen,
    ],
  );

  return (
    <>
      <Pressable
        ref={anchorRef}
        testID="workspace-tab-switcher-trigger"
        accessibilityRole="button"
        accessibilityLabel={t("workspace.tabs.switcher.trigger", {
          count: tabs.length,
        })}
        hitSlop={TAB_SWITCHER_TRIGGER_HIT_SLOP}
        style={triggerStyle}
        onPress={handleOpenSwitcher}
      >
        <View style={styles.tabCountBadge}>
          <Text style={styles.tabCountText}>{tabs.length}</Text>
        </View>
      </Pressable>

      <Combobox
        {...workspaceTabSwitcherPopoverLayout}
        options={tabOptions}
        value={activeTabKey}
        onSelect={handleSelectTab}
        searchable={false}
        title={t("workspace.tabs.switcher.title")}
        searchPlaceholder={t("workspace.tabs.switcher.searchPlaceholder")}
        open={isOpen}
        onOpenChange={setIsOpen}
        anchorRef={anchorRef}
        forceSheet={isNative}
        mobileChildrenScrollEnabled={false}
        desktopChildrenScrollEnabled={false}
        footer={footer}
      >
        {renderList}
      </Combobox>
    </>
  );
});
function tabKeyExtractor(tab: WorkspaceTabDescriptor): string {
  return tab.key;
}

const styles = StyleSheet.create((theme) => ({
  tabListContent: {
    paddingHorizontal: theme.spacing[2],
  },
  tabSwitcherFooter: {
    flexDirection: "row",
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[6],
    paddingVertical: theme.spacing[3],
  },
  tabSwitcherFooterButton: {
    flex: 1,
  },
  // Sized and stroked like the 16px header glyphs beside it (1.5 stroke on a 24 viewbox = 1px).
  tabCountBadge: {
    minWidth: 16,
    height: 16,
    paddingHorizontal: 2,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.sm,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.foregroundMuted,
  },
  // Android pads text above the ascender by default, which pushes the digit below center.
  tabCountText: {
    fontSize: 10,
    lineHeight: 12,
    includeFontPadding: false,
    textAlign: "center",
    textAlignVertical: "center",
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foregroundMuted,
    fontVariant: ["tabular-nums"],
  },
}));
