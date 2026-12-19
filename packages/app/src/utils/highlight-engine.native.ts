import {
  createLanguageRegistry,
  diffLine,
  filenameAliases,
  LineTokenWriter,
  plainLine,
  previewLineCount,
  previewOf,
} from "@getpaseo/highlight/rules";
import type { HighlightToken } from "@getpaseo/highlight/themes";
import type { CodeHighlighter, CodeHighlightSpan } from "react-native-enriched-markdown";
import type { HighlightEngine, HighlightStep } from "./highlight-cache";

// Hermes has no WebAssembly, so iOS and Android highlight with the Tree-sitter grammars compiled
// into the app. The native module reads source; file names and diffs are read here, by the rules
// the other highlighters follow.

function named(language: string): () => string {
  return () => language;
}

// A build may leave some of these grammars out, so the module has the last word.
const aliases = filenameAliases<string>({
  cpp: named("cpp"),
  ruby: named("ruby"),
  ini: named("ini"),
  diff: named("diff"),
  latex: named("latex"),
  cmake: named("cmake"),
  dockerfile: named("dockerfile"),
});

const registry = createLanguageRegistry({
  byExtension: {
    bash: named("bash"),
    c: named("c"),
    cc: named("cpp"),
    cjs: named("javascript"),
    cpp: named("cpp"),
    cs: named("csharp"),
    css: named("css"),
    cts: named("typescript"),
    cxx: named("cpp"),
    diff: named("diff"),
    go: named("go"),
    hpp: named("cpp"),
    htm: named("html"),
    html: named("html"),
    hxx: named("cpp"),
    java: named("java"),
    js: named("javascript"),
    json: named("json"),
    jsx: named("jsx"),
    m: named("cpp"),
    md: named("markdown"),
    mdx: named("markdown"),
    mjs: named("javascript"),
    mm: named("cpp"),
    mts: named("typescript"),
    php: named("php"),
    py: named("python"),
    rb: named("ruby"),
    rs: named("rust"),
    scss: named("css"),
    sh: named("bash"),
    swift: named("swift"),
    ts: named("typescript"),
    tsx: named("tsx"),
    yaml: named("yaml"),
    yml: named("yaml"),
    zsh: named("bash"),
    ...aliases.byExtension,
  },
  byFilename: aliases.byFilename,
  byFilenameIgnoringCase: aliases.byFilenameIgnoringCase,
});

/** Spans turned into tokens per step, so a large file leaves frames free. */
const SPANS_PER_STEP = 1000;

/** The tokens of each of `lines`, which are those of `code`. */
function* linesOfSpans(
  code: string,
  lines: string[],
  spans: Iterable<CodeHighlightSpan>,
): Generator<undefined, HighlightToken[][], void> {
  const writer = new LineTokenWriter(code, lines);
  let written = 0;
  let count = 0;
  for (const span of spans) {
    writer.write(written, span.from, null);
    writer.write(span.from, span.to, span.role);
    written = span.to;
    count++;
    if (count % SPANS_PER_STEP === 0) yield;
  }
  writer.write(written, code.length, null);
  return writer.finish();
}

function drain(steps: Generator<unknown, HighlightToken[][], void>): HighlightToken[][] {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** The tokens of each of `lines`, plain if the parse gives nothing. */
function* highlightOffThread(
  highlighter: CodeHighlighter,
  lines: string[],
  language: string,
): Generator<HighlightStep, HighlightToken[][], void> {
  const code = lines.join("\n");
  let spans: Iterable<CodeHighlightSpan> | null = null;
  yield highlighter.highlightOffThread(code, language).then(
    (result) => {
      spans = result;
      return undefined;
    },
    (error: unknown) => {
      console.warn("[highlight] Failed to highlight a file", error);
    },
  );
  return spans ? yield* linesOfSpans(code, lines, spans) : lines.map(plainLine);
}

function createNativeHighlightEngine(highlighter: CodeHighlighter): HighlightEngine {
  function highlightCode(code: string, filename: string): HighlightToken[][] {
    const lines = code.split("\n");
    const language = registry.find(filename);
    if (language === "diff") return lines.map(diffLine);
    const spans = language ? highlighter.highlight(code, language) : null;
    return spans ? drain(linesOfSpans(code, lines, spans)) : lines.map(plainLine);
  }

  function* highlightCodeInSteps(
    code: string,
    filename: string,
    options: { firstLines?: number } = {},
  ): Generator<HighlightStep, HighlightToken[][], void> {
    const language = registry.find(filename);
    // Neither a diff nor a file without a grammar needs a parse.
    if (!language || !highlighter.isLanguageSupported(language)) {
      return highlightCode(code, filename);
    }

    const lines = code.split("\n");
    const previewLines = previewLineCount(options.firstLines, lines.length);
    if (previewLines > 0) {
      const preview = yield* highlightOffThread(
        highlighter,
        lines.slice(0, previewLines),
        language,
      );
      yield previewOf(preview, lines);
    }
    return yield* highlightOffThread(highlighter, lines, language);
  }

  function isLanguageSupported(filename: string): boolean {
    const language = registry.find(filename);
    if (language === "diff") return true;
    return language !== null && highlighter.isLanguageSupported(language);
  }

  return { highlightCode, highlightCodeInSteps, isLanguageSupported };
}

export function loadHighlightEngine(
  loadHighlighter: () => Promise<CodeHighlighter> = () =>
    import("react-native-enriched-markdown").then((markdown) => markdown.loadCodeHighlighter()),
): Promise<HighlightEngine> {
  return loadHighlighter().then(createNativeHighlightEngine);
}
