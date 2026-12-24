import {
  createContext,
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
  const { key, named } = useMemo(() => {
    const names =
      commands && pluginCommands
        ? promptCommandsOf(availableCommandsOf({ commands, pluginCommands, isDraftContext }))
        : NO_COMMANDS;
    return { key: namesKey(names), named: names };
  }, [commands, isDraftContext, pluginCommands]);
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

const ShareDraftLanguageContext = createContext<((language: PromptLanguage | null) => void) | null>(
  null,
);

/**
 * The prompt language of the chat around the caller: what its composer's pills and its sent
 * messages read names with. Files only outside a chat, or while the chat has no catalog.
 */
export function usePromptLanguage(): PromptLanguage {
  return useContext(PromptLanguageContext);
}

interface Handoff {
  agentId: string;
  language: PromptLanguage;
}

function nextHandoff(
  held: Handoff | null,
  draftLanguage: PromptLanguage | null,
  agent: { id: string; awaitsCommands: boolean },
): Handoff | null {
  if (!agent.awaitsCommands) return null;
  // The render that replaces a draft with its agent still has the draft's language.
  if (draftLanguage && held?.language !== draftLanguage) {
    return { agentId: agent.id, language: draftLanguage };
  }
  return held?.agentId === agent.id ? held : null;
}

/**
 * The draft's language, held for the agent that takes the draft over until that agent has listed
 * its commands, so the pills of the first prompt do not drop to text in between. Another agent in
 * the same chat never gets it.
 */
function useDraftHandoff(
  draftLanguage: PromptLanguage | null,
  agent: { id: string; awaitsCommands: boolean },
): PromptLanguage | null {
  const [held, setHeld] = useState<Handoff | null>(null);
  const next = nextHandoff(held, draftLanguage, agent);
  if (next !== held) setHeld(next);
  return next?.language ?? null;
}

/**
 * One language for a chat. A live chat compiles its agent's `catalog`. Without one, such as for a
 * draft, the composer alone knows what it targets and shares its language with the chat.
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
  const liveLanguage = useCompiledPromptLanguage(catalog);
  const [draftLanguage, setDraftLanguage] = useState<PromptLanguage | null>(null);
  const handedOff = useDraftHandoff(draftLanguage, { id: agentId, awaitsCommands });
  const language = (catalog ? handedOff : draftLanguage) ?? liveLanguage;
  return (
    <ShareDraftLanguageContext.Provider value={setDraftLanguage}>
      <PromptLanguageContext.Provider value={language}>{children}</PromptLanguageContext.Provider>
    </ShareDraftLanguageContext.Provider>
  );
}

/** Gives the surrounding chat a draft composer's language while that composer is mounted. */
export function useShareDraftPromptLanguage(language: PromptLanguage | null): void {
  const share = useContext(ShareDraftLanguageContext);
  useLayoutEffect(() => {
    if (!share || !language) return undefined;
    share(language);
    return () => share(null);
  }, [language, share]);
}
