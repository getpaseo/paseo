import type { ListTerminalsResponse } from "@getpaseo/protocol/messages";
import { queryClient } from "@/data/query-client";
import { useBrowserStore } from "@/desktop/browser/store";
import type { CheckoutPrStatusPayload } from "@/git/pr-status";
import { formatPrTabLabel } from "@/git/pull-request-panel/tab-label";
import { checkoutPrStatusQueryKey } from "@/git/query-keys";
import { i18n } from "@/i18n/i18next";
import {
  browserTabLabel,
  commitDiffTabLabel,
  draftTabLabel,
  fileTabLabel,
  providerSubagentTabLabel,
  resolveAgentLabel,
  terminalTabLabel,
} from "@/panels/tab-labels";
import { pluginExecutionApprovals } from "@/plugins/execution-approval";
import { pluginRegistry } from "@/plugins/registry";
import { resolvePluginWorkspacePanel } from "@/plugins/workspace-panels/resolution";
import { buildTerminalsQueryKey } from "@/screens/workspace/terminals/state";
import { useCreateFlowStore } from "@/stores/create-flow-store";
import { useSessionStore } from "@/stores/session-store";
import { selectWorkspaceDirectory } from "@/stores/session-store-hooks/selectors";
import { providerSubagentKey, useProviderSubagentStore } from "@/subagents/provider-store";
import type { PluginWorkspaceTabTarget, WorkspaceTabTarget } from "@/workspace-tabs/model";

interface TabTitleInput {
  serverId: string;
  workspaceId: string;
  target: WorkspaceTabTarget;
}

/**
 * What a tab is called, from what the client already holds. Reads only: a terminal or pull
 * request nobody has loaded yet keeps its generic name.
 */
export function readTabTitle({ serverId, workspaceId, target }: TabTitleInput): string {
  switch (target.kind) {
    case "new_tab":
      return i18n.t("workspace.tabs.actions.newTab");
    case "draft":
      return readDraftTitle(serverId, target.draftId);
    case "agent":
      return readAgentTitle(serverId, target.agentId);
    case "provider_subagent":
      return providerSubagentTabLabel(
        useProviderSubagentStore
          .getState()
          .descriptors.get(providerSubagentKey(serverId, target.parentAgentId, target.subagentId)),
      );
    case "terminal":
      return readTerminalTitle(serverId, workspaceId, target.terminalId);
    case "browser": {
      const browser = useBrowserStore.getState().browsersById[target.browserId];
      return browserTabLabel({
        title: browser?.title ?? "",
        url: browser?.url ?? "https://example.com",
      });
    }
    case "changes_tree":
      return i18n.t("panels.diff.changesLabel");
    case "files":
      return i18n.t("panels.files.label");
    case "pull_request":
      return readPullRequestTitle(serverId, workspaceId);
    case "file":
      return fileTabLabel(target.path);
    case "working_diff":
      return i18n.t("panels.diff.diffLabel");
    case "plugin":
      return readPluginPanelTitle(serverId, target);
    case "setup":
      return i18n.t("workspace.setup.descriptor.label");
    case "commit_diff":
      return commitDiffTabLabel(target.sha);
  }
}

/** Calls back whenever a title may read differently. */
export function subscribeTabTitles(listener: () => void): () => void {
  i18n.on("languageChanged", listener);
  const releases = [
    useSessionStore.subscribe(listener),
    useCreateFlowStore.subscribe(listener),
    useProviderSubagentStore.subscribe(listener),
    useBrowserStore.subscribe(listener),
    queryClient.getQueryCache().subscribe(listener),
    pluginRegistry.subscribe(listener),
    pluginExecutionApprovals.subscribe(listener),
    () => {
      i18n.off("languageChanged", listener);
    },
  ];
  return () => {
    for (const release of releases) release();
  };
}

function readDraftTitle(serverId: string, draftId: string): string {
  const pending = useCreateFlowStore.getState().pendingByDraftId[draftId];
  return draftTabLabel({
    isCreating: pending?.serverId === serverId && pending.lifecycle === "active",
    pendingPrompt: pending?.text,
    newAgentLabel: i18n.t("panels.draft.newAgent"),
  });
}

function readAgentTitle(serverId: string, agentId: string): string {
  const session = useSessionStore.getState().sessions[serverId];
  const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
  return resolveAgentLabel(agent?.title) ?? "";
}

function readTerminalTitle(serverId: string, workspaceId: string, terminalId: string): string {
  const directory = selectWorkspaceDirectory(useSessionStore.getState(), serverId, workspaceId);
  const list = queryClient.getQueryData<ListTerminalsResponse["payload"]>(
    buildTerminalsQueryKey(serverId, directory, workspaceId),
  );
  return terminalTabLabel(
    list?.terminals.find((terminal) => terminal.id === terminalId),
    i18n.t("workspace.tabs.fallback.terminal"),
  );
}

function readPullRequestTitle(serverId: string, workspaceId: string): string {
  const directory = selectWorkspaceDirectory(useSessionStore.getState(), serverId, workspaceId);
  const payload = queryClient.getQueryData<CheckoutPrStatusPayload>(
    checkoutPrStatusQueryKey(serverId, directory ?? ""),
  );
  const prNumber = payload?.status?.number ?? null;
  return prNumber === null ? i18n.t("panels.pullRequest.label") : formatPrTabLabel(prNumber);
}

function readPluginPanelTitle(serverId: string, target: PluginWorkspaceTabTarget): string {
  if (pluginExecutionApprovals.getEffectiveDecision(serverId, target.pluginId) === "declined") {
    return i18n.t("settings.plugins.clientExecution.blockedTitle");
  }
  const plugin =
    pluginRegistry
      .getSnapshot()
      .find((candidate) => candidate.serverId === serverId && candidate.id === target.pluginId) ??
    null;
  const panel = resolvePluginWorkspacePanel(plugin, target);
  if (!plugin || !panel) return "Plugin unavailable";
  return plugin.i18n.resolve(panel.title, plugin.locale);
}
