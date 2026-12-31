import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type { PluginClientSlashCommand } from "@/plugins/client-slash-commands";
import { createPromptLanguage, type PromptCommands, type PromptLanguage } from "@/rich-text";
import { availableCommandsOf, promptCommandsOf } from "./available-commands";
import type { AgentSlashCommand } from "./use-query";

/** The command sources a `/` can name for one agent or draft. */
export interface PromptCatalog {
  commands: readonly AgentSlashCommand[];
  pluginCommands: readonly PluginClientSlashCommand[];
  isDraftContext: boolean;
  supportsAgentMcp?: boolean;
}

const NO_COMMANDS: PromptCommands = { atStart: [], inline: [] };

/** Two catalogs with the same names read a prompt the same way, in whatever order they list them. */
function namesKey(commands: PromptCommands): string {
  const sorted = (list: PromptCommands["atStart"]) =>
    list.map((command) => `${command.kind} ${command.name}`).sort();
  return JSON.stringify([sorted(commands.atStart), sorted(commands.inline)]);
}

const NO_COMMANDS_KEY = namesKey(NO_COMMANDS);

/** The language with no names to know: only file mentions are pills. */
const FILES_ONLY = createPromptLanguage(NO_COMMANDS);

/**
 * The language of a catalog, or of files alone without one. It keeps its identity until the set of
 * names changes, because a new language makes every prompt read its pills again.
 */
export function useCompiledPromptLanguage(catalog: PromptCatalog | null): PromptLanguage {
  const commands = catalog?.commands;
  const pluginCommands = catalog?.pluginCommands;
  const isDraftContext = catalog?.isDraftContext ?? false;
  const supportsAgentMcp = catalog?.supportsAgentMcp;
  const { key, named } = useMemo(() => {
    const names =
      commands && pluginCommands
        ? promptCommandsOf(
            availableCommandsOf({ commands, pluginCommands, isDraftContext, supportsAgentMcp }),
          )
        : NO_COMMANDS;
    return { key: namesKey(names), named: names };
  }, [commands, isDraftContext, pluginCommands, supportsAgentMcp]);
  const compile = () => ({
    key,
    language: key === NO_COMMANDS_KEY ? FILES_ONLY : createPromptLanguage(named),
  });
  const [built, setBuilt] = useState(compile);
  if (built.key === key) return built.language;
  const next = compile();
  setBuilt(next);
  return next.language;
}

const PromptLanguageContext = createContext<PromptLanguage>(FILES_ONLY);

/**
 * The prompt language of the chat around the caller: what its composer's pills and its sent
 * messages read names with. Files only outside a chat, or while the chat has no catalog.
 */
export function usePromptLanguage(): PromptLanguage {
  return useContext(PromptLanguageContext);
}

/** What a mounted draft composer reads its prompt with. */
interface DraftPrompt {
  language: PromptLanguage;
  commands: readonly AgentSlashCommand[];
}

/** A chat's draft: what its composer reads with, and the agent the draft created. */
interface ChatDraft {
  prompt: DraftPrompt | null;
  created: { agentId: string; commands: readonly AgentSlashCommand[] } | null;
}

const NO_DRAFT: ChatDraft = { prompt: null, created: null };

interface DraftChannel {
  share(prompt: DraftPrompt | null): void;
  handOff(agentId: string): void;
}

const DraftChannelContext = createContext<DraftChannel | null>(null);

function useChatDraft(): [ChatDraft, DraftChannel] {
  const [draft, setDraft] = useState(NO_DRAFT);
  const channel = useMemo<DraftChannel>(
    () => ({
      share: (prompt) => setDraft((held) => ({ ...held, prompt })),
      handOff: (agentId) =>
        setDraft((held) => {
          if (!held.prompt) return held;
          return { ...held, created: { agentId, commands: held.prompt.commands } };
        }),
    }),
    [],
  );
  return [draft, channel];
}

/**
 * One language for a chat. A live chat compiles its agent's `catalog`. Without one, such as for a
 * draft, the composer alone knows what it targets and shares its language with the chat.
 *
 * The agent a draft created has not listed its commands yet, so until it does the chat reads the
 * names the draft listed, and the first prompt keeps its pills.
 */
export function ChatPromptLanguageProvider({
  agentId,
  catalog,
  awaitsCommands,
  children,
}: {
  agentId: string;
  catalog: PromptCatalog | null;
  /** A live chat whose agent has not listed its commands yet. */
  awaitsCommands: boolean;
  children: ReactNode;
}) {
  const [draft, channel] = useChatDraft();
  const lent = awaitsCommands && draft.created?.agentId === agentId ? draft.created : null;
  const liveLanguage = useCompiledPromptLanguage(
    catalog && lent ? { ...catalog, commands: lent.commands } : catalog,
  );
  const language = (catalog ? null : draft.prompt?.language) ?? liveLanguage;
  return (
    <DraftChannelContext.Provider value={channel}>
      <PromptLanguageContext.Provider value={language}>{children}</PromptLanguageContext.Provider>
    </DraftChannelContext.Provider>
  );
}

/** Gives the surrounding chat a draft composer's prompt while that composer is mounted. */
export function useShareDraftPrompt(
  language: PromptLanguage,
  commands: readonly AgentSlashCommand[] | null,
): void {
  const channel = useContext(DraftChannelContext);
  useLayoutEffect(() => {
    if (!channel || !commands) return undefined;
    channel.share({ language, commands });
    return () => channel.share(null);
  }, [channel, commands, language]);
}

/** For a draft that just created an agent: names that agent as the draft's successor. */
export function useHandOffDraftPrompt(): (agentId: string) => void {
  const channel = useContext(DraftChannelContext);
  return useCallback((agentId: string) => channel?.handOff(agentId), [channel]);
}
