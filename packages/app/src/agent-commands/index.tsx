import { createContext, useCallback, useContext, useMemo, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { ComposerEditingSession } from "@/composer/editing-session";
import {
  usePluginClientSlashCommands,
  type PluginClientSlashCommand,
} from "@/plugins/client-slash-commands";
import { useAgentMcpSupport } from "@/client-slash-commands/use-agent-mcp-support";
import type { PromptLanguage } from "@/rich-text";
import { agentCommandsQueryKey } from "./cache";
import {
  ChatPromptLanguageProvider,
  useCompiledPromptLanguage,
  usePromptLanguage,
  useShareDraftPrompt,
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
export { useHandOffDraftPrompt, usePromptLanguage } from "./prompt-language";

type CommandQuery = ReturnType<typeof useAgentCommandsQuery>;
const QueryContext = createContext<CommandQuery | null>(null);
const PluginCommandsContext = createContext<readonly PluginClientSlashCommand[] | null>(null);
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
 * The plugin commands a composer offers, runs and shows as pills. A live chat has one list for all
 * of that, so its menu and its pills cannot differ. Elsewhere the composer looks up its own.
 */
export function useComposerPluginCommands(input: {
  serverId: string;
  workspaceId: string | null | undefined;
  agentId: string;
}): readonly PluginClientSlashCommand[] {
  const chatCommands = useContext(PluginCommandsContext);
  const ownCommands = usePluginClientSlashCommands({
    serverId: input.serverId,
    workspaceId: chatCommands ? null : input.workspaceId,
    agentId: input.agentId,
  });
  return chatCommands ?? ownCommands;
}

/**
 * The language for a composer's editor. In a live chat that is the chat's own, so the editor and the
 * sent messages read names alike. A draft, or a composer outside a chat, reads its own `catalog`,
 * and a draft shares what it reads with the chat around it.
 */
export function useCatalogPromptLanguage(catalog: PromptCatalog | null): PromptLanguage {
  const isLiveChat = useLiveAgentCommands() !== null;
  const chatLanguage = usePromptLanguage();
  const ownLanguage = useCompiledPromptLanguage(isLiveChat ? null : catalog);
  useShareDraftPrompt(ownLanguage, catalog?.isDraftContext ? catalog.commands : null);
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

const commandNamesCache = new WeakMap<readonly AgentSlashCommand[], ReadonlySet<string>>();

function getCommandNames(commands: readonly AgentSlashCommand[]): ReadonlySet<string> {
  const cached = commandNamesCache.get(commands);
  if (cached) return cached;
  const names = new Set<string>();
  for (const command of commands) {
    names.add(command.name);
  }
  commandNamesCache.set(commands, names);
  return names;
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
  const names = getCommandNames(query.commands);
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
  const supportsAgentMcp = useAgentMcpSupport(serverId, agentId);
  const liveCatalog = useMemo<PromptCatalog | null>(
    () =>
      enabled
        ? {
            commands: query.commands,
            pluginCommands,
            isDraftContext: false,
            supportsAgentMcp,
          }
        : null,
    [enabled, pluginCommands, query.commands, supportsAgentMcp],
  );
  return (
    <QueryContext.Provider value={enabled ? query : null}>
      <PluginCommandsContext.Provider value={enabled ? pluginCommands : null}>
        <HintsContext.Provider value={enabled ? hints : null}>
          <ChatPromptLanguageProvider
            agentId={agentId}
            catalog={liveCatalog}
            awaitsCommands={enabled && (query.isLoading || query.isError)}
          >
            {children}
          </ChatPromptLanguageProvider>
        </HintsContext.Provider>
      </PluginCommandsContext.Provider>
    </QueryContext.Provider>
  );
}
