import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { i18n } from "@/i18n/i18next";

export interface BulkClosableTabGroups {
  archiveAgentTabs: Array<{ tabId: string; agentId: string }>;
  layoutOnlyAgentTabs: Array<{ tabId: string; agentId: string }>;
  terminalTabs: Array<{ tabId: string; terminalId: string }>;
  otherTabs: Array<{ tabId: string; target: WorkspaceTabDescriptor["target"] }>;
}

export interface BulkCloseConfirmationLabels {
  all: (input: { agents: number; terminals: number; tabs: number }) => string;
  agentsAndTerminals: (input: { agents: number; terminals: number }) => string;
  terminalsAndTabs: (input: { terminals: number; tabs: number }) => string;
  agentsAndTabs: (input: { agents: number; tabs: number }) => string;
  terminals: (input: { terminals: number }) => string;
  tabs: (input: { tabs: number }) => string;
  agents: (input: { agents: number }) => string;
}

export const DEFAULT_BULK_CLOSE_CONFIRMATION_LABELS: BulkCloseConfirmationLabels = {
  all: ({ agents, terminals, tabs }) =>
    `This archives ${agents} agent(s) and closes ${terminals} terminal(s) and ${tabs} tab(s). Running agents stop and queued messages are lost, even if you undo the archive. Processes in those terminals stop immediately.`,
  agentsAndTerminals: ({ agents, terminals }) =>
    `This archives ${agents} agent(s) and closes ${terminals} terminal(s). Running agents stop and queued messages are lost, even if you undo the archive. Processes in those terminals stop immediately.`,
  terminalsAndTabs: ({ terminals, tabs }) =>
    `This will close ${terminals} terminal(s) and close ${tabs} tab(s). Any running process in a closed terminal will be stopped immediately.`,
  agentsAndTabs: ({ agents, tabs }) =>
    `This archives ${agents} agent(s) and closes ${tabs} tab(s). Running agents stop and queued messages are lost, even if you undo the archive.`,
  terminals: ({ terminals }) =>
    `This will close ${terminals} terminal(s). Any running process in a closed terminal will be stopped immediately.`,
  tabs: ({ tabs }) => `This will close ${tabs} tab(s).`,
  agents: ({ agents }) =>
    `This archives ${agents} agent(s). Running agents stop and queued messages are lost, even if you undo the archive.`,
};

interface CloseBulkWorkspaceTabsInput {
  client: Pick<DaemonClient, "closeItems"> | null;
  groups: BulkClosableTabGroups;
  closeLayoutTabs: (
    targets: ReadonlyArray<{ tabId: string; target: WorkspaceTabDescriptor["target"] }>,
  ) => void;
  archiveAgentBatch: (agentIds: readonly string[]) => void;
  logLabel: string;
  warn?: (message: string, payload: object) => void;
}

export function classifyBulkClosableTabs(
  tabs: WorkspaceTabDescriptor[],
  resolveAgentCloseKind: (agentId: string) => "archive" | "layout-only" = () => "archive",
): BulkClosableTabGroups {
  const groups: BulkClosableTabGroups = {
    archiveAgentTabs: [],
    layoutOnlyAgentTabs: [],
    terminalTabs: [],
    otherTabs: [],
  };

  for (const tab of tabs) {
    if (tab.target.kind === "agent") {
      const agentTab = { tabId: tab.tabId, agentId: tab.target.agentId };
      if (resolveAgentCloseKind(tab.target.agentId) === "layout-only") {
        groups.layoutOnlyAgentTabs.push(agentTab);
      } else {
        groups.archiveAgentTabs.push(agentTab);
      }
      continue;
    }
    if (tab.target.kind === "terminal") {
      groups.terminalTabs.push({ tabId: tab.tabId, terminalId: tab.target.terminalId });
      continue;
    }
    groups.otherTabs.push({ tabId: tab.tabId, target: tab.target });
  }

  return groups;
}

export function buildBulkCloseConfirmationMessage(
  input: BulkClosableTabGroups,
  labels: BulkCloseConfirmationLabels = DEFAULT_BULK_CLOSE_CONFIRMATION_LABELS,
): string {
  const { archiveAgentTabs, layoutOnlyAgentTabs, terminalTabs, otherTabs } = input;
  const tabCount = layoutOnlyAgentTabs.length + otherTabs.length;
  if (archiveAgentTabs.length > 0 && terminalTabs.length > 0 && tabCount > 0) {
    return labels.all({
      agents: archiveAgentTabs.length,
      terminals: terminalTabs.length,
      tabs: tabCount,
    });
  }
  if (archiveAgentTabs.length > 0 && terminalTabs.length > 0) {
    return labels.agentsAndTerminals({
      agents: archiveAgentTabs.length,
      terminals: terminalTabs.length,
    });
  }
  if (terminalTabs.length > 0 && tabCount > 0) {
    return labels.terminalsAndTabs({
      terminals: terminalTabs.length,
      tabs: tabCount,
    });
  }
  if (archiveAgentTabs.length > 0 && tabCount > 0) {
    return labels.agentsAndTabs({
      agents: archiveAgentTabs.length,
      tabs: tabCount,
    });
  }
  if (terminalTabs.length > 0) {
    return labels.terminals({ terminals: terminalTabs.length });
  }
  if (tabCount > 0) {
    return labels.tabs({ tabs: tabCount });
  }
  return labels.agents({ agents: archiveAgentTabs.length });
}

export function closeBulkWorkspaceTabs(input: CloseBulkWorkspaceTabsInput): void {
  const { client, groups, closeLayoutTabs, archiveAgentBatch, logLabel, warn } = input;
  const agentIds = groups.archiveAgentTabs.map((tab) => tab.agentId);
  const terminalIds = groups.terminalTabs.map((tab) => tab.terminalId);

  const targetsToClose: Array<{ tabId: string; target: WorkspaceTabDescriptor["target"] }> = [
    ...groups.layoutOnlyAgentTabs.map(({ tabId, agentId }) => ({
      tabId,
      target: { kind: "agent", agentId } as const,
    })),
    ...groups.archiveAgentTabs.map(({ tabId, agentId }) => ({
      tabId,
      target: { kind: "agent", agentId } as const,
    })),
    ...groups.terminalTabs.map(({ tabId, terminalId }) => ({
      tabId,
      target: { kind: "terminal", terminalId } as const,
    })),
    ...groups.otherTabs,
  ];

  // Remove all tabs in one atomic layout commit before dispatching background lifecycle RPCs.
  closeLayoutTabs(targetsToClose);

  if (agentIds.length > 0) {
    archiveAgentBatch(agentIds);
  }

  if (terminalIds.length > 0 && client) {
    void client.closeItems({ agentIds: [], terminalIds }).catch((error) => {
      warn?.(`[workspaceTabClose] Failed to bulk close tabs ${logLabel}`, { error });
    });
  } else if (terminalIds.length > 0) {
    warn?.(`[workspaceTabClose] Failed to bulk close tabs ${logLabel}`, {
      error: new Error(i18n.t("common.errors.daemonClientUnavailable")),
    });
  }
}
