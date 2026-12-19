import { PIERRE_LANGUAGE_NAMES } from "./generated/pierre-assets.js";
import { createLanguageRegistry } from "./language-registry.js";

// Which Pierre language highlights each file. Pierre's own names and aliases double as file
// extensions; the tables below add the files Paseo knows by another name.

type Language = () => string;

const named = (name: string): Language => {
  return () => name;
};
const ruby = named("ruby");
const latex = named("latex");
const makefile = named("makefile");

const byExtension: Record<string, Language> = {
  ...Object.fromEntries(PIERRE_LANGUAGE_NAMES.map((name) => [name, named(name)])),
  // Pierre reads `.h` as C, which leaves the C++ keywords in a header plain.
  h: named("cpp"),
  rbw: ruby,
  rake: ruby,
  gemspec: ruby,
  ru: ruby,
  jbuilder: ruby,
  podspec: ruby,
  thor: ruby,
  conf: named("ini"),
  patch: named("diff"),
  sty: latex,
  cls: latex,
};

const registry = createLanguageRegistry({
  byExtension,
  byFilename: {
    Gemfile: ruby,
    Rakefile: ruby,
    Guardfile: ruby,
    Capfile: ruby,
    Podfile: ruby,
    Vagrantfile: ruby,
    Brewfile: ruby,
    Berksfile: ruby,
    Thorfile: ruby,
    Fastfile: ruby,
    Appfile: ruby,
    Dangerfile: ruby,
    "CMakeLists.txt": named("cmake"),
  },
  byFilenameIgnoringCase: {
    dockerfile: named("dockerfile"),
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
