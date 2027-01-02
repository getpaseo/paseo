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
import { detectLanguageForFile, getEditorExtensions, type EditorLanguageName } from "./detect";
import { astroParser } from "./grammars/astro/parser";
import { parser as csharpParser } from "./grammars/csharp/parser";
import { parser as hclParser } from "./grammars/hcl/parser";
import { parser as nixParser } from "./grammars/nix/parser";
import { configureNesting, defaultNesting } from "./grammars/svelte/nesting";
import { parser as svelteParser } from "./grammars/svelte/parser";
import { vueParser } from "./grammars/vue/parser";
import { htmlEmbeddedCodeSublanguage, jsxChildComments, jsxSublanguages } from "./jsx-comments";

export { getEditorExtensions };

// CodeMirror/Lezer parser construction strictly for web and Electron.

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
  bash: () => StreamLanguage.define(shell),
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
} satisfies Partial<Record<EditorLanguageName, () => Language>>;

type CodeMirrorLanguageName = keyof typeof LANGUAGES;

const PARSER_ALIASES: Partial<Record<EditorLanguageName, CodeMirrorLanguageName>> = {
  c: "cpp",
};

const built = new Map<CodeMirrorLanguageName, Language>();

function isCodeMirrorLanguage(name: EditorLanguageName): name is CodeMirrorLanguageName {
  return Object.prototype.hasOwnProperty.call(LANGUAGES, name);
}

/** The editor language of a file, or null when Paseo has no CodeMirror grammar for it. */
export function getLanguageForFile(filename: string): Language | null {
  const detected = detectLanguageForFile(filename);
  if (!detected) return null;
  const name = PARSER_ALIASES[detected] ?? (isCodeMirrorLanguage(detected) ? detected : null);
  if (!name) return null;
  let language = built.get(name);
  if (!language) {
    language = LANGUAGES[name]();
    built.set(name, language);
  }
  return language;
}
