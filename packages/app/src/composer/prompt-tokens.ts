import type { PromptSelection, PromptSnapshot, PromptToken, PromptTokenizer } from "@/rich-text";

// The grammar of the pieces of a prompt that show as pills: file mentions, commands and skills.
// The prompt string stays the only source of truth. A pill is a view of a token in that string and
// always reads back as the token's exact source text.

/** A command or skill the agent knows, by name without its slash. */
export interface PromptCommand {
  name: string;
  kind: "command" | "skill";
}

// `@"path"` at the start of the text or after whitespace. Inside the quotes a backslash escapes the
// next character, so a path can hold quotes and backslashes but never a line break.
const FILE_MENTION = /(?<=^|\s)@"((?:\\.|[^"\\\n])+)"/g;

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

/**
 * A command counts only at the very start of the prompt. A skill counts there and after any
 * whitespace. A name the agent does not know stays plain text.
 */
function slashTokens(text: string, commands: ReadonlyMap<string, PromptCommand>): PromptToken[] {
  const tokens: PromptToken[] = [];
  for (const match of text.matchAll(SLASH_NAME)) {
    const command = commands.get(match[1]);
    if (!command) continue;
    const isAtStart = match.index === 0;
    if (!isAtStart && command.kind !== "skill") continue;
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
export function createPromptTokenizer(commands: readonly PromptCommand[]): PromptTokenizer {
  const byName = new Map(commands.map((command) => [command.name, command]));
  return (text) => {
    const files = fileMentionTokens(text);
    // A slash inside a quoted path is part of the path.
    const slashes = slashTokens(text, byName).filter((token) => !overlaps(token, files));
    return [...files, ...slashes].sort((a, b) => a.start - b.start);
  };
}
