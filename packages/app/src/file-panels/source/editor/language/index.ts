import {
  defineLanguageFacet,
  Language,
  languageDataProp,
  StreamLanguage,
  sublanguageProp,
  type StreamParser,
  type Sublanguage,
} from "@codemirror/language";
import { dart, kotlin, scala } from "@codemirror/legacy-modes/mode/clike";
import { cmake } from "@codemirror/legacy-modes/mode/cmake";
import { diff } from "@codemirror/legacy-modes/mode/diff";
import { dockerFile } from "@codemirror/legacy-modes/mode/dockerfile";
import { groovy } from "@codemirror/legacy-modes/mode/groovy";
import { lua } from "@codemirror/legacy-modes/mode/lua";
import { perl } from "@codemirror/legacy-modes/mode/perl";
import { powerShell } from "@codemirror/legacy-modes/mode/powershell";
import { properties } from "@codemirror/legacy-modes/mode/properties";
import { protobuf } from "@codemirror/legacy-modes/mode/protobuf";
import { r } from "@codemirror/legacy-modes/mode/r";
import { ruby } from "@codemirror/legacy-modes/mode/ruby";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { standardSQL } from "@codemirror/legacy-modes/mode/sql";
import { stex } from "@codemirror/legacy-modes/mode/stex";
import { swift } from "@codemirror/legacy-modes/mode/swift";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import { createLanguageRegistry, FILENAME_ALIAS_NAMES } from "@getpaseo/highlight/rules";
import type { NodePropSource, Parser } from "@lezer/common";
import { parser as cppParser } from "@lezer/cpp";
import { parser as cssParser } from "@lezer/css";
import { parser as goParser } from "@lezer/go";
import { parser as htmlParser } from "@lezer/html";
import { parser as javaParser } from "@lezer/java";
import { parser as jsParser } from "@lezer/javascript";
import { parser as jsonParser } from "@lezer/json";
import type { LRParser } from "@lezer/lr";
import { parser as markdownParser, type MarkdownParser } from "@lezer/markdown";
import { parser as phpParser } from "@lezer/php";
import { parser as pythonParser } from "@lezer/python";
import { parser as rustParser } from "@lezer/rust";
import { parser as xmlParser } from "@lezer/xml";
import { parser as yamlParser } from "@lezer/yaml";
import { parser as elixirParser } from "lezer-elixir";
import { csharpLanguage, hclLanguage, nixLanguage } from "./custom-languages";
import { astroParser } from "./grammars/astro/parser";
import { parser as csharpParser } from "./grammars/csharp/parser";
import { parser as hclParser } from "./grammars/hcl/parser";
import { parser as nixParser } from "./grammars/nix/parser";
import { configureNesting, defaultNesting } from "./grammars/svelte/nesting";
import { parser as svelteParser } from "./grammars/svelte/parser";
import { vueParser } from "./grammars/vue/parser";
import { htmlEmbeddedCodeSublanguage, jsxChildComments, jsxSublanguages } from "./jsx-comments";

// The languages the editor knows: which file names mean which, and for each its parser with the
// comment tokens, JSX-aware commenting, indent and fold rules the editor uses.

type LanguageData = Parameters<typeof defineLanguageFacet>[0];

function withData(
  parser: LRParser | MarkdownParser,
  languageData: LanguageData = {},
  sublanguages: Sublanguage[] = [],
): Language {
  const data = defineLanguageFacet(languageData);
  return new Language(
    data,
    parser.configure({
      props: [
        languageDataProp.add((node) => (node.isTop ? data : undefined)),
        languageSublanguages(sublanguages),
      ],
    }),
  );
}

function languageSublanguages(sublanguages: Sublanguage[]): NodePropSource {
  return sublanguageProp.add((node) =>
    node.isTop && sublanguages.length ? sublanguages : undefined,
  );
}

/** A parser the editor uses as it is. */
function plain(parser: Parser): Language {
  return new Language(defineLanguageFacet(), parser);
}

const cStyleComments = {
  commentTokens: { line: "//", block: { open: "/*", close: "*/" } },
};
const hashComments = { commentTokens: { line: "#" } };
const cssComments = { commentTokens: { block: { open: "/*", close: "*/" } } };
const markupComments = {
  commentTokens: { block: { open: "<!--", close: "-->" } },
};

const unifiedDiff: StreamParser<unknown> = {
  ...diff,
  token(stream, state) {
    const token = diff.token(stream, state) ?? null;
    if (!token || token === "error") return null;
    // Legacy diff mode prefixes trailing-whitespace tokens with "error ", which triggers
    // CodeMirror's "Unknown highlighting tag error" warning on compound tokens.
    return token.startsWith("error ") ? token.slice("error ".length) : token;
  },
};

/** Each language is built the first time a file of it is opened. */
const LANGUAGES = {
  javascript: () => withData(jsParser, cStyleComments),
  jsx: () => withData(jsParser.configure({ dialect: "jsx" }), cStyleComments, jsxSublanguages),
  typescript: () => withData(jsParser.configure({ dialect: "ts" }), cStyleComments),
  tsx: () => withData(jsParser.configure({ dialect: "ts jsx" }), cStyleComments, jsxSublanguages),
  cpp: () => withData(cppParser, cStyleComments),
  json: () => withData(jsonParser),
  css: () => withData(cssParser, cssComments),
  scss: () => withData(cssParser, cStyleComments),
  html: () => withData(htmlParser, markupComments, [htmlEmbeddedCodeSublanguage]),
  svelte: () =>
    withData(svelteParser.configure({ wrap: configureNesting(defaultNesting) }), markupComments),
  astro: () => plain(astroParser),
  vue: () => plain(vueParser),
  xml: () => withData(xmlParser, markupComments),
  java: () => withData(javaParser, cStyleComments),
  python: () => withData(pythonParser, hashComments),
  go: () => withData(goParser, cStyleComments),
  php: () => withData(phpParser, cStyleComments),
  yaml: () => withData(yamlParser, hashComments),
  rust: () => withData(rustParser, cStyleComments),
  elixir: () => withData(elixirParser, hashComments),
  markdown: () => withData(markdownParser, markupComments),
  mdx: () => withData(markdownParser, jsxChildComments),
  csharp: () => csharpLanguage(csharpParser),
  nix: () => nixLanguage(nixParser),
  hcl: () => hclLanguage(hclParser),
  shell: () => StreamLanguage.define(shell),
  dockerfile: () => StreamLanguage.define(dockerFile),
  diff: () => StreamLanguage.define(unifiedDiff),
  ruby: () => StreamLanguage.define(ruby),
  swift: () => StreamLanguage.define(swift),
  dart: () => StreamLanguage.define(dart),
  kotlin: () => StreamLanguage.define(kotlin),
  scala: () => StreamLanguage.define(scala),
  toml: () => StreamLanguage.define(toml),
  sql: () => StreamLanguage.define(standardSQL),
  lua: () => StreamLanguage.define(lua),
  protobuf: () => StreamLanguage.define(protobuf),
  powershell: () => StreamLanguage.define(powerShell),
  groovy: () => StreamLanguage.define(groovy),
  cmake: () => StreamLanguage.define(cmake),
  ini: () => StreamLanguage.define(properties),
  r: () => StreamLanguage.define(r),
  perl: () => StreamLanguage.define(perl),
  latex: () => StreamLanguage.define(stex),
} satisfies Record<string, () => Language>;

type LanguageName = keyof typeof LANGUAGES;

const EXTENSIONS: Record<string, LanguageName> = {
  js: "javascript",
  jsx: "jsx",
  ts: "typescript",
  tsx: "tsx",
  mjs: "javascript",
  cjs: "javascript",
  // C, C++ and Objective-C
  c: "cpp",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  m: "cpp",
  mm: "cpp",
  json: "json",
  css: "css",
  scss: "scss",
  html: "html",
  htm: "html",
  svelte: "svelte",
  astro: "astro",
  vue: "vue",
  xml: "xml",
  java: "java",
  py: "python",
  go: "go",
  php: "php",
  yaml: "yaml",
  yml: "yaml",
  rs: "rust",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  dockerfile: "dockerfile",
  swift: "swift",
  dart: "dart",
  diff: "diff",
  rb: "ruby",
  kt: "kotlin",
  kts: "kotlin",
  scala: "scala",
  sc: "scala",
  toml: "toml",
  sql: "sql",
  lua: "lua",
  proto: "protobuf",
  ps1: "powershell",
  psm1: "powershell",
  psd1: "powershell",
  groovy: "groovy",
  gradle: "groovy",
  cmake: "cmake",
  properties: "ini",
  ini: "ini",
  r: "r",
  pl: "perl",
  pm: "perl",
  tex: "latex",
  cs: "csharp",
  nix: "nix",
  tf: "hcl",
  tfvars: "hcl",
  hcl: "hcl",
  ex: "elixir",
  exs: "elixir",
  md: "markdown",
  mdx: "mdx",
};

// Typed by builder name, so a shared alias for a language the editor cannot build does not compile.
const registry = createLanguageRegistry<LanguageName>({
  byExtension: {
    ...Object.fromEntries(
      Object.entries(EXTENSIONS).map(([extension, name]) => [extension, () => name]),
    ),
    // The names every Paseo highlighter reads the same way.
    ...FILENAME_ALIAS_NAMES.byExtension,
  },
  byFilename: FILENAME_ALIAS_NAMES.byFilename,
  byFilenameIgnoringCase: FILENAME_ALIAS_NAMES.byFilenameIgnoringCase,
});

const built = new Map<LanguageName, Language>();

/** The extensions the editor has a language for. */
export function getEditorExtensions(): string[] {
  return registry.extensions();
}

/** The editor language of a file, or null when Paseo has no grammar for it. */
export function getLanguageForFile(filename: string): Language | null {
  const name = registry.find(filename);
  if (!name) return null;
  let language = built.get(name);
  if (!language) {
    language = LANGUAGES[name]();
    built.set(name, language);
  }
  return language;
}
