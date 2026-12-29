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

interface LanguageParityManifest {
  supported: Record<string, string>;
  dropped: string[];
}

function loadLanguageParityManifest(): LanguageParityManifest {
  const manifestPath = path.resolve(
    import.meta.dirname,
    "../../../../../../paseo-code-editor/language-parity.json",
  );
  return JSON.parse(readFileSync(manifestPath, "utf8")) as LanguageParityManifest;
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
  test("every canonical editor language is covered by the shared native parity manifest", () => {
    const manifest = loadLanguageParityManifest();
    const dropped = new Set(manifest.dropped);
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
      const inSupported = Object.prototype.hasOwnProperty.call(manifest.supported, lang);
      const inDropped = dropped.has(lang);
      if (inSupported && inDropped) {
        drift.push(`${lang}: listed in both supported and dropped`);
      } else if (!inSupported && !inDropped) {
        drift.push(`${lang}: missing from language-parity.json`);
      }
    }

    expect(drift).toEqual([]);
  });
});
