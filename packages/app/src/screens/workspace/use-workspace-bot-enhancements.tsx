import { useCallback, useEffect, useRef, useState } from "react";
import { useAgentProfiles, type AgentProfile } from "@/agent-profiles";
import { BotHandoffModal } from "@/agent-profiles/settings/bot-handoff-modal";
import { useHostFeature } from "@/runtime/host-features";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import type { WorkspaceDerivedTab } from "./workspace-pane-state";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import { openWorkspaceTargetBeside } from "@/workspace-tabs/open-beside";
import { resolveBotCompanionPanelAction } from "@/workspace-tabs/bot-companion-panel";

interface WorkspaceAgentTarget {
  agentId: string;
}

interface WorkspaceBotEnhancementsInput {
  activeTab: WorkspaceDerivedTab | null;
  createBrowserTab: (input?: { paneId?: string }) => void;
  createTerminal: (input: { destination: { kind: "open"; paneId?: string } }) => void;
  hasHydratedLayout: boolean;
  isRouteFocused: boolean;
  openTargets: readonly WorkspaceTabTarget[];
  serverId: string;
  workspaceId: string;
  workspaceKey: string | null;
}

function useActiveBotId(serverId: string, target: WorkspaceAgentTarget | null) {
  return useSessionStore((state) => {
    if (!target) return null;
    const value =
      state.sessions[serverId]?.agents.get(target.agentId)?.metadata?.agentProfileId ??
      state.sessions[serverId]?.agentDetails.get(target.agentId)?.metadata?.agentProfileId;
    return typeof value === "string" ? value : null;
  });
}

function useCompanionPanel(input: WorkspaceBotEnhancementsInput, bot: AgentProfile | null) {
  const openedRef = useRef<Set<string>>(new Set());
  const layoutMode = useWorkspaceLayoutStore((state) => state.layoutMode);
  const ensureSidePane = useWorkspaceLayoutStore((state) => state.ensureSidePane);
  const target = input.activeTab?.descriptor.target;
  const activeAgentTarget = target?.kind === "agent" ? target : null;
  const {
    createBrowserTab,
    createTerminal,
    hasHydratedLayout,
    isRouteFocused,
    openTargets,
    workspaceKey,
  } = input;

  useEffect(() => {
    if (!workspaceKey || !bot || !activeAgentTarget || !isRouteFocused || !hasHydratedLayout) {
      return;
    }
    const sessionKey = `${workspaceKey}:${bot.id}:${activeAgentTarget.agentId}`;
    const action = resolveBotCompanionPanelAction({
      workspaceKey: sessionKey,
      panel: bot.defaultPanel,
      layoutMode,
      openTargets,
      openedWorkspaceKeys: openedRef.current,
    });
    if (!action) return;
    openedRef.current.add(sessionKey);
    if (action.type === "unsupported") return;
    const sidePaneId = ensureSidePane(workspaceKey, { focus: false });
    if (action.type === "open-target") {
      openWorkspaceTargetBeside({ workspaceKey, target: action.target });
      return;
    }
    if (action.type === "create-browser") {
      createBrowserTab({ paneId: sidePaneId ?? undefined });
      return;
    }
    createTerminal({
      destination: sidePaneId ? { kind: "open", paneId: sidePaneId } : { kind: "open" },
    });
  }, [
    activeAgentTarget,
    bot,
    createBrowserTab,
    createTerminal,
    ensureSidePane,
    hasHydratedLayout,
    isRouteFocused,
    layoutMode,
    openTargets,
    workspaceKey,
  ]);
}

export function useWorkspaceBotEnhancements(input: WorkspaceBotEnhancementsInput) {
  const target = input.activeTab?.descriptor.target;
  const activeAgentTarget = target?.kind === "agent" ? target : null;
  const supportsBotEnhancements = useHostFeature(input.serverId, "botEnhancements");
  const { profiles } = useAgentProfiles(supportsBotEnhancements ? input.serverId : null);
  const activeBotId = useActiveBotId(input.serverId, activeAgentTarget);
  const activeBot = profiles?.find((profile) => profile.id === activeBotId) ?? null;
  const [handoffOpen, setHandoffOpen] = useState(false);
  const openHandoff = useCallback(() => setHandoffOpen(true), []);
  const closeHandoff = useCallback(() => setHandoffOpen(false), []);
  useCompanionPanel(input, activeBot);

  const handoffModal =
    activeAgentTarget && supportsBotEnhancements ? (
      <BotHandoffModal
        serverId={input.serverId}
        visible={input.isRouteFocused && handoffOpen}
        sourceAgentId={activeAgentTarget.agentId}
        sourceWorkspaceId={input.workspaceId}
        sourceBotId={activeBotId ?? undefined}
        bots={profiles ?? []}
        onClose={closeHandoff}
      />
    ) : null;

  return {
    canHandoff: activeAgentTarget !== null && supportsBotEnhancements,
    handoffModal,
    openHandoff,
  };
}
