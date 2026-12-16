import type { AgentChatFacts } from "@getpaseo/plugin/client/ui";
import type { AgentMode, AgentModelDefinition } from "@getpaseo/protocol/agent-types";
import { useShallow } from "zustand/shallow";
import { formatAgentModeLabel } from "@/agent-controls/labels";
import { formatTokenCount } from "@/components/context-window-meter.utils";
import { resolveAgentModelSelection } from "@/composer/agent-controls/utils";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useSessionStore } from "@/stores/session-store";

export interface AgentFactsInput {
  models: AgentModelDefinition[] | null;
  runtimeModelId: string | null | undefined;
  configuredModelId: string | null | undefined;
  runtimeThinkingOptionId: string | null | undefined;
  explicitThinkingOptionId: string | null | undefined;
  availableModes: AgentMode[];
  currentModeId: string | null | undefined;
  contextWindowUsedTokens: number | null | undefined;
  contextWindowMaxTokens: number | null | undefined;
}

/** Resolve the same values as the composer for both native and plugin previews. */
export function buildAgentFacts(input: AgentFactsInput): AgentChatFacts | null {
  const hasModel = Boolean(input.runtimeModelId?.trim() || input.configuredModelId?.trim());
  if (!hasModel) return null;
  const selection = resolveAgentModelSelection(input);
  return {
    model: selection.displayModel,
    thinking: selection.selectedThinkingId ? selection.displayThinking : null,
    mode: resolveModeLabel(input.availableModes, input.currentModeId),
    context: contextUsage(input.contextWindowUsedTokens, input.contextWindowMaxTokens),
  };
}

export function formatAgentFacts({ model, thinking, mode, context }: AgentChatFacts): string {
  const parts = [model];
  if (thinking) parts.push(thinking);
  if (mode) parts.push(mode);
  if (context) {
    const { usedTokens, maxTokens } = context;
    const percentage = Math.round(Math.min(100, (usedTokens / maxTokens) * 100));
    parts.push(
      `${formatTokenCount(usedTokens)} / ${formatTokenCount(maxTokens)} tokens (${percentage}%)`,
    );
  }
  return parts.join(" · ");
}

export function useAgentFactsLine(serverId: string, agentId: string): string | null {
  const facts = useAgentFacts(serverId, agentId);
  return facts ? formatAgentFacts(facts) : null;
}

export function useAgentFacts(serverId: string, agentId: string): AgentChatFacts | null {
  const agent = useSessionStore(
    useShallow((state) => {
      const current = state.sessions[serverId]?.agents.get(agentId);
      return current
        ? {
            provider: current.provider,
            cwd: current.cwd,
            runtimeModelId: current.runtimeInfo?.model ?? null,
            configuredModelId: current.model ?? null,
            runtimeThinkingOptionId: current.runtimeInfo?.thinkingOptionId ?? null,
            explicitThinkingOptionId: current.thinkingOptionId ?? null,
            availableModes: current.availableModes,
            currentModeId: current.currentModeId,
            contextWindowUsedTokens: current.lastUsage?.contextWindowUsedTokens ?? null,
            contextWindowMaxTokens: current.lastUsage?.contextWindowMaxTokens ?? null,
          }
        : null;
    }),
  );
  const { entries } = useProvidersSnapshot(serverId, { cwd: agent?.cwd });
  const models = entries?.find((entry) => entry.provider === agent?.provider)?.models ?? null;
  return agent ? buildAgentFacts({ ...agent, models }) : null;
}

/**
 * Keeps the catalog an agent's facts line reads loaded. Render it where the agent is on screen
 * before its facts line is: a line that mounts with the catalog still loading names the model by
 * its raw id, then swaps to the label a frame later.
 */
export function AgentFactsCatalog({ serverId, agentId }: { serverId: string; agentId: string }) {
  const cwd = useSessionStore((state) => state.sessions[serverId]?.agents.get(agentId)?.cwd);
  useProvidersSnapshot(serverId, { cwd, enabled: cwd !== undefined });
  return null;
}

/** The mode control shows the current mode, or the provider's first one until the agent reports. */
function resolveModeLabel(modes: AgentMode[], currentModeId: string | null | undefined) {
  const mode = modes.find((candidate) => candidate.id === currentModeId) ?? modes[0];
  return mode ? formatAgentModeLabel(mode) : null;
}

/** The context meter's numbers: used of max, with the share it draws as the ring. */
function contextUsage(
  usedTokens: number | null | undefined,
  maxTokens: number | null | undefined,
): AgentChatFacts["context"] {
  if (
    typeof usedTokens !== "number" ||
    typeof maxTokens !== "number" ||
    !Number.isFinite(usedTokens) ||
    !Number.isFinite(maxTokens) ||
    usedTokens < 0 ||
    maxTokens <= 0
  ) {
    return null;
  }
  return { usedTokens, maxTokens };
}
