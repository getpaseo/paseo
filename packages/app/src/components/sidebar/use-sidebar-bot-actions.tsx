import { useCallback, useState } from "react";
import { router } from "expo-router";
import { type AgentProfile } from "@/agent-profiles";
import type { UseAgentProfilesResult } from "@/agent-profiles/internal/use-agent-profiles";
import { BotHandoffModal } from "@/agent-profiles/settings/bot-handoff-modal";
import { BotImportModal } from "@/agent-profiles/settings/bot-import-modal";
import { BotMemoryModal } from "@/agent-profiles/settings/bot-memory-modal";
import { BotTriggersModal } from "@/agent-profiles/settings/bot-triggers-modal";
import { useSessionStore } from "@/stores/session-store";
import { buildSchedulesRoute } from "@/utils/host-routes";
import type { BotSidebarAction } from "./bot-tree/bot-sidebar-tree";

const EMPTY_BOTS: readonly AgentProfile[] = [];

interface SidebarBotActionsInput {
  closeSidebar: () => void;
  mutateProfiles: UseAgentProfilesResult["mutateProfiles"];
  profiles: AgentProfile[] | null;
  serverId: string | null;
}

export function useSidebarBotActions(input: SidebarBotActionsInput) {
  const { closeSidebar, mutateProfiles, serverId } = input;
  const [importOpen, setImportOpen] = useState(false);
  const [botAction, setBotAction] = useState<BotSidebarAction | null>(null);
  const openImport = useCallback(() => setImportOpen(true), []);
  const closeImport = useCallback(() => setImportOpen(false), []);
  const closeBotAction = useCallback(() => setBotAction(null), []);
  const handoffSource = botAction?.type === "handoff" ? botAction.source : null;
  const handoffSourceBotId = useSessionStore((state) =>
    handoffSource
      ? state.sessions[handoffSource.serverId]?.agents.get(handoffSource.agentId)?.metadata
          ?.agentProfileId
      : undefined,
  );

  const importBot = useCallback(
    async (bot: AgentProfile) => {
      await mutateProfiles((current) => [...current.filter((entry) => entry.id !== bot.id), bot]);
    },
    [mutateProfiles],
  );
  const scheduleBot = useCallback(
    (bot: AgentProfile) => {
      closeBotAction();
      closeSidebar();
      router.push(buildSchedulesRoute({ serverId: serverId ?? undefined, botId: bot.id }));
    },
    [closeBotAction, closeSidebar, serverId],
  );

  const modals = (
    <>
      <BotImportModal
        visible={importOpen}
        existingBots={input.profiles ?? EMPTY_BOTS}
        onClose={closeImport}
        onImport={importBot}
      />
      {botAction?.type === "memory" ? (
        <BotMemoryModal
          serverId={input.serverId ?? ""}
          visible
          botId={botAction.bot.id}
          botName={botAction.bot.name}
          projectId={botAction.projectId}
          projectName={botAction.projectName}
          onClose={closeBotAction}
        />
      ) : null}
      {botAction?.type === "triggers" ? (
        <BotTriggersModal
          serverId={input.serverId ?? ""}
          visible
          bot={botAction.bot}
          onClose={closeBotAction}
          onSchedule={scheduleBot}
        />
      ) : null}
      {handoffSource ? (
        <BotHandoffModal
          serverId={handoffSource.serverId || input.serverId || ""}
          visible
          sourceAgentId={handoffSource.agentId}
          sourceWorkspaceId={handoffSource.workspaceId}
          sourceBotId={typeof handoffSourceBotId === "string" ? handoffSourceBotId : undefined}
          bots={input.profiles ?? EMPTY_BOTS}
          onClose={closeBotAction}
        />
      ) : null}
    </>
  );

  return {
    existingBots: input.profiles ?? EMPTY_BOTS,
    modals,
    onBotAction: setBotAction,
    openImport,
  };
}
