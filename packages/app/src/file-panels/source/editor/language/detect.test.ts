import { describe, expect, test } from "vitest";
import { detectLanguageForFile, shouldSoftWrapFile, WRAPPED_EXTENSIONS } from "./detect";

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
