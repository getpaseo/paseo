import { describe, expect, it } from "vitest";
import {
  createPromptTokenizer,
  formatFileMention,
  insertPickedToken,
  NO_PROMPT_COMMANDS,
  type PromptCommand,
  type PromptCommands,
} from "./prompt-tokens";

const REVIEW_SKILL: PromptCommand = { name: "review", kind: "skill" };

const COMMANDS: PromptCommands = {
  atStart: [
    { name: "compact", kind: "command" },
    REVIEW_SKILL,
    { name: "prompts:ship-it", kind: "command" },
  ],
  inline: [REVIEW_SKILL],
};

const tokenize = createPromptTokenizer(COMMANDS);

/** Each token as its source text, the way the prompt string holds it. */
function sources(text: string, tokenizer = tokenize): string[] {
  return tokenizer(text).map((token) => text.slice(token.start, token.end));
}

describe("formatFileMention", () => {
  it("quotes a relative path after an at sign", () => {
    expect(formatFileMention("src/app.ts")).toBe('@"src/app.ts"');
  });

  it("escapes quotes and backslashes", () => {
    expect(formatFileMention('docs/a "b".md')).toBe('@"docs/a \\"b\\".md"');
    expect(formatFileMention("src\\win\\path.ts")).toBe('@"src\\\\win\\\\path.ts"');
  });

  it("reads back as one file token whose title is the path", () => {
    for (const path of [
      "README.md",
      "my docs/notes.md",
      'a "quoted" name',
      "back\\slash\\",
      "é/🙂.ts",
    ]) {
      const text = `see ${formatFileMention(path)} now`;
      const [token] = tokenize(text);
      expect(token).toMatchObject({ kind: "file", title: path });
      expect(text.slice(token.start, token.end)).toBe(formatFileMention(path));
    }
  });
});

describe("createPromptTokenizer: files", () => {
  it("shows the basename and keeps the full path as the title", () => {
    expect(tokenize('@"src/components/chat.tsx"')).toEqual([
      {
        kind: "file",
        start: 0,
        end: 26,
        label: "chat.tsx",
        title: "src/components/chat.tsx",
      },
    ]);
  });

  it("counts a mention at the start, after a space and after a line break", () => {
    expect(sources('@"a" x @"b"\n@"c"')).toEqual(['@"a"', '@"b"', '@"c"']);
  });

  it("names a directory by its last segment", () => {
    expect(tokenize('@"src/components/"')[0]).toMatchObject({ label: "components" });
  });

  it("labels a file by its last segment, where the daemon's paths use slashes only", () => {
    expect(tokenize('@"docs/draft\\\\final.md"')[0]).toMatchObject({ label: "draft\\final.md" });
  });

  it("reads a mention right after punctuation, as the file picker opens there", () => {
    expect(tokenize('See (@"src/app.ts") now').map((token) => token.label)).toEqual(["app.ts"]);
  });

  it("never reads an email address or a word-attached at sign as a mention", () => {
    expect(tokenize('mail user@"example.com" or a@"b"')).toEqual([]);
  });

  it("leaves an unquoted or unterminated mention as text", () => {
    expect(tokenize('@README.md @"open')).toEqual([]);
    expect(tokenize('@"" @"line\nbreak"')).toEqual([]);
  });

  it("ends a mention at the first unescaped quote", () => {
    expect(sources('@"a\\"b" @"c"d"')).toEqual(['@"a\\"b"', '@"c"']);
  });
});

describe("createPromptTokenizer: commands and skills", () => {
  it("reads a known command at the very start, followed by whitespace", () => {
    expect(tokenize("/compact now")).toEqual([
      { kind: "command", start: 0, end: 8, label: "/compact", title: "/compact" },
    ]);
    expect(sources("/prompts:ship-it\tgo")).toEqual(["/prompts:ship-it"]);
  });

  it("needs the whitespace that completes the name", () => {
    expect(tokenize("/compact")).toEqual([]);
    expect(tokenize("/compactly ")).toEqual([]);
  });

  it("reads a name as what it names where it is typed", () => {
    const shared = createPromptTokenizer({
      atStart: [{ name: "review", kind: "command" }],
      inline: [REVIEW_SKILL],
    });
    expect(shared("/review now")[0]).toMatchObject({ kind: "command", label: "/review" });
    expect(shared("please /review now")[0]).toMatchObject({ kind: "skill", label: "/review" });
  });

  it("leaves a command anywhere but the start as text", () => {
    expect(tokenize("run /compact now")).toEqual([]);
    expect(tokenize("\n/compact now")).toEqual([]);
  });

  it("reads a known skill at the start or after whitespace", () => {
    expect(tokenize("/review this")[0]).toMatchObject({ kind: "skill", label: "/review" });
    expect(sources("please /review this\n/review that")).toEqual(["/review", "/review"]);
  });

  it("never reads a skill joined to a word", () => {
    expect(tokenize("and/review this")).toEqual([]);
  });

  it("leaves an unknown name as text", () => {
    expect(tokenize("/unknown thing")).toEqual([]);
  });

  it("reads no command or skill without a command list", () => {
    const filesOnly = createPromptTokenizer(NO_PROMPT_COMMANDS);
    expect(sources('/compact /review @"a.ts" ', filesOnly)).toEqual(['@"a.ts"']);
  });

  it("keeps a slash inside a quoted path part of the path", () => {
    expect(sources('@"docs /review notes.md" ')).toEqual(['@"docs /review notes.md"']);
  });
});

describe("createPromptTokenizer: tokens", () => {
  it("returns sorted tokens that never overlap or cross a line", () => {
    const text = '/compact @"a.ts" /review @"b c.ts"\n/review @"d.ts"';
    expect(sources(text)).toEqual([
      "/compact",
      '@"a.ts"',
      "/review",
      '@"b c.ts"',
      "/review",
      '@"d.ts"',
    ]);
    // The line break sits at offset 34, between the fourth and fifth tokens.
    expect(tokenize(text).map((token) => [token.start, token.end])).toEqual([
      [0, 8],
      [9, 16],
      [17, 24],
      [25, 34],
      [35, 42],
      [43, 50],
    ]);
  });
});

describe("insertPickedToken", () => {
  it("puts the token and one space over the typed trigger, with the caret after the space", () => {
    expect(
      insertPickedToken({ text: "open @ap", range: { start: 5, end: 8 }, token: '@"src/app.ts"' }),
    ).toEqual({
      text: 'open @"src/app.ts" ',
      selection: { start: 19, end: 19 },
    });
  });

  it("keeps the whitespace that already follows the trigger", () => {
    expect(
      insertPickedToken({ text: "use /tas before", range: { start: 4, end: 8 }, token: "/taste" }),
    ).toEqual({
      text: "use /taste before",
      selection: { start: 11, end: 11 },
    });
  });

  it("keeps the caret on the token's line when a line break follows the trigger", () => {
    expect(
      insertPickedToken({
        text: "open @rea\nThen",
        range: { start: 5, end: 9 },
        token: '@"README.md"',
      }),
    ).toEqual({
      text: 'open @"README.md" \nThen',
      selection: { start: 18, end: 18 },
    });
  });

  it("completes the token so it reads as a pill", () => {
    const { text } = insertPickedToken({
      text: "/com",
      range: { start: 0, end: 4 },
      token: "/compact",
    });
    expect(sources(text)).toEqual(["/compact"]);
  });
});
