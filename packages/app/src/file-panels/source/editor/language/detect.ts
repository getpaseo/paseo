import { createLanguageRegistry, FILENAME_ALIAS_NAMES } from "@getpaseo/highlight/rules";

/** Markdown is prose, so its paragraphs wrap; code keeps its lines. */
export const WRAPPED_EXTENSIONS = new Set(["md", "markdown"]);

export function shouldSoftWrapFile(filename: string): boolean {
  const extension = filename.split(".").pop()?.toLowerCase() ?? "";
  return WRAPPED_EXTENSIONS.has(extension);
}

const EXTENSIONS = {
  js: "javascript",
  jsx: "jsx",
  ts: "typescript",
  tsx: "tsx",
  mjs: "javascript",
  cjs: "javascript",
  mts: "typescript",
  cts: "typescript",
  // C is distinct from C++ and Objective-C for native grammars.
  c: "c",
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
  sh: "bash",
  bash: "bash",
  zsh: "bash",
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
  markdown: "markdown",
  mdx: "mdx",
} as const;

export type EditorLanguageName = (typeof EXTENSIONS)[keyof typeof EXTENSIONS] | "makefile";

const makefile = (): EditorLanguageName => "makefile";

// Typed by canonical name, so a shared alias for an unknown language does not compile.
const registry = createLanguageRegistry<EditorLanguageName>({
  byExtension: {
    ...Object.fromEntries(
      Object.entries(EXTENSIONS).map(([extension, name]) => [extension, () => name]),
    ),
    // The names every Paseo highlighter reads the same way.
    ...FILENAME_ALIAS_NAMES.byExtension,
  },
  byFilename: FILENAME_ALIAS_NAMES.byFilename,
  byFilenameIgnoringCase: {
    ...FILENAME_ALIAS_NAMES.byFilenameIgnoringCase,
    makefile,
    gnumakefile: makefile,
  },
});

/** The extensions the editor has a language for. */
export function getEditorExtensions(): string[] {
  return registry.extensions();
}

/** The canonical language ID of a file, or null when Paseo has no language rule for it. */
export function detectLanguageForFile(filename: string): EditorLanguageName | null {
  return registry.find(filename);
}
