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

/**
 * One language for a chat. A live chat compiles its agent's `catalog`. Without one, such as for a
 * draft, the composer alone knows what it targets and shares its language with the chat.
 */
export function ChatPromptLanguageProvider({
  catalog,
  children,
}: {
  catalog: PromptCatalog | null;
  children: ReactNode;
}) {
  const liveLanguage = useCompiledPromptLanguage(catalog);
  const [draftLanguage, setDraftLanguage] = useState<PromptLanguage | null>(null);
  const language = (catalog ? null : draftLanguage) ?? liveLanguage;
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
