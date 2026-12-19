import type { HighlightStyle, HighlightToken } from "@getpaseo/highlight/themes";
import { CODE_HIGHLIGHT_ROLES } from "react-native-enriched-markdown/src/codeHighlightRoles";
import type { Spec as NativeHighlighter } from "react-native-enriched-markdown/src/NativeCodeHighlighter";
import type { HighlightEngine, HighlightStep } from "./highlight-cache";

// Hermes has no WebAssembly, so iOS and Android highlight with the Tree-sitter grammars compiled
// into the app. The native module reads source and returns spans; file names and lines are read
// here.

/** The grammar a file extension is read with. A build may leave some of them out. */
const LANGUAGE_BY_EXTENSION = new Map(
  Object.entries({
    bash: "bash",
    c: "c",
    cc: "cpp",
    cjs: "javascript",
    cpp: "cpp",
    cs: "csharp",
    css: "css",
    cts: "typescript",
    cxx: "cpp",
    gemspec: "ruby",
    go: "go",
    // A `.h` header may hold C++, whose keywords C would leave plain.
    h: "cpp",
    hpp: "cpp",
    htm: "html",
    html: "html",
    hxx: "cpp",
    java: "java",
    jbuilder: "ruby",
    js: "javascript",
    json: "json",
    jsx: "jsx",
    m: "cpp",
    md: "markdown",
    mdx: "markdown",
    mjs: "javascript",
    mm: "cpp",
    mts: "typescript",
    php: "php",
    podspec: "ruby",
    py: "python",
    rake: "ruby",
    rb: "ruby",
    rbw: "ruby",
    rs: "rust",
    ru: "ruby",
    scss: "css",
    sh: "bash",
    swift: "swift",
    thor: "ruby",
    ts: "typescript",
    tsx: "tsx",
    yaml: "yaml",
    yml: "yaml",
    zsh: "bash",
  }),
);

const RUBY_FILENAMES = new Set([
  "Appfile",
  "Berksfile",
  "Brewfile",
  "Capfile",
  "Dangerfile",
  "Fastfile",
  "Gemfile",
  "Guardfile",
  "Podfile",
  "Rakefile",
  "Thorfile",
  "Vagrantfile",
]);

/** Lines turned into tokens per step, so a large file leaves frames free. */
const LINES_PER_STEP = 200;

/** `filename` may be a path or a bare extension, as code fences pass it. */
function extensionOf(filename: string): string {
  const basename = filename.slice(
    Math.max(filename.lastIndexOf("/"), filename.lastIndexOf("\\")) + 1,
  );
  const dot = basename.lastIndexOf(".");
  if (dot === -1 && basename !== filename) return "";
  return basename.slice(dot + 1).toLowerCase();
}

function languageOf(filename: string): string | null {
  const basename = filename.slice(filename.lastIndexOf("/") + 1);
  if (RUBY_FILENAMES.has(basename)) return "ruby";
  return LANGUAGE_BY_EXTENSION.get(extensionOf(filename)) ?? null;
}

/** A diff colors whole lines, so it needs no grammar. */
function isDiff(filename: string): boolean {
  const extension = extensionOf(filename);
  return extension === "diff" || extension === "patch";
}

function diffLine(line: string): HighlightToken[] {
  if (line.startsWith("+")) return [{ text: line, style: "diffAddition" }];
  if (line.startsWith("-")) return [{ text: line, style: "diffDeletion" }];
  if (line.startsWith("@@")) return [{ text: line, style: "meta" }];
  return [{ text: line, style: null }];
}

function plainLines(lines: string[]): HighlightToken[][] {
  return lines.map((line) => [{ text: line, style: null }]);
}

/**
 * Cuts `code` into the tokens of each line. `spans` are the module's `[start, end, role]` triplets,
 * ordered and apart; the text between them is plain.
 */
function* linesOfSpans(
  code: string,
  spans: number[],
): Generator<undefined, HighlightToken[][], void> {
  const rows: HighlightToken[][] = [[]];
  let lineEnd = code.indexOf("\n");
  let written = 0;

  function append(to: number, style: HighlightStyle | null) {
    if (to > written) rows[rows.length - 1].push({ text: code.slice(written, to), style });
    written = to;
  }

  function* writeTo(to: number, style: HighlightStyle | null) {
    while (lineEnd !== -1 && lineEnd < to) {
      append(lineEnd, style);
      if (rows[rows.length - 1].length === 0) rows[rows.length - 1].push({ text: "", style: null });
      rows.push([]);
      written = lineEnd + 1;
      lineEnd = code.indexOf("\n", written);
      if (rows.length % LINES_PER_STEP === 0) yield;
    }
    append(to, style);
  }

  for (let index = 0; index < spans.length; index += 3) {
    yield* writeTo(spans[index], null);
    yield* writeTo(spans[index + 1], CODE_HIGHLIGHT_ROLES[spans[index + 2]] ?? null);
  }
  yield* writeTo(code.length, null);
  if (rows[rows.length - 1].length === 0) rows[rows.length - 1].push({ text: "", style: null });
  return rows;
}

function drain(steps: Generator<unknown, HighlightToken[][], void>): HighlightToken[][] {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

function createNativeHighlightEngine(native: NativeHighlighter): HighlightEngine {
  function highlightNow(code: string, language: string): HighlightToken[][] {
    const spans = native.highlightCode(code, language);
    return spans ? drain(linesOfSpans(code, spans)) : plainLines(code.split("\n"));
  }

  function highlightCode(code: string, filename: string): HighlightToken[][] {
    if (isDiff(filename)) return code.split("\n").map(diffLine);
    const language = languageOf(filename);
    return language ? highlightNow(code, language) : plainLines(code.split("\n"));
  }

  function* highlightCodeInSteps(
    code: string,
    filename: string,
    options: { firstLines?: number } = {},
  ): Generator<HighlightStep, HighlightToken[][], void> {
    const language = languageOf(filename);
    if (!language || !native.isLanguageSupported(language)) return highlightCode(code, filename);

    const lines = code.split("\n");
    const firstLines = options.firstLines ?? 0;
    // Highlighting a prefix first parses it twice; it pays only when it is a small share.
    if (firstLines > 0 && firstLines < lines.length / 2) {
      const prefix = highlightNow(lines.slice(0, firstLines).join("\n"), language);
      yield [...prefix, ...plainLines(lines.slice(firstLines))];
    }

    let spans: number[] | null = null;
    yield native.highlightSource(code, language).then(
      (result) => {
        spans = result;
        return undefined;
      },
      (error: unknown) => {
        console.warn("[highlight] Failed to highlight a file", error);
      },
    );
    return spans ? yield* linesOfSpans(code, spans) : plainLines(lines);
  }

  function isLanguageSupported(filename: string): boolean {
    if (isDiff(filename)) return true;
    const language = languageOf(filename);
    return language !== null && native.isLanguageSupported(language);
  }

  return { highlightCode, highlightCodeInSteps, isLanguageSupported };
}

export function loadHighlightEngine(
  importNative: () => Promise<{ default: NativeHighlighter }> = () =>
    import("react-native-enriched-markdown/src/NativeCodeHighlighter"),
): Promise<HighlightEngine> {
  return importNative().then((module) => createNativeHighlightEngine(module.default));
}
