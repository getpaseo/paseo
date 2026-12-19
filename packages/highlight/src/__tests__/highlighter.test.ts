import { createRequire } from "node:module";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  highlightCodeWithBudget,
  highlightCode,
  highlightCodeInSteps,
  highlightLine,
  isLanguageSupported,
  getSupportedExtensions,
  HIGHLIGHT_MAX_SOURCE_BYTES,
  type HighlightStyle,
  type HighlightToken,
} from "../index.js";
import { getSupportedExtensions as getEditorExtensions } from "../grammars.js";
import { PLAIN_SCOPES, ROLE_SCOPES } from "../scope-roles.js";

function styleOf(lines: HighlightToken[][], text: string): HighlightStyle | null | undefined {
  return lines.flat().find((token) => token.text === text)?.style;
}

function textOf(lines: HighlightToken[][]): string {
  return lines.map((line) => line.map((token) => token.text).join("")).join("\n");
}

const RUBY_FILE_NAMES = [
  "Gemfile",
  "Rakefile",
  "Guardfile",
  "Capfile",
  "Podfile",
  "Vagrantfile",
  "Brewfile",
  "Berksfile",
  "Thorfile",
  "Fastfile",
  "Appfile",
  "Dangerfile",
];

describe("language lookup", () => {
  it("supports every extension the web editor supports", () => {
    const unsupported = getEditorExtensions().filter((ext) => !isLanguageSupported(`a.${ext}`));

    expect(unsupported).toEqual([]);
    expect(getSupportedExtensions()).toEqual(expect.arrayContaining(getEditorExtensions()));
  });

  it.each(["rbw", "rake", "gemspec", "ru", "jbuilder", "podspec", "thor"])(
    "highlights .%s as Ruby",
    (extension) => {
      const code = 'def greet\n  "hi"\nend';

      expect(highlightCode(code, `a.${extension}`)).toEqual(highlightCode(code, "a.rb"));
    },
  );

  it.each(RUBY_FILE_NAMES)("highlights a file named %s as Ruby", (name) => {
    const code = 'gem "rails" # web';

    expect(highlightCode(code, `app/${name}`)).toEqual(highlightCode(code, "a.rb"));
    expect(highlightCode(code, name)).toEqual(highlightCode(code, "a.rb"));
  });

  it.each([
    ["config/service.conf", "a.ini", "[db]\nhost = localhost"],
    ["paper.sty", "a.tex", "\\usepackage{x} % c"],
    ["article.cls", "a.tex", "\\usepackage{x} % c"],
    ["app/CMakeLists.txt", "a.cmake", "project(Paseo) # c"],
    ["docker/DOCKERFILE", "a.dockerfile", "FROM alpine"],
    ["src/Makefile", "a.makefile", "all: build # c"],
    ["GNUmakefile", "a.makefile", "all: build # c"],
  ])("highlights %s like %s", (file, sameAs, code) => {
    expect(highlightCode(code, file)).toEqual(highlightCode(code, sameAs));
    expect(
      highlightCode(code, file)
        .flat()
        .some((token) => token.style !== null),
    ).toBe(true);
  });

  it.each([
    "test.xyz",
    "test.txt",
    "notes.text",
    "src/ts",
    "bin/bash",
    "gemfile",
    "Gemfile.lock",
    "cmakelists.txt",
    "notes.constructor",
    "notes.__proto__",
    "noext",
  ])("leaves %s plain", (file) => {
    expect(isLanguageSupported(file)).toBe(false);
    expect(highlightCode("const a = 1;\nb", file)).toEqual([
      [{ text: "const a = 1;", style: null }],
      [{ text: "b", style: null }],
    ]);
  });
});

describe("syntax roles", () => {
  it.each<[string, string, [string, HighlightStyle | null][]]>([
    [
      "view.tsx",
      'const el = <HeaderBadge title="x"><div className="a">hi</div></HeaderBadge>;',
      [
        ["const", "keyword"],
        ["HeaderBadge", "class"],
        ["div", "tag"],
        ["title", "attribute"],
        ['"x"', "string"],
        ["hi", null],
      ],
    ],
    [
      "a.ts",
      '// note\nexport function greet(name: string) { return Math.max(name.length, 42); }\nclass A {}\nconst r = /a+/g; const t = "a\\n"; const ok = true;',
      [
        ["// note", "comment"],
        ["export", "keyword"],
        ["greet", "function"],
        ["name", "variable"],
        ["string", "type"],
        ["return", "keyword"],
        ["length", "property"],
        ["42", "number"],
        ["(", "punctuation"],
        ["A", "class"],
        ["=", "operator"],
        ["/a+/g", "regexp"],
        ["\\n", "escape"],
        ["true", "literal"],
      ],
    ],
    [
      "a.py",
      "def hello():\n    pass",
      [
        ["def", "keyword"],
        ["hello", "definition"],
      ],
    ],
    [
      "README.md",
      "# Head\n[x](http://a.b)",
      [
        ["# Head", "heading"],
        ["x", "link"],
        ["http://a.b", "link"],
      ],
    ],
    [
      "a.css",
      ".a > #b:hover { color: red; }",
      [
        [".a", "class"],
        ["#b", "attribute"],
        [":hover", "meta"],
        ["color", "property"],
      ],
    ],
  ])("colors %s", (file, code, expected) => {
    const lines = highlightCode(code, file);

    for (const [text, style] of expected) {
      expect([text, styleOf(lines, text)]).toEqual([text, style]);
    }
  });

  it("leaves whitespace between code tokens unstyled", () => {
    expect(highlightCode("const a = 1;", "a.ts")[0].slice(0, 3)).toEqual([
      { text: "const", style: "keyword" },
      { text: " ", style: null },
      { text: "a", style: "variable" },
    ]);
  });

  it("decides a role for every scope Pierre can emit", async () => {
    const manifest = createRequire(import.meta.url).resolve("@pierre/highlights/package.json");
    const file = path.join(path.dirname(manifest), "dist/token-types.js");
    const scopes = (await import(pathToFileURL(file).href)).default as string[];

    const listed = [...Object.values(ROLE_SCOPES).flat(), ...PLAIN_SCOPES];

    expect(listed.sort()).toEqual([...scopes].sort());
  });
});

describe("new languages", () => {
  it.each<[string, string, string, HighlightStyle]>([
    ["main.zig", 'const std = @import("std");', "const", "keyword"],
    ["schema.graphql", "query User { id }", "query", "keyword"],
    ["schema.prisma", "model User {\n  id Int @id\n}", "@id", "attribute"],
    ["Makefile", "all: build", "all", "function"],
  ])("highlights %s", (file, code, text, style) => {
    expect(styleOf(highlightCode(code, file), text)).toBe(style);
  });
});

describe("C headers", () => {
  it("highlights C++ declarations in .h files", () => {
    const lines = highlightCode("namespace a { class Foo { public: virtual ~Foo(); }; }", "foo.h");

    for (const keyword of ["namespace", "class", "public", "virtual"]) {
      expect([keyword, styleOf(lines, keyword)]).toEqual([keyword, "keyword"]);
    }
  });
});

describe("unified diffs", () => {
  it.each(["changes.diff", "bug.patch", "diff", "patch"])("colors whole lines in %s", (target) => {
    const code = [
      "diff --git a/app.py b/app.py",
      "index 1111111..2222222 100644",
      "--- a/app.py",
      "+++ b/app.py",
      "@@ -1,3 +1,3 @@ def greet():",
      " print('hello')",
      "",
      "-old = 1  ",
      "+new = 2  ",
    ].join("\n");

    expect(highlightCode(code, target)).toEqual([
      [{ text: "diff --git a/app.py b/app.py", style: null }],
      [{ text: "index 1111111..2222222 100644", style: null }],
      [{ text: "--- a/app.py", style: "diffDeletion" }],
      [{ text: "+++ b/app.py", style: "diffAddition" }],
      [{ text: "@@ -1,3 +1,3 @@ def greet():", style: "meta" }],
      [{ text: " print('hello')", style: null }],
      [{ text: "", style: null }],
      [{ text: "-old = 1  ", style: "diffDeletion" }],
      [{ text: "+new = 2  ", style: "diffAddition" }],
    ]);
  });
});

describe("text round-trip", () => {
  const awkward = [
    "const a = 1;\r",
    "let b\rc = `multi",
    "\tline`; // é 😀 \uD800 \u0000 end",
    "\uFEFF",
    "",
    "   ",
    `x = "${"y".repeat(5000)}"`,
    "",
  ].join("\n");

  it.each([
    "a.ts",
    "a.tsx",
    "a.py",
    "a.rs",
    "a.go",
    "a.html",
    "a.md",
    "a.sql",
    "a.yaml",
    "a.json",
    "a.rb",
    "a.diff",
    "a.vue",
    "a.svelte",
    "a.astro",
    "a.tf",
    "a.xyz",
  ])("returns the source text of %s unchanged", (file) => {
    const lines = highlightCode(awkward, file);

    expect(lines).toHaveLength(awkward.split("\n").length);
    expect(textOf(lines)).toBe(awkward);
    expect(lines.every((line) => line.length > 0)).toBe(true);
  });

  it("returns a single empty line for empty input", () => {
    expect(highlightCode("", "test.ts")).toEqual([[{ text: "", style: null }]]);
  });
});

/** Runs a stepped highlight to the end, keeping its progress lines and counting its steps. */
function drive(steps: Generator<HighlightToken[][] | undefined, HighlightToken[][], void>) {
  const progress: HighlightToken[][][] = [];
  let count = 0;
  let step = steps.next();
  while (!step.done) {
    count++;
    if (step.value) progress.push(step.value);
    step = steps.next();
  }
  return { count, progress, result: step.value };
}

describe("highlightCodeInSteps", () => {
  const line = (index: number) => `const item${index} = ${index};`;

  it("splits a large file into bounded steps with the same result", () => {
    const code = Array.from({ length: 2000 }, (_, index) => line(index)).join("\n");
    const { count, progress, result } = drive(highlightCodeInSteps(code, "large.ts"));

    expect(count).toBeGreaterThan(5);
    expect(progress).toEqual([]);
    expect(result).toEqual(highlightCode(code, "large.ts"));
  });

  it("highlights the first lines first, then the whole file", () => {
    const code = Array.from({ length: 1000 }, (_, index) => line(index)).join("\n");
    const full = highlightCode(code, "large.ts");
    const { progress, result } = drive(highlightCodeInSteps(code, "large.ts", { firstLines: 100 }));

    expect(progress).toHaveLength(1);
    expect(progress[0]).toHaveLength(1000);
    expect(progress[0].slice(0, 100)).toEqual(full.slice(0, 100));
    expect(progress[0][100]).toEqual([{ text: line(100), style: null }]);
    expect(result).toEqual(full);
  });

  it("highlights the whole file at once when the first lines are most of it", () => {
    const code = [0, 1, 2].map(line).join("\n");
    const { progress } = drive(highlightCodeInSteps(code, "large.ts", { firstLines: 2 }));

    expect(progress).toEqual([]);
  });

  it("keeps a multi-line token across steps", () => {
    // The leading line puts a comment across every even-numbered step boundary.
    const code = [
      "const first = 0;",
      ...Array.from({ length: 1000 }, (_, index) => `/* block ${index}\n comment */`),
    ].join("\n");
    const { result } = drive(highlightCodeInSteps(code, "large.ts"));

    const continuations = result.filter((_, index) => index > 0 && index % 2 === 0);
    expect(continuations).toEqual(
      continuations.map(() => [{ text: " comment */", style: "comment" }]),
    );
    expect(textOf(result)).toBe(code);
  });
});

describe("highlightLine", () => {
  it("highlights a single line", () => {
    expect(highlightLine("const x = 1;", "test.js")[0]).toEqual({
      text: "const",
      style: "keyword",
    });
  });

  it("returns unhighlighted token for unsupported files", () => {
    expect(highlightLine("hello", "test.xyz")).toEqual([{ text: "hello", style: null }]);
  });
});

describe("highlightCodeWithBudget", () => {
  const largeSource = "const value = Math.max(42, 7);\n".repeat(24_000);

  it("yields to the event loop while producing identical output", async () => {
    const expected = JSON.stringify(highlightCode(largeSource, "file.ts"));
    let turns = 0;

    const actual = await highlightCodeWithBudget(largeSource, "file.ts", {
      yieldToEventLoop: async () => {
        turns++;
        await setImmediate();
      },
    });

    expect(turns).toBeGreaterThan(0);
    expect(JSON.stringify(actual)).toBe(expected);
  });

  it("budgets UTF-8 bytes before parsing, including multibyte text", async () => {
    for (const code of [
      "é".repeat(HIGHLIGHT_MAX_SOURCE_BYTES / 2 + 1),
      "a".repeat(HIGHLIGHT_MAX_SOURCE_BYTES + 1),
    ]) {
      expect(
        await highlightCodeWithBudget(code, "file.ts", { yieldToEventLoop: setImmediate }),
      ).toBeNull();
    }
  });

  it("stops when cancelled between event-loop turns", async () => {
    const controller = new AbortController();

    const result = await highlightCodeWithBudget(largeSource, "file.ts", {
      yieldToEventLoop: async () => {
        controller.abort();
      },
      signal: controller.signal,
    });

    expect(result).toBeNull();
  });
});
