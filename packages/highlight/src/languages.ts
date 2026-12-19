import { filenameAliases } from "./filename-aliases.js";
import { PIERRE_LANGUAGE_NAMES } from "./generated/pierre-assets.js";
import { createLanguageRegistry } from "./language-registry.js";

// Which Pierre language highlights each file. Pierre's own names and aliases double as file
// extensions; Paseo's aliases go over them.

type Language = () => string;

const named = (name: string): Language => {
  return () => name;
};
const makefile = named("makefile");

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
    ...Object.fromEntries(PIERRE_LANGUAGE_NAMES.map((name) => [name, named(name)])),
    ...aliases.byExtension,
  },
  byFilename: aliases.byFilename,
  byFilenameIgnoringCase: {
    ...aliases.byFilenameIgnoringCase,
    makefile,
    gnumakefile: makefile,
    justfile: named("just"),
  },
});

export function languageForFile(filename: string): string | null {
  return registry.find(filename);
}

export function isLanguageSupported(filename: string): boolean {
  return registry.supports(filename);
}

export function getSupportedExtensions(): string[] {
  return registry.extensions();
}
