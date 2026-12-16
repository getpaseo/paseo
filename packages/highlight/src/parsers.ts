import {
  defineLanguageFacet,
  Language,
  languageDataProp,
  StreamLanguage,
  sublanguageProp,
} from "@codemirror/language";
import type { StreamParser, Sublanguage } from "@codemirror/language";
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
import { parser as jsParser } from "@lezer/javascript";
import { parser as jsonParser } from "@lezer/json";
import { parser as cssParser } from "@lezer/css";
import { parser as cppParser } from "@lezer/cpp";
import { parser as goParser } from "@lezer/go";
import { parser as htmlParser } from "@lezer/html";
import { parser as javaParser } from "@lezer/java";
import { parser as pythonParser } from "@lezer/python";
import { parser as markdownParser } from "@lezer/markdown";
import type { MarkdownParser } from "@lezer/markdown";
import { parser as phpParser } from "@lezer/php";
import { parser as rustParser } from "@lezer/rust";
import { parser as xmlParser } from "@lezer/xml";
import { parser as yamlParser } from "@lezer/yaml";
import { parser as elixirParser } from "lezer-elixir";
import type { EditorState, Text } from "@codemirror/state";
import type { Parser, SyntaxNode } from "@lezer/common";
import type { LRParser } from "@lezer/lr";
import { csharpLanguage } from "./csharp/language.js";
import { astroParser } from "./astro/parser.js";
import { vueParser } from "./vue/parser.js";
import { nixLanguage } from "./nix/language.js";
import { hclLanguage } from "./hcl/language.js";
import { parser as svelteBaseParser } from "./svelte/parser.js";
import { configureNesting, defaultNesting } from "./svelte/nesting.js";
import { createLanguageRegistry, once } from "./language-registry.js";

/**
 * Every grammar is built on first use. The imports above stay static, but nothing at module scope
 * touches them: a bundler that inlines requires (Metro with `inlineRequires`) then evaluates a
 * grammar package only when a file of that language is first highlighted. Node evaluates all of
 * them at import, as before.
 */
type LazyLanguage = () => Language;

type LanguageData = Parameters<typeof defineLanguageFacet>[0];

function lezer(
  parser: () => LRParser | MarkdownParser,
  languageData: LanguageData = {},
  sublanguages: Sublanguage[] = [],
): LazyLanguage {
  return once(() => {
    const data = defineLanguageFacet(languageData);
    return new Language(
      data,
      parser().configure({
        props: [
          languageDataProp.add((node) => (node.isTop ? data : undefined)),
          sublanguageProp.add((node) =>
            node.isTop && sublanguages.length ? sublanguages : undefined,
          ),
        ],
      }),
    );
  });
}

function plain(parser: () => Parser): LazyLanguage {
  return once(() => new Language(defineLanguageFacet(), parser()));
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

// JSX children are text, so a `//` there renders on the page instead of commenting the line out.
// Attribute lines of a multi-line tag are not children and keep `//`.
const jsxComments: Sublanguage = {
  test: isJsxChild,
  facet: defineLanguageFacet(jsxChildComments),
};

// No marker comments out one line and keeps the file parsing in these places.
const noComments = defineLanguageFacet({ commentTokens: {} });

// A child element that spans lines cannot be commented one line at a time: `{/* <span> */}` or
// `{/* </span> */}` leaves the other half of the element live and the file no longer compiles.
const jsxMultiLineElementComments: Sublanguage = {
  test: (node, state) => {
    const element = elementStartingLine(node, state);
    return !!element && spansLines(element, state.doc);
  },
  facet: noComments,
};

// `<script>` and `<style>` bodies are not markup, so `<!-- -->` there is not a comment.
const htmlEmbeddedCodeComments: Sublanguage = {
  test: (node) => ["ScriptText", "StyleText", "TextareaText"].includes(node.name),
  facet: noComments,
};

// A line starts on a child as text, as the `{` of an escape, as the `<` of a nested element, or as
// the `</` of a closing tag.
function isJsxChild(node: SyntaxNode): boolean {
  return childAt(node)?.parent?.name === "JSXElement";
}

function childAt(node: SyntaxNode): SyntaxNode | null {
  if (node.name === "JSXText") return node;
  if (node.name === "{") return node.parent;
  if (node.name === "JSXStartTag") return node.parent?.parent ?? null;
  if (node.name === "JSXStartCloseTag") return node.parent;
  return null;
}

// The child element whose open or close tag begins the cursor's line, seen from the tag's `<` or
// from the indentation before it.
function elementStartingLine(node: SyntaxNode, state: EditorState): SyntaxNode | null {
  if (node.name === "JSXStartTag") return isJsxChild(node) ? (node.parent?.parent ?? null) : null;
  if (node.name === "JSXStartCloseTag")
    return isJsxChild(node) ? (node.parent?.parent ?? null) : null;
  if (node.name !== "JSXText") return null;
  const element = node.nextSibling;
  if (element?.name !== "JSXElement") return null;
  const line = state.doc.lineAt(state.selection.main.head);
  const onElementLine = line.from <= element.from && element.from <= line.to;
  const indentation = state.doc.sliceString(line.from, element.from);
  return onElementLine && indentation.trim() === "" ? element : null;
}

function spansLines(node: SyntaxNode, doc: Text): boolean {
  return doc.lineAt(node.from).number !== doc.lineAt(node.to).number;
}

function legacy(mode: () => StreamParser<unknown>): LazyLanguage {
  return once(() => StreamLanguage.define(mode()));
}

const javascript = lezer(() => jsParser, cStyleComments);
const jsx = lezer(() => jsParser.configure({ dialect: "jsx" }), cStyleComments, [
  jsxMultiLineElementComments,
  jsxComments,
]);
const typescript = lezer(() => jsParser.configure({ dialect: "ts" }), cStyleComments);
const tsx = lezer(() => jsParser.configure({ dialect: "ts jsx" }), cStyleComments, [
  jsxMultiLineElementComments,
  jsxComments,
]);
const cpp = lezer(() => cppParser, cStyleComments);
const json = lezer(() => jsonParser);
const css = lezer(() => cssParser, cssComments);
const scss = lezer(() => cssParser, cStyleComments);
const html = lezer(() => htmlParser, markupComments, [htmlEmbeddedCodeComments]);
const svelte = lezer(
  () => svelteBaseParser.configure({ wrap: configureNesting(defaultNesting) }),
  markupComments,
);
const astro = plain(() => astroParser);
const vue = plain(() => vueParser);
const xml = lezer(() => xmlParser, markupComments);
const java = lezer(() => javaParser, cStyleComments);
const python = lezer(() => pythonParser, hashComments);
const go = lezer(() => goParser, cStyleComments);
const php = lezer(() => phpParser, cStyleComments);
const yaml = lezer(() => yamlParser, hashComments);
const rust = lezer(() => rustParser, cStyleComments);
const elixir = lezer(() => elixirParser, hashComments);
const markdown = lezer(() => markdownParser, markupComments);
const mdx = lezer(() => markdownParser, jsxChildComments);
const csharp = once(() => csharpLanguage);
const nix = once(() => nixLanguage);
const hcl = once(() => hclLanguage);

const shellLanguage = legacy(() => shell);
const dockerfileLanguage = legacy(() => dockerFile);
const diffLanguage = legacy(() => ({
  ...diff,
  token(stream, state) {
    const token = diff.token?.(stream, state) ?? null;
    if (!token || token === "error") return null;
    // Legacy diff mode prefixes trailing-whitespace tokens with "error ", which triggers
    // CodeMirror's "Unknown highlighting tag error" warning on compound tokens.
    return token.startsWith("error ") ? token.slice("error ".length) : token;
  },
}));
const rubyLanguage = legacy(() => ruby);
const kotlinLanguage = legacy(() => kotlin);
const scalaLanguage = legacy(() => scala);
const powerShellLanguage = legacy(() => powerShell);
const groovyLanguage = legacy(() => groovy);
const cmakeLanguage = legacy(() => cmake);
const propertiesLanguage = legacy(() => properties);
const perlLanguage = legacy(() => perl);
const stexLanguage = legacy(() => stex);
const swiftLanguage = legacy(() => swift);
const dartLanguage = legacy(() => dart);
const tomlLanguage = legacy(() => toml);
const sqlLanguage = legacy(() => standardSQL);
const luaLanguage = legacy(() => lua);
const protobufLanguage = legacy(() => protobuf);
const rLanguage = legacy(() => r);

const byExtension: Record<string, LazyLanguage> = {
  // JavaScript/TypeScript
  js: javascript,
  jsx: jsx,
  ts: typescript,
  tsx: tsx,
  mjs: javascript,
  cjs: javascript,
  // C / C++ / Objective-C
  c: cpp,
  h: cpp,
  cc: cpp,
  cpp: cpp,
  cxx: cpp,
  hpp: cpp,
  hxx: cpp,
  m: cpp,
  mm: cpp,
  // JSON
  json: json,
  // CSS
  css: css,
  scss: scss,
  // HTML
  html: html,
  htm: html,
  // Svelte
  svelte: svelte,
  // Astro
  astro: astro,
  // Vue
  vue: vue,
  // XML
  xml: xml,
  // Java
  java: java,
  // Python
  py: python,
  // Go
  go: go,
  // PHP
  php: php,
  // YAML
  yaml: yaml,
  yml: yaml,
  // Rust
  rs: rust,
  // Shell
  sh: shellLanguage,
  bash: shellLanguage,
  zsh: shellLanguage,
  // Docker
  dockerfile: dockerfileLanguage,
  // Swift
  swift: swiftLanguage,
  // Dart
  dart: dartLanguage,
  // Diff / patch (unified diff format)
  diff: diffLanguage,
  patch: diffLanguage,
  // Ruby
  rb: rubyLanguage,
  rbw: rubyLanguage,
  rake: rubyLanguage,
  gemspec: rubyLanguage,
  ru: rubyLanguage,
  jbuilder: rubyLanguage,
  podspec: rubyLanguage,
  thor: rubyLanguage,
  // Kotlin
  kt: kotlinLanguage,
  kts: kotlinLanguage,
  // Scala
  scala: scalaLanguage,
  sc: scalaLanguage,
  // TOML
  toml: tomlLanguage,
  // SQL
  sql: sqlLanguage,
  // Lua
  lua: luaLanguage,
  // Protobuf
  proto: protobufLanguage,
  // PowerShell
  ps1: powerShellLanguage,
  psm1: powerShellLanguage,
  psd1: powerShellLanguage,
  // Groovy / Gradle
  groovy: groovyLanguage,
  gradle: groovyLanguage,
  // CMake
  cmake: cmakeLanguage,
  // Properties / INI
  properties: propertiesLanguage,
  ini: propertiesLanguage,
  conf: propertiesLanguage,
  // R
  r: rLanguage,
  // Perl
  pl: perlLanguage,
  pm: perlLanguage,
  // LaTeX / TeX
  tex: stexLanguage,
  sty: stexLanguage,
  cls: stexLanguage,
  // C#
  cs: csharp,
  // Nix
  nix: nix,
  // Terraform / HCL
  tf: hcl,
  tfvars: hcl,
  hcl: hcl,
  // Elixir
  ex: elixir,
  exs: elixir,
  // Markdown
  md: markdown,
  mdx: mdx,
};

const registry = createLanguageRegistry({
  byExtension,
  byFilename: {
    // Ruby
    Gemfile: rubyLanguage,
    Rakefile: rubyLanguage,
    Guardfile: rubyLanguage,
    Capfile: rubyLanguage,
    Podfile: rubyLanguage,
    Vagrantfile: rubyLanguage,
    Brewfile: rubyLanguage,
    Berksfile: rubyLanguage,
    Thorfile: rubyLanguage,
    Fastfile: rubyLanguage,
    Appfile: rubyLanguage,
    Dangerfile: rubyLanguage,
    // CMake
    "CMakeLists.txt": cmakeLanguage,
  },
  byFilenameIgnoringCase: { dockerfile: dockerfileLanguage },
});

export function getLanguageForFile(filename: string): Language | null {
  return registry.find(filename);
}

export function getParserForFile(filename: string): Parser | null {
  return getLanguageForFile(filename)?.parser ?? null;
}

export function isLanguageSupported(filename: string): boolean {
  return registry.supports(filename);
}

export function getSupportedExtensions(): string[] {
  return registry.extensions();
}
