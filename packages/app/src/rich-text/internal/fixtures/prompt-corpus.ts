import type { PromptToken } from "../../prompt/types";
import type { PromptCommands } from "../prompt-text";

// Prompt strings and the tokens each must read as. The expectations are written out by hand, so
// every surface that shows a prompt can be held to the same outside answer.

/** A catalog as the app builds one: aliases listed by name, and one name shadowed at the start. */
export const CORPUS_COMMANDS: PromptCommands = {
  atStart: [
    { name: "compact", kind: "command" },
    { name: "prompts:ship-it", kind: "command" },
    { name: "exit", kind: "command" },
    { name: "q", kind: "command" },
    // A plugin command holds `/review` at the start; the agent's skill holds it after text.
    { name: "review", kind: "command" },
  ],
  inline: [{ name: "review", kind: "skill" }],
};

export const EMPTY_COMMANDS: PromptCommands = { atStart: [], inline: [] };

export interface PromptCorpusCase {
  name: string;
  source: string;
  /** Defaults to `CORPUS_COMMANDS`. */
  commands?: PromptCommands;
  /** What the editor shows while the text is typed. */
  editing: readonly PromptToken[];
  /** Only where a sent message reads differently. */
  sent?: readonly PromptToken[];
}

/** A token written as its offset and source, from which its end follows. */
function file(start: number, source: string, label: string, title: string): PromptToken {
  return { kind: "file", start, end: start + source.length, label, title };
}

function command(start: number, source: string): PromptToken {
  return { kind: "command", start, end: start + source.length, label: source, title: source };
}

function skill(start: number, source: string): PromptToken {
  return { kind: "skill", start, end: start + source.length, label: source, title: source };
}

export const PROMPT_CORPUS: readonly PromptCorpusCase[] = [
  {
    name: "a file mention shows its basename and keeps the path",
    source: 'Read @"docs/release notes.md"',
    editing: [file(5, '@"docs/release notes.md"', "release notes.md", "docs/release notes.md")],
  },
  {
    name: "a directory is named by its last segment",
    source: '@"src/components/"',
    editing: [file(0, '@"src/components/"', "components", "src/components/")],
  },
  {
    name: "a slash and space inside a quoted path belong to the path",
    source: '@"dir /review notes/a.ts"',
    editing: [file(0, '@"dir /review notes/a.ts"', "a.ts", "dir /review notes/a.ts")],
  },
  {
    name: "a known name inside a path is not a second token",
    source: '@"docs /review notes.md" /review ',
    editing: [
      file(0, '@"docs /review notes.md"', "review notes.md", "docs /review notes.md"),
      skill(25, "/review"),
    ],
  },
  {
    name: "escaped quotes",
    source: '@"a\\"b.md"',
    editing: [file(0, '@"a\\"b.md"', 'a"b.md', 'a"b.md')],
  },
  {
    name: "escaped backslashes are not path separators",
    source: '@"docs/draft\\\\final.md"',
    editing: [file(0, '@"docs/draft\\\\final.md"', "draft\\final.md", "docs/draft\\final.md")],
  },
  {
    name: "the first unescaped quote ends a mention",
    source: '@"a\\"b" @"c"d"',
    editing: [file(0, '@"a\\"b"', 'a"b', 'a"b'), file(8, '@"c"', "c", "c")],
  },
  { name: "a word before the at sign", source: 'mail user@"example.com" a@"b"', editing: [] },
  { name: "a plus before the at sign", source: 'a+@"b"', editing: [] },
  {
    name: "punctuation and non-ASCII letters before the at sign",
    source: '(@"a") é@"b"',
    editing: [file(1, '@"a"', "a", "a"), file(8, '@"b"', "b", "b")],
  },
  { name: "unquoted, empty and unfinished mentions", source: '@src/a.ts @"" @"open', editing: [] },
  { name: "a line feed inside quotes", source: '@"line\nbreak"', editing: [] },
  { name: "a carriage return inside quotes", source: '@"line\rbreak"', editing: [] },
  { name: "a CRLF inside quotes", source: '@"line\r\nbreak"', editing: [] },
  { name: "an escaped carriage return inside quotes", source: '@"line\\\rbreak"', editing: [] },
  {
    name: "tokens on CRLF lines keep their offsets",
    source: '@"a"\r\n/review\r\n@"b"',
    editing: [file(0, '@"a"', "a", "a"), skill(6, "/review"), file(15, '@"b"', "b", "b")],
  },
  {
    name: "offsets are UTF-16 units",
    source: '😀 @"é/🙂.ts" /review ',
    editing: [file(3, '@"é/🙂.ts"', "🙂.ts", "é/🙂.ts"), skill(14, "/review")],
  },
  {
    name: "right-to-left text",
    source: 'اقرأ @"ملفات/ملاحظات.md" /review الآن',
    editing: [file(5, '@"ملفات/ملاحظات.md"', "ملاحظات.md", "ملفات/ملاحظات.md"), skill(25, "/review")],
  },
  {
    name: "adjacent tokens",
    source: '@"a"@"b" /review\n/review ',
    editing: [
      file(0, '@"a"', "a", "a"),
      file(4, '@"b"', "b", "b"),
      skill(9, "/review"),
      skill(17, "/review"),
    ],
  },
  {
    name: "a name right after a closing quote",
    source: '@"a"/review ',
    editing: [file(0, '@"a"', "a", "a")],
  },
  {
    name: "code and markdown keep the same grammar",
    source: '`@"src/a.ts"` **bold** [x](url) https://x/y git diff src/a_b.ts <b>x</b>',
    editing: [file(1, '@"src/a.ts"', "a.ts", "src/a.ts")],
  },
  {
    name: "a command at the start",
    source: "/compact now",
    editing: [command(0, "/compact")],
  },
  {
    name: "a name with punctuation",
    source: "/prompts:ship-it\tgo",
    editing: [command(0, "/prompts:ship-it")],
  },
  {
    name: "an alias",
    source: "/q ",
    editing: [command(0, "/q")],
  },
  {
    name: "a shadowed name reads by where it is typed",
    source: "/review and /review again",
    editing: [command(0, "/review"), skill(12, "/review")],
  },
  { name: "a start-only command after text", source: "go /compact now", editing: [] },
  { name: "a command on a later line", source: "\n/compact now", editing: [] },
  {
    name: "unknown, joined and punctuated names",
    source: "/unknown and/review /review, x",
    editing: [],
  },
  { name: "a path is not a name", source: "/tmp/x /compact/ ", editing: [] },
  {
    name: "a start name at the end of the text",
    source: "/compact",
    editing: [],
    sent: [command(0, "/compact")],
  },
  {
    name: "an inline name at the end of the text",
    source: "go /review",
    editing: [],
    sent: [skill(3, "/review")],
  },
  {
    name: "a start-only name at the end of the text after words",
    source: "go /compact",
    editing: [],
  },
  { name: "a longer unknown name at the end", source: "/compactly", editing: [] },
  {
    name: "a name ending a quoted path at the end of the text",
    source: '@"a /review"',
    editing: [file(0, '@"a /review"', "review", "a /review")],
  },
  {
    name: "a name ending an unfinished quote",
    source: '@"a /review',
    editing: [],
    sent: [skill(4, "/review")],
  },
  {
    name: "no commands reads only files",
    source: '/compact /review @"a.ts" /review',
    commands: EMPTY_COMMANDS,
    editing: [file(17, '@"a.ts"', "a.ts", "a.ts")],
  },
  { name: "empty text", source: "", editing: [] },
];
