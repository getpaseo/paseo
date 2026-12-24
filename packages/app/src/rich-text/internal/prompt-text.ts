import type {
  PromptSelection,
  PromptSnapshot,
  PromptToken,
  PromptTokenizer,
} from "../prompt/types";

// The one reading of a prompt string: which parts of it are file mentions, commands and skills,
// what the caret is completing, and how a picked choice is written back. The string stays the only
// source of truth. A token is a view of a slice of it and always reads back as that exact slice.

/** A command or skill the agent knows, by name without its slash. */
export type PromptCommand = Readonly<{ name: string; kind: "command" | "skill" }>;

/** The commands and skills a `/` names, by where it is typed. */
export type PromptCommands = Readonly<{
  /** Names at the very start of the prompt. */
  atStart: readonly PromptCommand[];
  /** Names after whitespace anywhere else. */
  inline: readonly PromptCommand[];
}>;

/**
 * Whether the text is still being typed. While `editing`, whitespace completes a command name, so
 * a name does not change under the caret. In a `sent` message the end of the text completes it too.
 */
export type PromptPhase = "editing" | "sent";

interface CompiledGrammar {
  read(source: string, phase: PromptPhase): readonly PromptToken[];
  /** `read` while editing, with one identity for the life of the language. */
  tokenize: PromptTokenizer;
}

const grammar: unique symbol = Symbol("promptGrammar");

/** What the prompt's text means for one set of commands. Only `createPromptLanguage` makes one. */
export interface PromptLanguage {
  readonly [grammar]: CompiledGrammar;
}

// `@"path"` anywhere but right after a word character or `+`, which make the `@` part of a word,
// as in an email address. Inside the quotes a backslash escapes the next character, so a path can
// hold quotes and backslashes but never a line break. `WORD_BEFORE_MENTION` is the same rule.
const FILE_MENTION = /(?<![\w+])@"((?:\\.|[^"\\\r\n])+)"/g;
const WORD_BEFORE_MENTION = /[\w+]/;

// `/name` at the start of the text or after whitespace. `SLASH_NAME` needs the whitespace that
// completes the name; `SENT_SLASH_NAME` also takes the end of the text.
const SLASH_NAME = /(?<=^|\s)\/([^\s/"']+)(?=\s)/g;
const SENT_SLASH_NAME = /(?<=^|\s)\/([^\s/"']+)(?=\s|$)/g;

// The same triggers with their name or path still being typed.
const INVALID_FILE_QUERY = /[\s"'<>]/;
const INVALID_SLASH_QUERY = /[\s/"']/;
const WHITESPACE = /\s/;
const COMMAND_CANDIDATE = /(?:^|\s)\/[^\s/"']/;

const SAME_LINE_SPACE = /^[^\S\r\n]/;
const ESCAPED_CHARACTER = /\\(.)/g;
const CHARACTER_TO_ESCAPE = /[\\"]/g;
const PATH_SEPARATOR = /\/+/;

/** The text that mentions a file: `@"relative/path"`, with `\` and `"` escaped. */
export function formatFileMention(relativePath: string): string {
  return `@"${relativePath.replace(CHARACTER_TO_ESCAPE, "\\$&")}"`;
}

function basename(path: string): string {
  const segments = path.split(PATH_SEPARATOR).filter((segment) => segment.length > 0);
  return segments.at(-1) ?? path;
}

/** The file mentions in `source`, sorted and disjoint. */
function fileTokens(source: string): PromptToken[] {
  if (!source.includes('@"')) return [];
  return Array.from(source.matchAll(FILE_MENTION), (match) => {
    const path = match[1].replace(ESCAPED_CHARACTER, "$1");
    return {
      kind: "file",
      start: match.index,
      end: match.index + match[0].length,
      label: basename(path),
      title: path,
    };
  });
}

interface CommandsByName {
  atStart: ReadonlyMap<string, PromptCommand>;
  inline: ReadonlyMap<string, PromptCommand>;
}

/**
 * The known commands and skills in `source`, sorted and disjoint. A name the agent does not know
 * where it is typed stays plain text.
 */
function slashTokens(source: string, commands: CommandsByName, phase: PromptPhase): PromptToken[] {
  if (commands.atStart.size === 0 && commands.inline.size === 0) return [];
  if (!source.includes("/")) return [];
  const tokens: PromptToken[] = [];
  const pattern = phase === "sent" ? SENT_SLASH_NAME : SLASH_NAME;
  for (const match of source.matchAll(pattern)) {
    const known = match.index === 0 ? commands.atStart : commands.inline;
    const command = known.get(match[1]);
    if (!command) continue;
    tokens.push({
      kind: command.kind,
      start: match.index,
      end: match.index + match[0].length,
      label: match[0],
      title: match[0],
    });
  }
  return tokens;
}

/**
 * Both lists in one, in order. A file mention wins where the two overlap: a slash inside a quoted
 * path is part of the path. Each list is sorted and disjoint, so one pass over both is enough.
 */
function mergeTokens(files: PromptToken[], slashes: PromptToken[]): PromptToken[] {
  if (slashes.length === 0) return files;
  if (files.length === 0) return slashes;
  const tokens: PromptToken[] = [];
  let next = 0;
  for (const slash of slashes) {
    while (next < files.length && files[next].end <= slash.start) {
      tokens.push(files[next]);
      next += 1;
    }
    const overlapsFile = next < files.length && files[next].start < slash.end;
    if (!overlapsFile) tokens.push(slash);
  }
  for (; next < files.length; next += 1) tokens.push(files[next]);
  return tokens;
}

function commandsByName(commands: readonly PromptCommand[]): ReadonlyMap<string, PromptCommand> {
  return new Map(commands.map((command) => [command.name, command]));
}

/** The language that knows `commands`. With no commands only file mentions are tokens. */
export function createPromptLanguage(commands: PromptCommands): PromptLanguage {
  const byName: CommandsByName = {
    atStart: commandsByName(commands.atStart),
    inline: commandsByName(commands.inline),
  };
  const read: CompiledGrammar["read"] = (source, phase) =>
    mergeTokens(fileTokens(source), slashTokens(source, byName, phase));
  return { [grammar]: { read, tokenize: (source) => read(source, "editing") } };
}

/** The tokens of `source`, sorted, disjoint and never across a line break. */
export function readPromptTokens(
  language: PromptLanguage,
  source: string,
  phase: PromptPhase,
): readonly PromptToken[] {
  return language[grammar].read(source, phase);
}

/**
 * `language` as the tokenizer `PromptEditor` takes. One identity per language, so the editor reads
 * its pills again only when the language changes. Goes away once the editor takes the language.
 */
export function promptTokenizerOf(language: PromptLanguage): PromptTokenizer {
  return language[grammar].tokenize;
}

/** What the caret is completing: the typed trigger and query, as a range of the text. */
export type PromptCompletion = PromptSelection & { query: string } & (
    | { kind: "file" }
    | { kind: "slash"; position: "start" | "inline" }
  );

/** The file mention being typed in `head`, the text before the caret. */
function fileCompletion(head: string): PromptCompletion | null {
  for (
    let at = head.lastIndexOf("@");
    at >= 0;
    at = at === 0 ? -1 : head.lastIndexOf("@", at - 1)
  ) {
    // Asked first, so the text after an `@` inside a word is never read.
    if (!canStartFileMention(head, at)) continue;
    // The last `@` that can start one decides: an earlier query would hold all of this one.
    const query = head.slice(at + 1);
    if (INVALID_FILE_QUERY.test(query)) return null;
    return { kind: "file", start: at, end: head.length, query };
  }
  return null;
}

/** Whether an `@` at `index` of `text` can start a file mention. */
function canStartFileMention(text: string, index: number): boolean {
  return index === 0 || !WORD_BEFORE_MENTION.test(text[index - 1] ?? "");
}

/** The command or skill name being typed in `head`, the text before the caret. */
function slashCompletion(head: string): PromptCompletion | null {
  // A query holds no slash, so only the last one can be the trigger.
  const slash = head.lastIndexOf("/");
  if (slash < 0) return null;
  if (slash > 0 && !WHITESPACE.test(head[slash - 1])) return null;
  const query = head.slice(slash + 1);
  if (INVALID_SLASH_QUERY.test(query)) return null;
  return {
    kind: "slash",
    start: slash,
    end: head.length,
    query,
    position: slash === 0 ? "start" : "inline",
  };
}

/** What is being completed at `caret`. Where a file and a name could both be, it is the file. */
export function promptCompletion(text: string, caret: number): PromptCompletion | null {
  const head = text.slice(0, Math.max(0, Math.min(caret, text.length)));
  return fileCompletion(head) ?? slashCompletion(head);
}

export interface InsertPromptCompletionInput {
  text: string;
  /** The typed trigger and query the choice replaces. */
  range: PromptSelection;
  choice: { kind: "file"; path: string } | { kind: "slash"; name: string };
}

/**
 * Writes the picked choice over `range` of `text`, with one space after it so its token is
 * complete. A space or tab already after the range serves instead. The caret lands after that
 * space, on the token's line.
 */
export function insertPromptCompletion(input: InsertPromptCompletionInput): PromptSnapshot {
  const { text, range, choice } = input;
  const token = choice.kind === "file" ? formatFileMention(choice.path) : `/${choice.name}`;
  const before = text.slice(0, range.start);
  const after = text.slice(range.end);
  const space = SAME_LINE_SPACE.test(after) ? "" : " ";
  const caret = before.length + token.length + 1;
  return { text: `${before}${token}${space}${after}`, selection: { start: caret, end: caret } };
}

/** Whether `text` holds something that could be a command or skill once the names are known. */
export function hasPromptCommandCandidate(text: string): boolean {
  return COMMAND_CANDIDATE.test(text);
}
