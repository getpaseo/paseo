import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HighlightToken } from "../types.js";

// Each test loads a fresh copy of the package so grammar initialization starts from zero.
async function loadFresh() {
  vi.resetModules();
  const parsers = await import("../parsers.js");
  const highlighter = await import("../highlighter.js");
  return { ...parsers, highlightCode: highlighter.highlightCode };
}

const SAMPLES: Record<string, string> = {
  "main.rs": 'fn main() { let x: u32 = 1; println!("{}", x); }',
  "app.py": "def greet(name):\n    return f'hello {name}'",
  "mod.ex": 'defmodule Greeter do\n  def hi(name), do: "hi #{name}"\nend',
  "Program.cs": 'class Program { static void Main() { System.Console.WriteLine("hi"); } }',
  "index.php": '<?php function hi($n) { return "hi $n"; }',
  "main.go": 'package main\nfunc main() { println("hi") }',
  "script.rb": 'def hi(name)\n  puts "hi #{name}"\nend',
  "style.css": "a { color: red; }",
  "notes.md": "# Title\n\nsome *emphasis*",
};

function hasStyledToken(lines: HighlightToken[][]): boolean {
  return lines.flat().some((token) => token.style !== null);
}

describe("lazy grammar loading", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("initializes no grammar when the package is imported", async () => {
    const { initializedGrammarNames } = await loadFresh();
    expect(initializedGrammarNames()).toEqual([]);
  });

  it("initializes only the TypeScript grammar when a TypeScript file is highlighted", async () => {
    const { initializedGrammarNames, highlightCode } = await loadFresh();

    const lines = highlightCode("const answer: number = 42;", "answer.ts");

    expect(hasStyledToken(lines)).toBe(true);
    expect(initializedGrammarNames()).toEqual(["javascript-ts"]);
  });

  it("does not initialize a grammar to answer whether a file is supported", async () => {
    const { initializedGrammarNames, isLanguageSupported, getSupportedExtensions } =
      await loadFresh();

    expect(isLanguageSupported("main.rs")).toBe(true);
    expect(isLanguageSupported("main.xyz")).toBe(false);
    expect(getSupportedExtensions()).toContain("py");
    expect(initializedGrammarNames()).toEqual([]);
  });

  it("builds a grammar once and shares it across its extensions", async () => {
    const { initializedGrammarNames, getLanguageForFile } = await loadFresh();

    expect(getLanguageForFile("a.rb")).toBe(getLanguageForFile("Gemfile"));
    expect(getLanguageForFile("a.js")).toBe(getLanguageForFile("a.js"));
    expect(initializedGrammarNames()).toEqual(["ruby", "javascript"]);
  });

  it("highlights unrelated languages identically after TypeScript was highlighted first", async () => {
    const cold = await loadFresh();
    const expected = Object.fromEntries(
      Object.entries(SAMPLES).map(([file, code]) => [file, cold.highlightCode(code, file)]),
    );

    const warm = await loadFresh();
    warm.highlightCode("const answer: number = 42;", "answer.ts");
    for (const [file, code] of Object.entries(SAMPLES)) {
      const actual = warm.highlightCode(code, file);
      expect(actual, file).toEqual(expected[file]);
      expect(hasStyledToken(actual), `${file} has styled tokens`).toBe(true);
    }
  });
});
