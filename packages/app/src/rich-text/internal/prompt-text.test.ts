import { describe, expect, it } from "vitest";
import type { PromptToken } from "../prompt/types";
import { CORPUS_COMMANDS, EMPTY_COMMANDS, PROMPT_CORPUS } from "./fixtures/prompt-corpus";
import {
  createPromptLanguage,
  formatFileMention,
  hasPromptCommandCandidate,
  insertPromptCompletion,
  promptCompletion,
  promptTokenizerOf,
  readPromptTokens,
  type PromptPhase,
} from "./prompt-text";

const PHASES: readonly PromptPhase[] = ["editing", "sent"];
const language = createPromptLanguage(CORPUS_COMMANDS);

function sources(text: string, phase: PromptPhase = "editing"): string[] {
  return readPromptTokens(language, text, phase).map((token) => text.slice(token.start, token.end));
}

describe("prompt corpus", () => {
  for (const entry of PROMPT_CORPUS) {
    it(entry.name, () => {
      const read = createPromptLanguage(entry.commands ?? CORPUS_COMMANDS);
      expect(readPromptTokens(read, entry.source, "editing")).toEqual(entry.editing);
      expect(readPromptTokens(read, entry.source, "sent")).toEqual(entry.sent ?? entry.editing);
    });
  }
});

// A small deterministic generator, so every run reads the same texts.
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 48_271) % 2_147_483_647;
    return state / 2_147_483_647;
  };
}

const FRAGMENTS = [
  '@"',
  '"',
  "\\",
  "/",
  "@",
  "+",
  " ",
  "\t",
  "\n",
  "\r",
  "a",
  "é",
  "😀",
  "(",
  "compact",
  "review",
  "/review",
  "/compact ",
  '@"a b.ts"',
];

function randomPrompt(next: () => number): string {
  const length = Math.floor(next() * 24);
  return Array.from({ length }, () => FRAGMENTS[Math.floor(next() * FRAGMENTS.length)]).join("");
}

function hasFileAndName(tokens: readonly PromptToken[]): boolean {
  const files = tokens.filter((token) => token.kind === "file").length;
  return files > 0 && files < tokens.length;
}

describe("prompt tokens over generated text", () => {
  const next = random(1);
  const prompts = Array.from({ length: 4000 }, () => randomPrompt(next));

  it("include files beside names, and names that end the text", () => {
    const reads = prompts.map((source) => ({
      editing: readPromptTokens(language, source, "editing"),
      sent: readPromptTokens(language, source, "sent"),
    }));
    const mixed = reads.filter(({ editing }) => hasFileAndName(editing));
    const completedBySending = reads.filter(({ editing, sent }) => sent.length > editing.length);
    expect(mixed.length).toBeGreaterThan(20);
    expect(completedBySending.length).toBeGreaterThan(20);
  });

  for (const phase of PHASES) {
    it(`are sorted, disjoint, non-empty spans that rebuild the source while ${phase}`, () => {
      for (const source of prompts) {
        let end = 0;
        let rebuilt = "";
        for (const token of readPromptTokens(language, source, phase)) {
          expect(token.start, source).toBeGreaterThanOrEqual(end);
          expect(token.end, source).toBeGreaterThan(token.start);
          expect(token.end, source).toBeLessThanOrEqual(source.length);
          const slice = source.slice(token.start, token.end);
          expect(slice, source).not.toMatch(/[\r\n]/);
          rebuilt += source.slice(end, token.start) + slice;
          end = token.end;
        }
        expect(rebuilt + source.slice(end)).toBe(source);
      }
    });
  }

  it("differ between phases only by a name that ends the text", () => {
    for (const source of prompts) {
      const editing = readPromptTokens(language, source, "editing");
      const sent = readPromptTokens(language, source, "sent");
      expect(sent.slice(0, editing.length), source).toEqual(editing);
      const added = sent.slice(editing.length);
      expect(added.length, source).toBeLessThanOrEqual(1);
      for (const token of added) {
        expect(token.end, source).toBe(source.length);
        expect(token.kind, source).not.toBe("file");
      }
    }
  });

  it("stay the same when a space completes a sent message", () => {
    for (const source of prompts) {
      expect(readPromptTokens(language, `${source} `, "editing"), source).toEqual(
        readPromptTokens(language, source, "sent"),
      );
    }
  });
});

describe("dense text", () => {
  it("reads many alternating files and names in order", () => {
    // Large enough that comparing every name with every file would overrun the test timeout.
    const pairs = 100_000;
    const tokens = readPromptTokens(language, '@"a.ts" /review '.repeat(pairs), "sent");
    expect(tokens).toHaveLength(pairs * 2);
    expect(tokens.every((token, index) => token.kind === (index % 2 ? "skill" : "file"))).toBe(
      true,
    );
  });
});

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
      expect(readPromptTokens(language, text, "editing")).toMatchObject([
        { kind: "file", title: path },
      ]);
      expect(sources(text)).toEqual([formatFileMention(path)]);
    }
  });
});

describe("promptTokenizerOf", () => {
  it("reads as the editor does, with one identity per language", () => {
    const tokenize = promptTokenizerOf(language);
    expect(tokenize("/compact")).toEqual([]);
    expect(tokenize("/compact ")).toEqual(readPromptTokens(language, "/compact ", "editing"));
    expect(promptTokenizerOf(language)).toBe(tokenize);
    expect(promptTokenizerOf(createPromptLanguage(EMPTY_COMMANDS))).not.toBe(tokenize);
  });
});

/** The completion with the caret at `|`. */
function completionAt(marked: string) {
  const caret = marked.indexOf("|");
  return promptCompletion(marked.slice(0, caret) + marked.slice(caret + 1), caret);
}

describe("promptCompletion: files", () => {
  it("completes a mention at the start and in the middle of the text", () => {
    expect(completionAt("@src/components|")).toEqual({
      kind: "file",
      start: 0,
      end: 15,
      query: "src/components",
    });
    expect(completionAt("read @src/com| before merging")).toEqual({
      kind: "file",
      start: 5,
      end: 13,
      query: "src/com",
    });
  });

  it("completes right after punctuation", () => {
    for (const text of ["See (@read|", 'quote "@read|', "list,@read|"]) {
      expect(completionAt(text), text).toMatchObject({ kind: "file", query: "read" });
    }
  });

  it("completes a later mention after an email address", () => {
    expect(completionAt("user <12345+user@noreply.example.com> and also @file|")).toMatchObject({
      kind: "file",
      query: "file",
    });
  });

  it("reaches back over an at sign that is part of a word", () => {
    expect(completionAt("@pkg/a@1|")).toMatchObject({ kind: "file", start: 0, query: "pkg/a@1" });
  });

  it("completes nothing once the caret has left the mention", () => {
    expect(completionAt("please review @src/components now|")).toBeNull();
    expect(completionAt("@ |")).toBeNull();
    expect(completionAt("check @foo<bar>| end")).toBeNull();
    expect(completionAt("check @foo>|")).toBeNull();
    expect(completionAt('@"a.ts|')).toBeNull();
  });

  it("never completes an email address", () => {
    for (const text of [
      "alice@example.com|",
      "noreply+@example.com|",
      "noreply+tag@example.com|",
      "user <12345+user@noreply.example.com>|",
    ]) {
      expect(completionAt(text), text).toBeNull();
    }
  });
});

describe("promptCompletion: dense text", () => {
  it("passes over many at signs that are part of words", () => {
    // Reading the text after each of them would overrun the test timeout.
    const text = "a@".repeat(200_000);
    expect(promptCompletion(text, text.length)).toBeNull();
  });
});

describe("promptCompletion: commands and skills", () => {
  it("tells a name at the start from one inside the text", () => {
    expect(completionAt("/rew|")).toEqual({
      kind: "slash",
      start: 0,
      end: 4,
      query: "rew",
      position: "start",
    });
    expect(completionAt("use /tas| before implementation")).toEqual({
      kind: "slash",
      start: 4,
      end: 8,
      query: "tas",
      position: "inline",
    });
    expect(completionAt("\n/|")).toMatchObject({ position: "inline", query: "" });
  });

  it("completes nothing outside a name", () => {
    expect(completionAt("use /taste now|")).toBeNull();
    expect(completionAt("read /tmp/project|")).toBeNull();
    expect(completionAt("and/or|")).toBeNull();
    expect(completionAt("/it's|")).toBeNull();
    expect(completionAt("plain|")).toBeNull();
  });

  it("completes the file where a file and a name could both be", () => {
    expect(completionAt("/-@read|")).toMatchObject({ kind: "file", query: "read" });
    expect(completionAt("/a@read|")).toMatchObject({ kind: "slash", query: "a@read" });
  });

  it("keeps a caret outside the text within it", () => {
    expect(promptCompletion("/rew", 99)).toMatchObject({ end: 4, query: "rew" });
    expect(promptCompletion("/rew", -1)).toBeNull();
  });
});

describe("insertPromptCompletion", () => {
  it("writes a file mention and one space, with the caret after the space", () => {
    expect(
      insertPromptCompletion({
        text: "open @ap",
        range: { start: 5, end: 8 },
        choice: { kind: "file", path: "src/app.ts" },
      }),
    ).toEqual({ text: 'open @"src/app.ts" ', selection: { start: 19, end: 19 } });
  });

  it("keeps the whitespace that already follows the trigger", () => {
    expect(
      insertPromptCompletion({
        text: "use /tas before",
        range: { start: 4, end: 8 },
        choice: { kind: "slash", name: "taste" },
      }),
    ).toEqual({ text: "use /taste before", selection: { start: 11, end: 11 } });
  });

  it("keeps the caret on the token's line when a line break follows the trigger", () => {
    expect(
      insertPromptCompletion({
        text: "open @rea\nThen",
        range: { start: 5, end: 9 },
        choice: { kind: "file", path: "README.md" },
      }),
    ).toEqual({ text: 'open @"README.md" \nThen', selection: { start: 18, end: 18 } });
  });

  it("completes the token so the editor reads it", () => {
    const { text } = insertPromptCompletion({
      text: "/com",
      range: { start: 0, end: 4 },
      choice: { kind: "slash", name: "compact" },
    });
    expect(sources(text)).toEqual(["/compact"]);
  });
});

describe("hasPromptCommandCandidate", () => {
  it("finds a slash with a name begun at the start or after whitespace", () => {
    for (const text of ["/c", "go /review now", "a\n/x"]) {
      expect(hasPromptCommandCandidate(text), text).toBe(true);
    }
    for (const text of ["", "/", "/ x", "and/or", '/"x"', "//x"]) {
      expect(hasPromptCommandCandidate(text), text).toBe(false);
    }
  });
});
