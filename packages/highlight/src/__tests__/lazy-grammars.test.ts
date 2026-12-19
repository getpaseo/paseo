import { describe, expect, it } from "vitest";
import { createLanguageRegistry, once } from "../language-registry.js";
import { getLanguageForFile, isLanguageSupported } from "../parsers.js";
import { highlightCode } from "../highlighter.js";
import type { HighlightToken } from "../types.js";

function countingTable() {
  const built: string[] = [];
  const language = (name: string) =>
    once(() => {
      built.push(name);
      return name;
    });
  const ruby = language("ruby");
  const registry = createLanguageRegistry({
    byExtension: { ts: language("typescript"), rs: language("rust"), rb: ruby, rake: ruby },
    byFilename: { Gemfile: ruby },
    byFilenameIgnoringCase: { dockerfile: language("dockerfile") },
  });
  return { built, registry };
}

describe("language registry", () => {
  it("builds only the language of the file looked up", () => {
    const { built, registry } = countingTable();

    expect(registry.find("src/answer.ts")).toBe("typescript");

    expect(built).toEqual(["typescript"]);
  });

  it("builds nothing to answer whether a file is supported or which extensions exist", () => {
    const { built, registry } = countingTable();

    expect(registry.supports("main.rs")).toBe(true);
    expect(registry.supports("main.xyz")).toBe(false);
    expect(registry.extensions()).toContain("rs");

    expect(built).toEqual([]);
  });

  it("builds a language once and shares it across its names", () => {
    const { built, registry } = countingTable();

    expect(registry.find("a.rb")).toBe("ruby");
    expect(registry.find("tasks.rake")).toBe("ruby");
    expect(registry.find("app/Gemfile")).toBe("ruby");

    expect(built).toEqual(["ruby"]);
  });

  it("matches Dockerfile ignoring case and Gemfile exactly", () => {
    const { registry } = countingTable();

    expect(registry.find("DOCKERFILE")).toBe("dockerfile");
    expect(registry.find("gemfile")).toBeNull();
  });

  it("ignores names that exist only on Object.prototype", () => {
    const { registry } = countingTable();

    for (const extension of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      expect(registry.supports(`notes.${extension}`)).toBe(false);
      expect(registry.find(`notes.${extension}`)).toBeNull();
    }
  });
});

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

describe("real grammars", () => {
  it("highlights every language the same before and after another language was highlighted", () => {
    const expected = Object.entries(SAMPLES).map(([file, code]) => [
      file,
      highlightCode(code, file),
    ]);

    highlightCode("const answer: number = 42;", "answer.ts");

    for (const [file, tokens] of expected) {
      const code = SAMPLES[file as string];
      expect(highlightCode(code, file as string), file as string).toEqual(tokens);
      expect(hasStyledToken(tokens as HighlightToken[][]), `${file} is styled`).toBe(true);
    }
  });

  it("returns plain tokens for names that only exist on Object.prototype", () => {
    for (const filename of ["notes.constructor", "notes.__proto__", "notes.toString"]) {
      expect(isLanguageSupported(filename)).toBe(false);
      expect(getLanguageForFile(filename)).toBeNull();
      expect(highlightCode("hello", filename)).toEqual([[{ text: "hello", style: null }]]);
    }
  });
});
