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
import { parser as phpParser } from "@lezer/php";
import { parser as rustParser } from "@lezer/rust";
import { parser as xmlParser } from "@lezer/xml";
import { parser as yamlParser } from "@lezer/yaml";
import { parser as elixirParser } from "lezer-elixir";
import type { Parser } from "@lezer/common";
import type { LRParser } from "@lezer/lr";
import type { MarkdownParser } from "@lezer/markdown";
import { parser as csharpParser } from "./csharp/parser.js";
import { astroParser } from "./astro/parser.js";
import { vueParser } from "./vue/parser.js";
import { parser as nixParser } from "./nix/parser.js";
import { parser as hclParser } from "./hcl/parser.js";
import { parser as svelteBaseParser } from "./svelte/parser.js";
import { configureNesting, defaultNesting } from "./svelte/nesting.js";
import { createLanguageRegistry, once } from "./language-registry.js";
import type { StreamMode } from "./stream-modes.js";

export { syntaxRoleTags } from "./syntax-roles.js";
export type { StreamMode, StringStream } from "./stream-modes.js";

/**
 * The parser each Lezer grammar is built on, by the language a file is edited as. Most are LR
 * parsers; Astro has its own, and Markdown is a Markdown parser. The editor needs the exact type
 * to configure them, so a registration with the wrong kind of parser fails to compile.
 */
interface GrammarParsers {
  javascript: LRParser;
  jsx: LRParser;
  typescript: LRParser;
  tsx: LRParser;
  cpp: LRParser;
  json: LRParser;
  css: LRParser;
  scss: LRParser;
  html: LRParser;
  svelte: LRParser;
  astro: Parser;
  vue: LRParser;
  xml: LRParser;
  java: LRParser;
  python: LRParser;
  go: LRParser;
  php: LRParser;
  yaml: LRParser;
  rust: LRParser;
  elixir: LRParser;
  markdown: MarkdownParser;
  mdx: MarkdownParser;
  csharp: LRParser;
  nix: LRParser;
  hcl: LRParser;
}

export type LezerGrammarName = keyof GrammarParsers;

/** A parser that takes extra node props, which is how the editor adds its language data. */
export type ConfigurableParser = LRParser | MarkdownParser;

export interface LezerGrammarOf<Name extends LezerGrammarName> {
  kind: "lezer";
  name: Name;
  parser: GrammarParsers[Name];
}

/** Any Lezer grammar. Narrowing on `name` narrows `parser` to its parser type. */
export type LezerGrammar = { [Name in LezerGrammarName]: LezerGrammarOf<Name> }[LezerGrammarName];

/**
 * How a file is parsed: a Lezer parser, or a CodeMirror 5 style streaming mode. The same grammar
 * highlights the file here and drives the web editor.
 */
export type Grammar = LezerGrammar | { kind: "stream"; mode: StreamMode };

/**
 * Every grammar is built on first use. The imports above stay static, but nothing at module scope
 * touches them: a bundler that inlines requires (Metro with `inlineRequires`) then evaluates a
 * grammar package only when a file of that language is first highlighted. Node evaluates all of
 * them at import, as before.
 */
type LazyGrammar = () => Grammar;

function lezer<Name extends LezerGrammarName>(
  name: Name,
  parser: () => GrammarParsers[Name],
): () => LezerGrammarOf<Name> {
  return once(() => ({ kind: "lezer", name, parser: parser() }));
}

function streamMode(mode: () => StreamMode): LazyGrammar {
  return once(() => ({ kind: "stream", mode: mode() }));
}

const javascript = lezer("javascript", () => jsParser);
const jsx = lezer("jsx", () => jsParser.configure({ dialect: "jsx" }));
const typescript = lezer("typescript", () => jsParser.configure({ dialect: "ts" }));
const tsx = lezer("tsx", () => jsParser.configure({ dialect: "ts jsx" }));
const cpp = lezer("cpp", () => cppParser);
const json = lezer("json", () => jsonParser);
const css = lezer("css", () => cssParser);
const scss = lezer("scss", () => cssParser);
const html = lezer("html", () => htmlParser);
const svelte = lezer("svelte", () =>
  svelteBaseParser.configure({ wrap: configureNesting(defaultNesting) }),
);
const astro = lezer("astro", () => astroParser);
const vue = lezer("vue", () => vueParser);
const xml = lezer("xml", () => xmlParser);
const java = lezer("java", () => javaParser);
const python = lezer("python", () => pythonParser);
const go = lezer("go", () => goParser);
const php = lezer("php", () => phpParser);
const yaml = lezer("yaml", () => yamlParser);
const rust = lezer("rust", () => rustParser);
const elixir = lezer("elixir", () => elixirParser);
const markdown = lezer("markdown", () => markdownParser);
const mdx = lezer("mdx", () => markdownParser);
const csharp = lezer("csharp", () => csharpParser);
const nix = lezer("nix", () => nixParser);
const hcl = lezer("hcl", () => hclParser);

const shellLanguage = streamMode(() => shell);
const dockerfileLanguage = streamMode(() => dockerFile);
const diffLanguage = streamMode(() => ({
  ...diff,
  token(stream, state) {
    const token = diff.token(stream as Parameters<typeof diff.token>[0], state) ?? null;
    if (!token || token === "error") return null;
    // Legacy diff mode prefixes trailing-whitespace tokens with "error ", which triggers
    // CodeMirror's "Unknown highlighting tag error" warning on compound tokens.
    return token.startsWith("error ") ? token.slice("error ".length) : token;
  },
}));
const rubyLanguage = streamMode(() => ruby);
const kotlinLanguage = streamMode(() => kotlin);
const scalaLanguage = streamMode(() => scala);
const powerShellLanguage = streamMode(() => powerShell);
const groovyLanguage = streamMode(() => groovy);
const cmakeLanguage = streamMode(() => cmake);
const propertiesLanguage = streamMode(() => properties);
const perlLanguage = streamMode(() => perl);
const stexLanguage = streamMode(() => stex);
const swiftLanguage = streamMode(() => swift);
const dartLanguage = streamMode(() => dart);
const tomlLanguage = streamMode(() => toml);
const sqlLanguage = streamMode(() => standardSQL);
const luaLanguage = streamMode(() => lua);
const protobufLanguage = streamMode(() => protobuf);
const rLanguage = streamMode(() => r);

const byExtension: Record<string, LazyGrammar> = {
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

export function getGrammarForFile(filename: string): Grammar | null {
  return registry.find(filename);
}

export function isLanguageSupported(filename: string): boolean {
  return registry.supports(filename);
}

export function getSupportedExtensions(): string[] {
  return registry.extensions();
}
