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
      if (ancestors.length === 0) return state;
      const expandedBotIds = new Set(state.expandedBotIds);
      const expandedProjectKeys = new Set(state.expandedProjectKeys);
      const expandedAgentKeys = new Set(state.expandedAgentKeys);
      for (const ancestor of ancestors) {
        expandedBotIds.add(ancestor.botId);
        expandedProjectKeys.add(projectExpandKey(ancestor.botId, ancestor.projectKey));
        expandedAgentKeys.add(
          agentExpandKey(ancestor.botId, ancestor.projectKey, ancestor.agentKey),
        );
      }
      return { expandedBotIds, expandedProjectKeys, expandedAgentKeys };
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
