import { createContext, useCallback, useContext, useMemo, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { ComposerEditingSession } from "@/composer/editing-session";
import { usePluginClientSlashCommands } from "@/plugins/client-slash-commands";
import type { PromptLanguage } from "@/rich-text";
import { agentCommandsQueryKey } from "./cache";
import {
  ChatPromptLanguageProvider,
  useCompiledPromptLanguage,
  usePromptLanguage,
  useShareDraftPromptLanguage,
  type PromptCatalog,
} from "./prompt-language";
import {
  useAgentCommandsQuery,
  type AgentSlashCommand,
  type DraftCommandConfig,
} from "./use-query";

export type {
  AgentSlashCommand,
  DraftCommandConfig,
  DraftCommandTarget,
  AgentCommandsClient,
} from "./use-query";
export { fetchAgentCommands } from "./use-query";
export { availableCommandsOf, type AvailableCommand } from "./available-commands";
export { usePromptLanguage } from "./prompt-language";

type CommandQuery = ReturnType<typeof useAgentCommandsQuery>;
const QueryContext = createContext<CommandQuery | null>(null);
export interface CommandHints {
  names: ReadonlySet<string>;
  insert(command: string): void;
}
const HintsContext = createContext<CommandHints | null>(null);

function useLiveAgentCommands() {
  return useContext(QueryContext);
}
export function useAutocompleteCommands(input: {
  serverId: string;
  agentId: string;
  enabled: boolean;
  draftConfig?: DraftCommandConfig;
}) {
  const live = useLiveAgentCommands();
  const fallback = useAgentCommandsQuery({
    serverId: input.serverId,
    agentId: input.agentId,
    enabled: !live && input.enabled,
    draftConfig: input.draftConfig,
  });
  return live ?? fallback;
}

/**
 * The language for a composer's editor. In a live chat that is the chat's own, so the editor and the
 * sent messages read names alike. A draft, or a composer outside a chat, reads its own `catalog`,
 * and a draft shares the result with the chat around it.
 */
export function useCatalogPromptLanguage(catalog: PromptCatalog | null): PromptLanguage {
  const isLiveChat = useLiveAgentCommands() !== null;
  const chatLanguage = usePromptLanguage();
  const ownLanguage = useCompiledPromptLanguage(isLiveChat ? null : catalog);
  useShareDraftPromptLanguage(catalog?.isDraftContext ? ownLanguage : null);
  return isLiveChat ? chatLanguage : ownLanguage;
}
export function useAgentCommandHints() {
  return useContext(HintsContext);
}
export function matchCommandLink(
  url: string,
  sourceType: "markdown" | "text" | "inline-code" | undefined,
  names: ReadonlySet<string>,
): string | null {
  return (sourceType === "markdown" || sourceType === "inline-code") &&
    url.startsWith("/") &&
    names.has(url.slice(1))
    ? url
    : null;
}

/** The chat's command scope. Disabled, such as for a draft, its composer lists its own commands. */
export function AgentCommandsProvider({
  serverId,
  agentId,
  workspaceId,
  editingSession,
  enabled,
  children,
}: {
  serverId: string;
  agentId: string;
  workspaceId: string | null;
  editingSession: ComposerEditingSession;
  enabled: boolean;
  children: ReactNode;
}) {
  const query = useAgentCommandsQuery({ serverId, agentId, enabled });
  const queryClient = useQueryClient();
  const namesKey = JSON.stringify(
    [...new Set(query.commands.map((command) => command.name))].sort(),
  );
  const names = useMemo<ReadonlySet<string>>(
    () => new Set(JSON.parse(namesKey) as string[]),
    [namesKey],
  );
  const insert = useCallback(
    (token: string) => {
      const commands = queryClient.getQueryData<AgentSlashCommand[]>(
        agentCommandsQueryKey({ serverId, agentId }),
      );
      if (token.startsWith("/") && commands?.some((command) => `/${command.name}` === token)) {
        editingSession.insertCommand(token);
      }
    },
    [agentId, editingSession, queryClient, serverId],
  );
  const hints = useMemo(() => ({ names, insert }), [names, insert]);
  const pluginCommands = usePluginClientSlashCommands({
    serverId,
    workspaceId: enabled ? workspaceId : null,
    agentId,
  });
  const liveCatalog = useMemo<PromptCatalog | null>(
    () => (enabled ? { commands: query.commands, pluginCommands, isDraftContext: false } : null),
    [enabled, pluginCommands, query.commands],
  );
  return (
    <QueryContext.Provider value={enabled ? query : null}>
      <HintsContext.Provider value={enabled ? hints : null}>
        <ChatPromptLanguageProvider catalog={liveCatalog}>{children}</ChatPromptLanguageProvider>
      </HintsContext.Provider>
    </QueryContext.Provider>
  );
}
