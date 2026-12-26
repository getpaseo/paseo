import * as Clipboard from "expo-clipboard";
import { resolveTerminalProfileLaunch } from "@getpaseo/protocol/terminal-profiles";
import { getIsElectron } from "@/constants/platform";
import { createWorkspaceBrowser, getBrowserRecord } from "@/desktop/browser/store";
import { queryClient } from "@/data/query-client";
import { i18n } from "@/i18n/i18next";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import {
  buildTerminalsQueryKey,
  upsertCreatedTerminalPayload,
  type ListTerminalsPayload,
} from "@/screens/workspace/terminals/state";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { killTerminal } from "@/terminal/kill-terminal";
import { getActiveTerminalDefaultColors } from "@/utils/terminal-default-colors";
import { resolveProviderResumeSessionId } from "@/utils/provider-command-templates";
import {
  closeWorkspacePane,
  closeWorkspaceTab,
  closeWorkspaceTabs,
  reopenClosedWorkspaceTab,
} from "@/workspace-tabs/close";
import { openExplorerSidebarView, toggleExplorerSidebar } from "@/workspace-tabs/explorer-sidebar";
import { revealWorkspaceTab } from "@/workspace-tabs/navigation";
import {
  openPreferredWorkspacePreview,
  openPreferredWorkspaceTarget,
  openWorkspaceTargetBeside,
} from "@/workspace-tabs/open-beside";
import type { WorkspaceHostPort, WorkspaceTerminalListTarget } from "./host";

const PRODUCTION_TAB_CLOSE_HOST = {
  closeTab: closeWorkspaceTab,
  closeTabs: closeWorkspaceTabs,
  closePane: closeWorkspacePane,
  reopenClosedTab: reopenClosedWorkspaceTab,
};

function scheduleAnimationFrame(callback: () => void): () => void {
  const handle = requestAnimationFrame(callback);
  return () => {
    cancelAnimationFrame(handle);
  };
}

function createBrowser(input?: { url?: string; sourceBrowserId?: string }): string {
  const sourceRecord = input?.sourceBrowserId ? getBrowserRecord(input.sourceBrowserId) : null;
  const { browserId } = createWorkspaceBrowser({
    ...(input?.url !== undefined ? { initialUrl: input.url } : {}),
    ...(sourceRecord?.profileSlug ? { profileSlug: sourceRecord.profileSlug } : {}),
    ...(sourceRecord?.routingMode ? { routingMode: sourceRecord.routingMode } : {}),
  });
  return browserId;
}

function refreshTerminalList({
  serverId,
  workspaceId,
  directory,
}: WorkspaceTerminalListTarget): void {
  void queryClient.invalidateQueries({
    queryKey: buildTerminalsQueryKey(serverId, directory, workspaceId),
  });
}

/** The host's client. A caller names the copy its users see when the host has none. */
function requireClient(
  serverId: string,
  unavailable: "common.errors.daemonClientUnavailable" | "workspace.terminal.hostDisconnected",
) {
  const client = getHostRuntimeStore().getClient(serverId);
  if (!client) {
    throw new Error(i18n.t(unavailable));
  }
  return client;
}

const PRODUCTION_SCRIPTS: Omit<WorkspaceHostPort["scripts"], "notifyFailure"> = {
  async start({ serverId, workspaceId, scriptName }) {
    const result = await requireClient(
      serverId,
      "common.errors.daemonClientUnavailable",
    ).startWorkspaceScript(workspaceId, scriptName);
    if (result.error) {
      throw new Error(result.error);
    }
    return { terminalId: result.terminalId ?? null };
  },
  async stop({ serverId, scriptName, terminalId }) {
    const client = requireClient(serverId, "common.errors.daemonClientUnavailable");
    if (!terminalId || !(await client.killTerminal(terminalId)).success) {
      throw new Error(i18n.t("workspace.scripts.states.stopFailed", { scriptName }));
    }
  },
  async openTunnel({ serverId, workspaceId, scriptName, providerId }) {
    const result = await requireClient(
      serverId,
      "common.errors.daemonClientUnavailable",
    ).openWorkspaceScriptTunnel({
      workspaceId,
      scriptName,
      providerId,
    });
    if (result.error) {
      throw new Error(result.error);
    }
  },
  async closeTunnel({ serverId, workspaceId, scriptName }) {
    const result = await requireClient(
      serverId,
      "common.errors.daemonClientUnavailable",
    ).closeWorkspaceScriptTunnel({
      workspaceId,
      scriptName,
    });
    if (result.error) {
      throw new Error(result.error);
    }
  },
  refreshTerminals: refreshTerminalList,
};

const PRODUCTION_TERMINALS: Omit<WorkspaceHostPort["terminals"], "notify"> = {
  async create({ serverId, workspaceId, directory, profile }) {
    const client = requireClient(serverId, "workspace.terminal.hostDisconnected");
    const launch = profile ? resolveTerminalProfileLaunch(profile, "") : undefined;
    const defaultColors = getActiveTerminalDefaultColors();
    const payload = launch
      ? await client.createTerminal(directory, launch.name, undefined, {
          command: launch.command,
          args: launch.args,
          workspaceId,
          defaultColors,
        })
      : await client.createTerminal(directory, undefined, undefined, {
          workspaceId,
          defaultColors,
        });
    // The daemon reports a failed spawn (e.g. a profile command that isn't installed) via
    // payload.error with a null terminal. Surface it instead of treating the create as a no-op.
    if (!payload.terminal && payload.error) {
      throw new Error(payload.error);
    }
    return payload.terminal;
  },
  cacheCreated({ serverId, workspaceId, directory, terminal }) {
    const queryKey = buildTerminalsQueryKey(serverId, directory, workspaceId);
    queryClient.setQueryData<ListTerminalsPayload>(queryKey, (current) =>
      upsertCreatedTerminalPayload({ current, terminal, workspaceDirectory: directory }),
    );
    void queryClient.invalidateQueries({ queryKey });
  },
  async kill({ serverId, terminalId }) {
    const client = requireClient(serverId, "workspace.terminal.hostDisconnected");
    await killTerminal(client, terminalId);
  },
};

const PRODUCTION_RENAMES: WorkspaceHostPort["renames"] = {
  currentTitle({ serverId, workspaceId, directory, subject }) {
    if (subject.kind === "terminal") {
      const payload = queryClient.getQueryData<ListTerminalsPayload>(
        buildTerminalsQueryKey(serverId, directory, workspaceId),
      );
      const terminal = payload?.terminals.find((entry) => entry.id === subject.terminalId);
      return terminal?.title ?? terminal?.name ?? "";
    }
    const agent = useSessionStore.getState().sessions[serverId]?.agents?.get(subject.agentId);
    return agent?.title ?? "";
  },
  async rename({ serverId, workspaceId, directory, subject, title }) {
    const client = requireClient(serverId, "workspace.terminal.hostDisconnected");
    if (subject.kind === "terminal") {
      const result = await client.renameTerminal({ terminalId: subject.terminalId, title });
      if (!result.success) {
        throw new Error(result.error ?? "Failed to rename terminal");
      }
      refreshTerminalList({ serverId, workspaceId, directory });
      return;
    }
    await client.updateAgent(subject.agentId, { name: title });
    void queryClient.invalidateQueries({ queryKey: ["sidebarAgentsList", serverId] });
    void queryClient.invalidateQueries({ queryKey: ["allAgents", serverId] });
  },
};

export function createWorkspaceHostPort(input: {
  onUserAction: () => void;
  reportCopy: WorkspaceHostPort["reportCopy"];
  reportTerminal: WorkspaceHostPort["terminals"]["notify"];
  reportScriptFailure: WorkspaceHostPort["scripts"]["notifyFailure"];
}): WorkspaceHostPort {
  return {
    layout: useWorkspaceLayoutStore,
    revealTab: revealWorkspaceTab,
    tabs: PRODUCTION_TAB_CLOSE_HOST,
    onUserAction: input.onUserAction,
    scheduleNextFrame: scheduleAnimationFrame,
    reportCopy: input.reportCopy,
    clipboard: { copy: (text) => Clipboard.setStringAsync(text).then(() => undefined) },
    agents: {
      resumeSource(serverId, agentId) {
        const agent = useSessionStore.getState().sessions[serverId]?.agents?.get(agentId) ?? null;
        const sessionId = agent ? resolveProviderResumeSessionId(agent) : null;
        return agent && sessionId
          ? {
              provider: agent.provider,
              sessionId,
              pluginPersistence: agent.persistence?.metadata?.pluginProviderPersistence,
            }
          : null;
      },
    },
    terminals: { ...PRODUCTION_TERMINALS, notify: input.reportTerminal },
    scripts: { ...PRODUCTION_SCRIPTS, notifyFailure: input.reportScriptFailure },
    renames: PRODUCTION_RENAMES,
    browsers: { isSupported: getIsElectron, create: createBrowser },
    explorer: { toggle: toggleExplorerSidebar, openView: openExplorerSidebarView },
    openTarget: {
      preferred: openPreferredWorkspaceTarget,
      beside: openWorkspaceTargetBeside,
      preview: openPreferredWorkspacePreview,
    },
  };
}
