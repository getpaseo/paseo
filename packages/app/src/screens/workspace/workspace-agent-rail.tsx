import { memo, useCallback, useMemo, useState, type ReactElement } from "react";
import { ScrollView, Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { Pencil, Search, X } from "lucide-react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { PressHighlight } from "@/components/ui/press-highlight";
import { WorkspaceAgentSearchDialog } from "@/screens/workspace/workspace-agent-search";
import { useSessionStore } from "@/stores/session-store";
import type { Theme } from "@/styles/theme";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { sortAgentTabsByRecency } from "@/screens/workspace/workspace-agent-rail-model";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import {
  WorkspaceTabOptionRow,
  WorkspaceTabPresentationResolver,
} from "@/screens/workspace/workspace-tab-presentation";

const ThemedSearch = withUnistyles(Search);
const ThemedPencil = withUnistyles(Pencil);
const ThemedX = withUnistyles(X);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const RENAME_ICON = <ThemedPencil size={16} uniProps={mutedColorMapping} />;
const CLOSE_ICON = <ThemedX size={16} uniProps={mutedColorMapping} />;

export interface WorkspaceAgentRailProps {
  serverId: string;
  workspaceId: string;
  /** Agent tabs only, in the pane's tab order. */
  tabs: readonly WorkspaceTabDescriptor[];
  activeTabId: string | null;
  width: number;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onRenameTab: (tab: WorkspaceTabDescriptor) => void;
}

function AgentRailRow({
  serverId,
  workspaceId,
  tab,
  active,
  onSelectTab,
  onCloseTab,
  onRenameTab,
}: {
  serverId: string;
  workspaceId: string;
  tab: WorkspaceTabDescriptor;
  active: boolean;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onRenameTab: (tab: WorkspaceTabDescriptor) => void;
}): ReactElement {
  const { t } = useTranslation();
  const select = useCallback(() => onSelectTab(tab.tabId), [onSelectTab, tab.tabId]);
  const close = useCallback(() => onCloseTab(tab.tabId), [onCloseTab, tab.tabId]);
  const rename = useCallback(() => onRenameTab(tab), [onRenameTab, tab]);

  return (
    <WorkspaceTabPresentationResolver tab={tab} serverId={serverId} workspaceId={workspaceId}>
      {(presentation) => (
        <ContextMenu>
          <ContextMenuTrigger testID={`workspace-agent-rail-row-${tab.tabId}`}>
            <WorkspaceTabOptionRow
              presentation={presentation}
              selected={false}
              active={active}
              onPress={select}
              onClose={close}
            />
          </ContextMenuTrigger>
          <ContextMenuContent align="start" width={200}>
            <ContextMenuItem
              testID={`workspace-agent-rail-rename-${tab.tabId}`}
              onSelect={rename}
              leading={RENAME_ICON}
            >
              {t("workspace.tabs.menu.rename")}
            </ContextMenuItem>
            <ContextMenuItem
              testID={`workspace-agent-rail-close-${tab.tabId}`}
              onSelect={close}
              leading={CLOSE_ICON}
            >
              {t("workspace.tabs.menu.close")}
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      )}
    </WorkspaceTabPresentationResolver>
  );
}

/**
 * The pane's agent tabs as a vertical rail beside its content. Non-agent tabs stay in the
 * pane's top strip; this rail only ever shows `agent` targets.
 */
export const WorkspaceAgentRail = memo(function WorkspaceAgentRail({
  serverId,
  workspaceId,
  tabs,
  activeTabId,
  width,
  onSelectTab,
  onCloseTab,
  onRenameTab,
}: WorkspaceAgentRailProps): ReactElement {
  const { t } = useTranslation();
  const agents = useSessionStore((state) => state.sessions[serverId]?.agents);
  const agentLastActivity = useSessionStore((state) => state.agentLastActivity);
  const sortedTabs = useMemo(() => {
    const activity = new Map<string, number>();
    for (const tab of tabs) {
      if (tab.target.kind !== "agent") continue;
      const id = tab.target.agentId;
      const time = (agentLastActivity.get(id) ?? agents?.get(id)?.lastActivityAt)?.getTime();
      if (time !== undefined && Number.isFinite(time)) activity.set(id, time);
    }
    return sortAgentTabsByRecency(tabs, activity);
  }, [agentLastActivity, agents, tabs]);
  const [searchOpen, setSearchOpen] = useState(false);
  const openSearch = useCallback(() => setSearchOpen(true), []);
  const closeSearch = useCallback(() => setSearchOpen(false), []);
  const openAgent = useCallback(
    (agentId: string) => navigateToAgent({ serverId, agentId, workspaceId, asTab: true }),
    [serverId, workspaceId],
  );

  return (
    <View style={[styles.rail, { width }]} testID="workspace-agent-rail">
      <View style={styles.header}>
        <Text numberOfLines={1} style={styles.headerLabel}>
          {t("workspace.tabs.agentRail.label")}
        </Text>
        <View style={styles.headerTrailing}>
          <PressHighlight
            accessibilityRole="button"
            accessibilityLabel={t("workspace.tabs.search.open")}
            onPress={openSearch}
            style={styles.searchButton}
            testID="workspace-agent-rail-search"
          >
            <ThemedSearch size={14} uniProps={mutedColorMapping} />
          </PressHighlight>
          <Text style={styles.headerCount}>{tabs.length}</Text>
        </View>
      </View>
      <WorkspaceAgentSearchDialog
        open={searchOpen}
        serverId={serverId}
        workspaceId={workspaceId}
        onOpenAgent={openAgent}
        onClose={closeSearch}
      />
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        testID="workspace-agent-rail-scroll"
      >
        {sortedTabs.map((tab) => (
          <AgentRailRow
            key={tab.key}
            serverId={serverId}
            workspaceId={workspaceId}
            tab={tab}
            active={tab.tabId === activeTabId}
            onSelectTab={onSelectTab}
            onCloseTab={onCloseTab}
            onRenameTab={onRenameTab}
          />
        ))}
      </ScrollView>
    </View>
  );
});

const styles = StyleSheet.create((theme) => ({
  rail: {
    flexShrink: 0,
    minHeight: 0,
    backgroundColor: theme.colors.surface1,
    borderRightWidth: 1,
    borderRightColor: theme.colors.border,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingTop: theme.spacing[2],
    paddingBottom: theme.spacing[1],
  },
  headerLabel: {
    flexShrink: 1,
    fontSize: theme.fontSize.sm,
    fontWeight: "600",
    color: theme.colors.foregroundMuted,
  },
  headerTrailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  searchButton: {
    width: 22,
    height: 22,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.md,
  },
  headerCount: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundExtraMuted,
  },
  scroll: {
    flex: 1,
    minHeight: 0,
  },
  content: {
    paddingBottom: theme.spacing[2],
  },
}));
