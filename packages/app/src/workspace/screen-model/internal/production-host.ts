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
import { getActiveTerminalDefaultColors } from "@/utils/terminal-default-colors";
import {
  closeWorkspacePane,
  closeWorkspaceTab,
  closeWorkspaceTabs,
  reopenClosedWorkspaceTab,
} from "@/workspace-tabs/close";
import { openExplorerSidebarView, toggleExplorerSidebar } from "@/workspace-tabs/explorer-sidebar";
import { revealWorkspaceTab } from "@/workspace-tabs/navigation";
import {
  openPreferredWorkspaceTarget,
  openWorkspaceTargetBeside,
} from "@/workspace-tabs/open-beside";
import type { WorkspaceHostPort } from "./host";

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

const PRODUCTION_TERMINALS: Omit<WorkspaceHostPort["terminals"], "notify"> = {
  async create({ serverId, workspaceId, directory, profile }) {
    const client = getHostRuntimeStore().getClient(serverId);
    if (!client) {
      throw new Error(i18n.t("workspace.terminal.hostDisconnected"));
    }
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
};

export function createWorkspaceHostPort(input: {
  onUserAction: () => void;
  reportCopy: WorkspaceHostPort["reportCopy"];
  reportTerminal: WorkspaceHostPort["terminals"]["notify"];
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
        const sessionId = agent?.runtimeInfo?.sessionId ?? agent?.persistence?.sessionId ?? null;
        return agent && sessionId ? { provider: agent.provider, sessionId } : null;
      },
    },
    terminals: { ...PRODUCTION_TERMINALS, notify: input.reportTerminal },
    browsers: { isSupported: getIsElectron, create: createBrowser },
    explorer: { toggle: toggleExplorerSidebar, openView: openExplorerSidebarView },
    openTarget: { preferred: openPreferredWorkspaceTarget, beside: openWorkspaceTargetBeside },
  };
}
