import type { LanguageTable } from "./language-registry.js";

// The files Paseo knows by a name that is not their language's own. Every registry shares these
// rules.

type AliasedLanguage =
  | "cpp"
  | "ruby"
  | "ini"
  | "diff"
  | "latex"
  | "cmake"
  | "dockerfile"
  | "makefile";

function named(language: AliasedLanguage): () => AliasedLanguage {
  return () => language;
}

const cpp = named("cpp");
const ruby = named("ruby");
const ini = named("ini");
const diff = named("diff");
const latex = named("latex");
const cmake = named("cmake");
const dockerfile = named("dockerfile");
const makefile = named("makefile");

export const FILENAME_ALIAS_NAMES: LanguageTable<AliasedLanguage> = {
  byExtension: {
    // A `.h` header may hold C++, whose keywords C would leave plain.
    h: cpp,
    rbw: ruby,
    rake: ruby,
    gemspec: ruby,
    ru: ruby,
    jbuilder: ruby,
    podspec: ruby,
    thor: ruby,
    conf: ini,
    patch: diff,
    sty: latex,
    cls: latex,
  },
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
    "CMakeLists.txt": cmake,
  },
  byFilenameIgnoringCase: { dockerfile, makefile, gnumakefile: makefile },
};
