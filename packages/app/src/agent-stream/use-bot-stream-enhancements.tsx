import { useCallback, useMemo, useState, type ReactNode } from "react";
import { useAgentProfiles } from "@/agent-profiles";
import { getBotApi } from "@/agent-profiles/internal/bot-api";
import { parseSopProposal } from "@/agent-profiles/internal/bot-workshop";
import { BotSaveRuleModal } from "@/agent-profiles/settings/bot-save-rule-modal";
import { useHostFeature } from "@/runtime/host-features";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspace } from "@/stores/session-store-hooks";
import type { AgentToolCallData } from "@/types/stream";
import { BotSopProposalCard } from "./bot-sop-proposal-card";

interface BotStreamEnhancementsInput {
  agentId: string;
  serverId: string;
  workspaceId: string | undefined;
  readOnly: boolean;
}

function useStreamBotId(agentId: string, serverId: string): string | null {
  return useSessionStore((state) => {
    const value =
      state.sessions[serverId]?.agents.get(agentId)?.metadata?.agentProfileId ??
      state.sessions[serverId]?.agentDetails.get(agentId)?.metadata?.agentProfileId;
    return typeof value === "string" ? value : null;
  });
}

function useSaveRuleController() {
  const [saveRuleOpen, setSaveRuleOpen] = useState(false);
  const openSaveRule = useCallback(() => setSaveRuleOpen(true), []);
  const closeSaveRule = useCallback(() => setSaveRuleOpen(false), []);
  return { openSaveRule, closeSaveRule, saveRuleOpen };
}

export function useBotStreamEnhancements(input: BotStreamEnhancementsInput) {
  const client = useSessionStore((state) => state.sessions[input.serverId]?.client ?? null);
  const supportsBotEnhancements = useHostFeature(input.serverId, "botEnhancements");
  const { profiles } = useAgentProfiles(supportsBotEnhancements ? input.serverId : null);
  const workspace = useWorkspace(input.serverId, input.workspaceId ?? null);
  const streamBotId = useStreamBotId(input.agentId, input.serverId);
  const streamBot = profiles?.find((profile) => profile.id === streamBotId) ?? null;
  const saveRule = useSaveRuleController();
  const botApi = useMemo(() => getBotApi(client), [client]);
  const canSaveRule = !input.readOnly && supportsBotEnhancements && streamBot !== null;

  const renderSopProposal = useCallback(
    (data: AgentToolCallData): ReactNode => {
      if (!supportsBotEnhancements || !botApi || data.detail.type !== "unknown") {
        return null;
      }
      const proposal = parseSopProposal(data.name, data.detail.input, data.detail.output);
      return proposal ? <BotSopProposalCard proposal={proposal} api={botApi} /> : null;
    },
    [botApi, supportsBotEnhancements],
  );

  const saveRuleModal = streamBot ? (
    <BotSaveRuleModal
      serverId={input.serverId}
      visible={saveRule.saveRuleOpen}
      bot={streamBot}
      projectId={workspace?.projectId ?? undefined}
      onClose={saveRule.closeSaveRule}
    />
  ) : null;

  return {
    canSaveRule,
    openSaveRule: saveRule.openSaveRule,
    renderSopProposal,
    saveRuleModal,
  };
}
