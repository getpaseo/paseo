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
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { describeCompactTimeAgo } from "@/utils/time";
import { ARCHIVED_AGENTS_PREVIEW_LIMIT } from "../limits";
import type { ArchivedAgent } from "./fetch";
import { useLatestArchivedAgents } from "./head";
import { openArchivedAgent } from "./open";
import { useCanListArchivedAgents, type WorkspaceRef } from "./use-archived-agents";

const PAGE_ID = "archived-agents";
const ThemedArchiveRestore = withUnistyles(ArchiveRestore);
const TRIGGER_ICON = (
  <ThemedArchiveRestore size={16} uniProps={(theme) => ({ color: theme.colors.foregroundMuted })} />
);

/** Opens Command Center on the unified Archived tab, already listing every archived agent. */
export function showAllArchivedAgents(): void {
  useKeyboardShortcutsStore
    .getState()
    .setCommandCenterOpen(true, { tab: "archived", archivedAgentsExpanded: true });
}

function ArchivedAgentRow({ agent }: { agent: ArchivedAgent }) {
  const { t, i18n } = useTranslation();
  const language = i18n.resolvedLanguage;
  const open = useCallback(() => openArchivedAgent(agent), [agent]);
  const Icon = getCommandCenterIcon(useProviderIcon(agent.provider, agent.serverId));
  const leading = useMemo(() => <Icon size={16} />, [Icon]);
  const trailing = useMemo(
    () => (
      <Text style={styles.time} numberOfLines={1}>
        {describeCompactTimeAgo(agent.archivedAt, new Date(), t, language).label}
      </Text>
    ),
    [agent.archivedAt, language, t],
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
  const list = useLatestArchivedAgents(workspace, ARCHIVED_AGENTS_PREVIEW_LIMIT);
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
 * the latest few and Show all. The page reads the workspace's synced head.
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
