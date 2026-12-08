import { useMemo } from "react";
import ArchiveRestore from "lucide-react-native/icons/archive-restore";
import { useTranslation } from "react-i18next";
import { useProviderIcons } from "@/components/provider-icons";
import type { CommandCenterContribution } from "@/command-center/contributions";
import { getCommandCenterIcon } from "@/command-center/icon";
import type { CommandCenterContributionResult } from "@/command-center/results";
import { COMMAND_CENTER_ARCHIVED_AGENTS_SUBLIST_ID } from "@/command-center/sublist";
import { clearCommandCenterFocusRestoreElement } from "@/utils/command-center-focus-restore";
import { formatCompactTimeAgo } from "@/utils/time";
import { openArchivedAgent } from "./open";
import { useArchivedAgents, type WorkspaceRef } from "./use-archived-agents";

/** One page of the Command Center list. Reaching its end asks the host for the next. */
const ARCHIVED_AGENTS_PAGE_SIZE = 50;
const NO_RESULTS: CommandCenterContributionResult[] = [];
const ARCHIVED_AGENTS_ICON = getCommandCenterIcon(ArchiveRestore);

export interface ArchivedAgentsCommandCenterList {
  /** Latest archive first, as the host matched them. */
  results: readonly CommandCenterContributionResult[];
  pending: boolean;
  error: string | null;
  loadMore(): void;
}

/** The Command Center action that opens the archived agents list of the open workspace. */
export function buildArchivedAgentsContribution(input: {
  sectionTitle: string;
  title: string;
  placeholder: string;
}): CommandCenterContribution {
  return {
    id: "archived-agents",
    group: "workspace",
    groupRank: -1,
    rank: 0.6,
    keywords: ["archived", "closed", "agents", "history", "sessions", "reopen"],
    visibility: "always",
    presentation: {
      kind: "action",
      title: input.title,
      sectionTitle: input.sectionTitle,
      icon: ARCHIVED_AGENTS_ICON,
      testId: "command-center-archived-agents",
    },
    sublist: {
      kind: "archived-agents",
      id: COMMAND_CENTER_ARCHIVED_AGENTS_SUBLIST_ID,
      title: input.title,
      placeholder: input.placeholder,
    },
  };
}

/** The open workspace's archived agents as Command Center rows, searched on its host. */
export function useArchivedAgentsCommandCenterList(input: {
  workspace: WorkspaceRef | null;
  query: string;
  enabled: boolean;
}): ArchivedAgentsCommandCenterList {
  const { t } = useTranslation();
  const list = useArchivedAgents({
    workspace: input.workspace,
    query: input.query,
    pageSize: ARCHIVED_AGENTS_PAGE_SIZE,
    enabled: input.enabled,
  });
  const getProviderIcon = useProviderIcons(input.workspace?.serverId ?? null);
  const fallbackTitle = t("agentList.fallbackTitle");
  const results = useMemo(() => {
    if (list.agents.length === 0) return NO_RESULTS;
    const now = new Date();
    return list.agents.map<CommandCenterContributionResult>((agent, index) => {
      const run = () => {
        clearCommandCenterFocusRestoreElement();
        openArchivedAgent(agent);
      };
      return {
        kind: "contribution",
        id: `archived-agent:${agent.serverId}:${agent.id}`,
        run,
        contribution: {
          id: `archived-agent:${agent.id}`,
          group: "archived-agents",
          groupRank: 0,
          rank: index,
          keywords: [],
          visibility: "always",
          presentation: {
            kind: "action",
            title: agent.title || fallbackTitle,
            value: formatCompactTimeAgo(agent.archivedAt, now),
            icon: getCommandCenterIcon(getProviderIcon(agent.provider)),
            testId: `command-center-archived-agent-${agent.id}`,
          },
          run,
        },
      };
    });
  }, [fallbackTitle, getProviderIcon, list.agents]);
  return { results, pending: list.pending, error: list.error, loadMore: list.loadMore };
}
