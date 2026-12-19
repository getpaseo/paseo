import type { PromptSelection, PromptSnapshot, PromptToken, PromptTokenizer } from "@/rich-text";

// The grammar of the pieces of a prompt that show as pills: file mentions, commands and skills.
// The prompt string stays the only source of truth. A pill is a view of a token in that string and
// always reads back as the token's exact source text.

/** A command or skill the agent knows, by name without its slash. */
export interface PromptCommand {
  name: string;
  kind: "command" | "skill";
}

/** The commands and skills a `/` names, by where it is typed. */
export interface PromptCommands {
  /** Names at the very start of the prompt. */
  atStart: readonly PromptCommand[];
  /** Names after whitespace anywhere else. */
  inline: readonly PromptCommand[];
}

export const NO_PROMPT_COMMANDS: PromptCommands = { atStart: [], inline: [] };

interface CommandsByName {
  atStart: ReadonlyMap<string, PromptCommand>;
  inline: ReadonlyMap<string, PromptCommand>;
}

// `@"path"` anywhere but right after a word character or `+`, which make the `@` part of a word,
// as in an email address. Inside the quotes a backslash escapes the next character, so a path can
// hold quotes and backslashes but never a line break. `WORD_BEFORE_MENTION` is the same rule.
const FILE_MENTION = /(?<![\w+])@"((?:\\.|[^"\\\n])+)"/g;
const WORD_BEFORE_MENTION = /[\w+]/;

// `/name` at the start of the text or after whitespace, followed by whitespace.
const SLASH_NAME = /(?<=^|\s)\/([^\s/"']+)(?=\s)/g;

const SAME_LINE_SPACE = /^[^\S\r\n]/;
const ESCAPED_CHARACTER = /\\(.)/g;
const CHARACTER_TO_ESCAPE = /[\\"]/g;
const PATH_SEPARATORS = /[/\\]+/;

/**
 * Puts a token the user picked over `range` of `text`, with one space after it so the token is
 * complete. A space or tab already after the range serves instead. The caret lands after that
 * space, on the token's line.
 */
export interface InsertPickedTokenInput {
  text: string;
  /** The typed trigger and query the token replaces. */
  range: PromptSelection;
  /** The token's source text, such as `@"src/app.ts"` or `/review`. */
  token: string;
}

export function insertPickedToken(input: InsertPickedTokenInput): PromptSnapshot {
  const { text, range, token } = input;
  const before = text.slice(0, range.start);
  const after = text.slice(range.end);
  const space = SAME_LINE_SPACE.test(after) ? "" : " ";
  const caret = before.length + token.length + 1;
  return { text: `${before}${token}${space}${after}`, selection: { start: caret, end: caret } };
}

/** Whether an `@` at `index` of `text` can start a file mention, as the file picker opens one. */
export function canStartFileMention(text: string, index: number): boolean {
  return index === 0 || !WORD_BEFORE_MENTION.test(text[index - 1] ?? "");
}

/** The text that mentions a file: `@"relative/path"`, with `\` and `"` escaped. */
export function formatFileMention(relativePath: string): string {
  return `@"${relativePath.replace(CHARACTER_TO_ESCAPE, "\\$&")}"`;
}

function unescapePath(quoted: string): string {
  return quoted.replace(ESCAPED_CHARACTER, "$1");
}

function basename(path: string): string {
  const segments = path.split(PATH_SEPARATORS).filter((segment) => segment.length > 0);
  return segments.at(-1) ?? path;
}

function fileMentionTokens(text: string): PromptToken[] {
  return Array.from(text.matchAll(FILE_MENTION), (match) => {
    const path = unescapePath(match[1]);
    return {
      kind: "file",
      start: match.index,
      end: match.index + match[0].length,
      label: basename(path),
      title: path,
    };
  });
}

/** A name the agent does not know at the place it is typed stays plain text. */
function slashTokens(text: string, commands: CommandsByName): PromptToken[] {
  const tokens: PromptToken[] = [];
  for (const match of text.matchAll(SLASH_NAME)) {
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

function overlaps(token: PromptToken, others: readonly PromptToken[]): boolean {
  return others.some((other) => token.start < other.end && other.start < token.end);
}

/** Reads the prompt's tokens, knowing `commands`. With no commands only files are tokens. */
export function createPromptTokenizer(commands: PromptCommands): PromptTokenizer {
  const byName: CommandsByName = {
    atStart: new Map(commands.atStart.map((command) => [command.name, command])),
    inline: new Map(commands.inline.map((command) => [command.name, command])),
  };
  return (text) => {
    const files = fileMentionTokens(text);
    // A slash inside a quoted path is part of the path.
    const slashes = slashTokens(text, byName).filter((token) => !overlaps(token, files));
    return [...files, ...slashes].sort((a, b) => a.start - b.start);
  };
}
