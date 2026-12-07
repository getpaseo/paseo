import { defineLanguageFacet, Language, StreamLanguage } from "@codemirror/language";
import type { StreamParser } from "@codemirror/language";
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

function lezer(parser: () => Parser): LazyLanguage {
  return once(() => new Language(defineLanguageFacet(), parser()));
}

function legacy(mode: () => StreamParser<unknown>): LazyLanguage {
  return once(() => StreamLanguage.define(mode()));
}

const javascript = lezer(() => jsParser);
const jsx = lezer(() => jsParser.configure({ dialect: "jsx" }));
const typescript = lezer(() => jsParser.configure({ dialect: "ts" }));
const tsx = lezer(() => jsParser.configure({ dialect: "ts jsx" }));
const cpp = lezer(() => cppParser);
const json = lezer(() => jsonParser);
const css = lezer(() => cssParser);
const html = lezer(() => htmlParser);
const svelte = lezer(() => svelteBaseParser.configure({ wrap: configureNesting(defaultNesting) }));
const astro = lezer(() => astroParser);
const vue = lezer(() => vueParser);
const xml = lezer(() => xmlParser);
const java = lezer(() => javaParser);
const python = lezer(() => pythonParser);
const go = lezer(() => goParser);
const php = lezer(() => phpParser);
const yaml = lezer(() => yamlParser);
const rust = lezer(() => rustParser);
const elixir = lezer(() => elixirParser);
const markdown = lezer(() => markdownParser);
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
  scss: css,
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
  mdx: markdown,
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
