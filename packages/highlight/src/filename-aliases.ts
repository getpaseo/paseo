import type { LanguageTable } from "./language-registry.js";

// The files Paseo knows by a name that is not their language's own. Every registry shares these
// rules and says what each language is to it.

type AliasedLanguage = "cpp" | "ruby" | "ini" | "diff" | "latex" | "cmake" | "dockerfile";

export function filenameAliases<T>(language: Record<AliasedLanguage, () => T>): LanguageTable<T> {
  const { cpp, ruby, ini, diff, latex, cmake, dockerfile } = language;
  return {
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
    byFilenameIgnoringCase: { dockerfile },
  };
}

function named(language: AliasedLanguage): () => string {
  return () => language;
}

/** The rules for a registry that knows each of these languages by the name it has here. */
export const FILENAME_ALIAS_NAMES = filenameAliases<string>({
  cpp: named("cpp"),
  ruby: named("ruby"),
  ini: named("ini"),
  diff: named("diff"),
  latex: named("latex"),
  cmake: named("cmake"),
  dockerfile: named("dockerfile"),
});
