import {
  defineLanguageFacet,
  Language,
  languageDataProp,
  StreamLanguage,
  sublanguageProp,
} from "@codemirror/language";
import type { Sublanguage } from "@codemirror/language";
import type { NodePropSource, Parser } from "@lezer/common";
import {
  getGrammarForFile,
  type ConfigurableParser,
  type Grammar,
  type LezerGrammarName,
  type LezerGrammarOf,
} from "@getpaseo/highlight/grammars";
import { csharpLanguage, hclLanguage, nixLanguage } from "./custom-languages";
import { htmlEmbeddedCodeSublanguage, jsxChildComments, jsxSublanguages } from "./jsx-comments";

// The CodeMirror side of `@getpaseo/highlight`'s grammars. The grammar says how a file parses; this
// adds what the editor does with it: comment tokens, JSX-aware commenting, indent and fold rules.

type LanguageData = Parameters<typeof defineLanguageFacet>[0];
/** Each grammar's builder takes the parser type that grammar is registered with. */
type LanguageBuilders = {
  [Name in LezerGrammarName]: (parser: LezerGrammarOf<Name>["parser"]) => Language;
};

function withData(
  languageData: LanguageData = {},
  sublanguages: Sublanguage[] = [],
): (parser: ConfigurableParser) => Language {
  return (parser) => {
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

const LEZER_LANGUAGES: LanguageBuilders = {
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
  csharp: csharpLanguage,
  nix: nixLanguage,
  hcl: hclLanguage,
};

function buildLezerLanguage<Name extends LezerGrammarName>(grammar: LezerGrammarOf<Name>) {
  return LEZER_LANGUAGES[grammar.name](grammar.parser);
}

const languages = new WeakMap<Grammar, Language>();

/** The editor language of a file, built on first use, or null when Paseo has no grammar for it. */
export function getLanguageForFile(filename: string): Language | null {
  const grammar = getGrammarForFile(filename);
  if (!grammar) return null;
  let language = languages.get(grammar);
  if (!language) {
    language =
      grammar.kind === "stream" ? StreamLanguage.define(grammar.mode) : buildLezerLanguage(grammar);
    languages.set(grammar, language);
  }
  return language;
}
