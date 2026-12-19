import {
  defineLanguageFacet,
  Language,
  languageDataProp,
  StreamLanguage,
  sublanguageProp,
} from "@codemirror/language";
import type { Sublanguage } from "@codemirror/language";
import type { NodePropSource, Parser } from "@lezer/common";
import { LRParser } from "@lezer/lr";
import {
  getGrammarForFile,
  type Grammar,
  type LezerGrammarName,
} from "@getpaseo/highlight/grammars";
import { csharpLanguage, hclLanguage, nixLanguage } from "./custom-languages";
import { htmlEmbeddedCodeSublanguage, jsxSublanguages } from "./jsx-comments";

// The CodeMirror side of `@getpaseo/highlight`'s grammars. The grammar says how a file parses; this
// adds what the editor does with it: comment tokens, JSX-aware commenting, indent and fold rules.

type LanguageData = Parameters<typeof defineLanguageFacet>[0];
type BuildLanguage = (parser: Parser) => Language;

/** Parsers that take extra node props, such as the language data and the sublanguages. */
interface ConfigurableParser extends Parser {
  configure(config: { props: readonly NodePropSource[] }): Parser;
}

function isConfigurable(parser: Parser): parser is ConfigurableParser {
  return "configure" in parser && typeof parser.configure === "function";
}

function withData(
  languageData: LanguageData = {},
  sublanguages: Sublanguage[] = [],
): BuildLanguage {
  return (parser) => {
    if (!isConfigurable(parser)) throw new Error("This grammar cannot carry language data");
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
  };
}

function languageSublanguages(sublanguages: Sublanguage[]): NodePropSource {
  return sublanguageProp.add((node) =>
    node.isTop && sublanguages.length ? sublanguages : undefined,
  );
}

/** A parser the editor uses as it is. */
const plain: BuildLanguage = (parser) => new Language(defineLanguageFacet(), parser);

function lrLanguage(build: (parser: LRParser) => Language): BuildLanguage {
  return (parser) => {
    if (!(parser instanceof LRParser)) throw new Error("This grammar is not an LR parser");
    return build(parser);
  };
}

const cStyleComments = {
  commentTokens: { line: "//", block: { open: "/*", close: "*/" } },
};
const hashComments = { commentTokens: { line: "#" } };
const cssComments = { commentTokens: { block: { open: "/*", close: "*/" } } };
const markupComments = {
  commentTokens: { block: { open: "<!--", close: "-->" } },
};
const jsxChildComments = {
  commentTokens: { block: { open: "{/*", close: "*/}" } },
};

const LEZER_LANGUAGES: Record<LezerGrammarName, BuildLanguage> = {
  javascript: withData(cStyleComments),
  jsx: withData(cStyleComments, jsxSublanguages),
  typescript: withData(cStyleComments),
  tsx: withData(cStyleComments, jsxSublanguages),
  cpp: withData(cStyleComments),
  json: withData(),
  css: withData(cssComments),
  scss: withData(cStyleComments),
  html: withData(markupComments, [htmlEmbeddedCodeSublanguage]),
  svelte: withData(markupComments),
  astro: plain,
  vue: plain,
  xml: withData(markupComments),
  java: withData(cStyleComments),
  python: withData(hashComments),
  go: withData(cStyleComments),
  php: withData(cStyleComments),
  yaml: withData(hashComments),
  rust: withData(cStyleComments),
  elixir: withData(hashComments),
  markdown: withData(markupComments),
  mdx: withData(jsxChildComments),
  csharp: lrLanguage(csharpLanguage),
  nix: lrLanguage(nixLanguage),
  hcl: lrLanguage(hclLanguage),
};

const languages = new WeakMap<Grammar, Language>();

/** The editor language of a file, built on first use, or null when Paseo has no grammar for it. */
export function getLanguageForFile(filename: string): Language | null {
  const grammar = getGrammarForFile(filename);
  if (!grammar) return null;
  let language = languages.get(grammar);
  if (!language) {
    language =
      grammar.kind === "stream"
        ? StreamLanguage.define(grammar.mode)
        : LEZER_LANGUAGES[grammar.name](grammar.parser);
    languages.set(grammar, language);
  }
  return language;
}
