import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import {
  detectLanguageForFile,
  getEditorExtensions,
  shouldSoftWrapFile,
  WRAPPED_EXTENSIONS,
  type EditorLanguageName,
} from "./detect";

const KIT_BUILTIN_ALIASES: Partial<Record<EditorLanguageName, string>> = {
  jsx: "javascript",
  makefile: "make",
  mdx: "markdown",
  protobuf: "proto",
};

const EXPLICITLY_DROPPED_NATIVE_LANGUAGES = new Set<EditorLanguageName>(["latex", "perl"]);

function parseNativeLanguageMap(): Map<string, string> {
  const highlightRsPath = path.resolve(
    import.meta.dirname,
    "../../../../../../paseo-code-editor/desktop/src/highlight.rs",
  );
  const source = readFileSync(highlightRsPath, "utf8");
  const matchBlock = source.match(
    /match name\.trim\(\)\.to_ascii_lowercase\(\)\.as_str\(\) \{([\s\S]*?)\n    \}/,
  );
  if (!matchBlock) {
    throw new Error(`Could not locate canonical_language_name match block in ${highlightRsPath}`);
  }
  const map = new Map<string, string>();
  for (const arm of matchBlock[1].matchAll(/((?:"[^"]+"\s*\|\s*)*"[^"]+")\s*=>\s*"([^"]*)"/g)) {
    const target = arm[2];
    for (const key of arm[1].matchAll(/"([^"]+)"/g)) {
      map.set(key[1], target);
    }
  }
  return map;
}

describe("detectLanguageForFile", () => {
  test("uses canonical highlight IDs for shell and C vs C++", () => {
    expect(detectLanguageForFile("build.sh")).toBe("bash");
    expect(detectLanguageForFile("script.bash")).toBe("bash");
    expect(detectLanguageForFile("init.zsh")).toBe("bash");
    expect(detectLanguageForFile("main.c")).toBe("c");
    expect(detectLanguageForFile("main.cpp")).toBe("cpp");
    expect(detectLanguageForFile("header.h")).toBe("cpp");
    expect(detectLanguageForFile("header.hpp")).toBe("cpp");
    expect(detectLanguageForFile("impl.mm")).toBe("cpp");
  });

  test("detects .mts, .cts, .markdown, Makefile, and GNUmakefile", () => {
    expect(detectLanguageForFile("mod.mts")).toBe("typescript");
    expect(detectLanguageForFile("mod.cts")).toBe("typescript");
    expect(detectLanguageForFile("README.markdown")).toBe("markdown");
    expect(detectLanguageForFile("README.md")).toBe("markdown");
    expect(detectLanguageForFile("Makefile")).toBe("makefile");
    expect(detectLanguageForFile("src/makefile")).toBe("makefile");
    expect(detectLanguageForFile("GNUmakefile")).toBe("makefile");
  });

  test("returns null for unknown extensions", () => {
    expect(detectLanguageForFile("notes.txt")).toBeNull();
    expect(detectLanguageForFile("noext")).toBeNull();
  });
});

describe("soft-wrap policy", () => {
  test("wraps markdown prose extensions and leaves code unwrapped", () => {
    expect([...WRAPPED_EXTENSIONS].sort()).toEqual(["markdown", "md"]);
    expect(shouldSoftWrapFile("README.md")).toBe(true);
    expect(shouldSoftWrapFile("docs/GUIDE.MARKDOWN")).toBe(true);
    expect(shouldSoftWrapFile("page.mdx")).toBe(false);
    expect(shouldSoftWrapFile("index.ts")).toBe(false);
    expect(shouldSoftWrapFile("Makefile")).toBe(false);
  });
});

describe("native GPUI grammar parity", () => {
  test("every canonical editor language maps to a native grammar, documented alias, or explicit drop list", () => {
    const nativeMap = parseNativeLanguageMap();
    const canonicalLanguages = new Set<EditorLanguageName>(["makefile"]);
    for (const ext of getEditorExtensions()) {
      const detected = detectLanguageForFile(`sample.${ext}`);
      if (detected) {
        canonicalLanguages.add(detected);
      }
    }

    expect(canonicalLanguages.size).toBeGreaterThanOrEqual(46);

    const drift: string[] = [];
    for (const lang of [...canonicalLanguages].sort()) {
      if (EXPLICITLY_DROPPED_NATIVE_LANGUAGES.has(lang)) {
        if (nativeMap.has(lang)) {
          drift.push(
            `${lang}: listed as dropped but mapped to "${nativeMap.get(lang)}" in highlight.rs`,
          );
        }
        continue;
      }
      const expectedTarget = KIT_BUILTIN_ALIASES[lang] ?? lang;
      const actualTarget = nativeMap.get(lang);
      if (actualTarget !== expectedTarget) {
        drift.push(`${lang}: expected "${expectedTarget}", got ${JSON.stringify(actualTarget)}`);
      }
    }

    expect(drift).toEqual([]);
  });
});
