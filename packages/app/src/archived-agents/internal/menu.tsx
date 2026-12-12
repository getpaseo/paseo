import { useCallback, useMemo, type ReactElement } from "react";
import { Text } from "react-native";
import { useTranslation } from "react-i18next";
import ArchiveRestore from "lucide-react-native/icons/archive-restore";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  DropdownMenuHint,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSubTrigger,
  type MenuPageDefinition,
} from "@/components/ui/dropdown-menu";
import { useProviderIcon } from "@/components/provider-icons";
import { getCommandCenterIcon } from "@/command-center/icon";
import { COMMAND_CENTER_ARCHIVED_AGENTS_SUBLIST_ID } from "@/command-center/sublist";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { formatCompactTimeAgo } from "@/utils/time";
import type { ArchivedAgent } from "./fetch";
import { openArchivedAgent } from "./open";
import {
  useArchivedAgents,
  useCanListArchivedAgents,
  type WorkspaceRef,
} from "./use-archived-agents";

/** How many of the latest archived agents the menu lists before Show all. */
export const ARCHIVED_AGENTS_MENU_LIMIT = 5;
const PAGE_ID = "archived-agents";
const ThemedArchiveRestore = withUnistyles(ArchiveRestore);
const TRIGGER_ICON = (
  <ThemedArchiveRestore size={16} uniProps={(theme) => ({ color: theme.colors.foregroundMuted })} />
);

/** Opens Command Center on the open workspace's archived agents. */
export function showAllArchivedAgents(): void {
  useKeyboardShortcutsStore
    .getState()
    .setCommandCenterOpen(true, { sublistId: COMMAND_CENTER_ARCHIVED_AGENTS_SUBLIST_ID });
}

function ArchivedAgentRow({ agent }: { agent: ArchivedAgent }) {
  const { t } = useTranslation();
  const open = useCallback(() => openArchivedAgent(agent), [agent]);
  const Icon = getCommandCenterIcon(useProviderIcon(agent.provider, agent.serverId));
  const leading = useMemo(() => <Icon size={16} />, [Icon]);
  const trailing = useMemo(
    () => (
      <Text style={styles.time} numberOfLines={1}>
        {formatCompactTimeAgo(agent.archivedAt)}
      </Text>
    ),
    [agent.archivedAt],
  );
  return (
    <DropdownMenuItem
      testID={`archived-agents-menu-agent-${agent.id}`}
      leading={leading}
      trailing={trailing}
      onSelect={open}
    >
      {agent.title || t("agentList.fallbackTitle")}
    </DropdownMenuItem>
  );
}

function ArchivedAgentsPage({ serverId, workspaceId }: WorkspaceRef) {
  const { t } = useTranslation();
  const workspace = useMemo(() => ({ serverId, workspaceId }), [serverId, workspaceId]);
  const list = useArchivedAgents({
    workspace,
    query: "",
    pageSize: ARCHIVED_AGENTS_MENU_LIMIT,
    enabled: true,
  });
  if (list.error) {
    return (
      <DropdownMenuHint testID="archived-agents-menu-error">
        {t("archivedAgents.loadFailed", { message: list.error })}
      </DropdownMenuHint>
    );
  }
  if (list.agents.length === 0) {
    return (
      <DropdownMenuHint testID="archived-agents-menu-empty">
        {list.pending ? t("archivedAgents.loading") : t("archivedAgents.empty")}
      </DropdownMenuHint>
    );
  }
  return (
    <>
      {list.agents.map((agent) => (
        <ArchivedAgentRow key={agent.id} agent={agent} />
      ))}
      <DropdownMenuSeparator />
      <DropdownMenuItem testID="archived-agents-menu-show-all" onSelect={showAllArchivedAgents}>
        {t("archivedAgents.showAll")}
      </DropdownMenuItem>
    </>
  );
}

export interface ArchivedAgentsMenu {
  /** The root row that leads to the page. Null when the host cannot list archived agents. */
  trigger: ReactElement | null;
  pages: MenuPageDefinition[];
}

/**
 * The workspace's archived agents as a page of a header menu: a row on the root, and a page with
 * the latest few and Show all. The page reads the host each time it opens.
 */
export function useArchivedAgentsMenu(workspace: WorkspaceRef | null): ArchivedAgentsMenu {
  const { t } = useTranslation();
  const supported = useCanListArchivedAgents(workspace?.serverId ?? null);
  const serverId = workspace?.serverId ?? null;
  const workspaceId = workspace?.workspaceId ?? null;
  return useMemo(() => {
    if (!supported || !serverId || !workspaceId) return { trigger: null, pages: [] };
    const title = t("archivedAgents.title");
    return {
      trigger: (
        <DropdownMenuSubTrigger
          id={PAGE_ID}
          leading={TRIGGER_ICON}
          testID="workspace-header-archived-agents"
        >
          {title}
        </DropdownMenuSubTrigger>
      ),
      pages: [
        {
          id: PAGE_ID,
          title,
          content: <ArchivedAgentsPage serverId={serverId} workspaceId={workspaceId} />,
        },
      ],
    };
  }, [serverId, supported, t, workspaceId]);
}

const styles = StyleSheet.create((theme) => ({
  time: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
}));
