import { create } from "zustand";

export interface BotTreeAncestorKeys {
  botId: string;
  projectKey: string;
  agentKey: string;
}

interface BotTreeExpandState {
  expandedBotIds: ReadonlySet<string>;
  expandedProjectKeys: ReadonlySet<string>;
  expandedAgentKeys: ReadonlySet<string>;
  toggleBot: (botId: string) => void;
  toggleProject: (projectKey: string) => void;
  toggleAgent: (agentKey: string) => void;
  expandAncestors: (ancestors: readonly BotTreeAncestorKeys[]) => void;
}

export const BOT_TREE_DEFAULT_EXPANDED_BOT_IDS = ["bot-builder", "video-studio"] as const;

export const useBotTreeExpandStore = create<BotTreeExpandState>((set) => ({
  expandedBotIds: new Set(BOT_TREE_DEFAULT_EXPANDED_BOT_IDS),
  expandedProjectKeys: new Set(),
  expandedAgentKeys: new Set(),
  toggleBot: (botId) =>
    set((state) => ({
      expandedBotIds: toggleSetValue(state.expandedBotIds, botId),
    })),
  toggleProject: (projectKey) =>
    set((state) => ({
      expandedProjectKeys: toggleSetValue(state.expandedProjectKeys, projectKey),
    })),
  toggleAgent: (agentKey) =>
    set((state) => ({
      expandedAgentKeys: toggleSetValue(state.expandedAgentKeys, agentKey),
    })),
  expandAncestors: (ancestors) =>
    set((state) => {
      // React treats a setState from an effect that returns a new state object as an update and
      // runs the effect again. Returning `state` when nothing is missing keeps this idempotent.
      let changed = false;
      let expandedBotIds: Set<string> | null = null;
      let expandedProjectKeys: Set<string> | null = null;
      let expandedAgentKeys: Set<string> | null = null;
      for (const ancestor of ancestors) {
        const projectKey = projectExpandKey(ancestor.botId, ancestor.projectKey);
        const agentKey = agentExpandKey(ancestor.botId, ancestor.projectKey, ancestor.agentKey);
        if (!state.expandedBotIds.has(ancestor.botId)) {
          expandedBotIds ??= new Set(state.expandedBotIds);
          expandedBotIds.add(ancestor.botId);
          changed = true;
        }
        if (!state.expandedProjectKeys.has(projectKey)) {
          expandedProjectKeys ??= new Set(state.expandedProjectKeys);
          expandedProjectKeys.add(projectKey);
          changed = true;
        }
        if (!state.expandedAgentKeys.has(agentKey)) {
          expandedAgentKeys ??= new Set(state.expandedAgentKeys);
          expandedAgentKeys.add(agentKey);
          changed = true;
        }
      }
      if (!changed) return state;
      return {
        expandedBotIds: expandedBotIds ?? state.expandedBotIds,
        expandedProjectKeys: expandedProjectKeys ?? state.expandedProjectKeys,
        expandedAgentKeys: expandedAgentKeys ?? state.expandedAgentKeys,
      };
    }),
}));

export function projectExpandKey(botId: string, projectKey: string): string {
  return `${botId}:${projectKey}`;
}

export function agentExpandKey(botId: string, projectKey: string, agentKey: string): string {
  return `${botId}:${projectKey}:${agentKey}`;
}

export function resetBotTreeExpandStore(): void {
  useBotTreeExpandStore.setState({
    expandedBotIds: new Set(BOT_TREE_DEFAULT_EXPANDED_BOT_IDS),
    expandedProjectKeys: new Set(),
    expandedAgentKeys: new Set(),
  });
}

function toggleSetValue(values: ReadonlySet<string>, value: string): ReadonlySet<string> {
  const next = new Set(values);
  if (next.has(value)) {
    next.delete(value);
  } else {
    next.add(value);
  }
  return next;
}
