import { describe, expect, it } from "vitest";
import { createLanguageRegistry } from "../language-registry.js";

function countingTable() {
  const built: string[] = [];
  const language = (name: string) => () => {
    built.push(name);
    return name;
  };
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

  it("finds one language under all of its names", () => {
    const { registry } = countingTable();

    expect(registry.find("a.rb")).toBe("ruby");
    expect(registry.find("tasks.rake")).toBe("ruby");
    expect(registry.find("app/Gemfile")).toBe("ruby");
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
