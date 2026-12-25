import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { toNativeLinkRecognition } from "react-native-enriched-markdown/src/utils/regexParser";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compileMarkdownMatcherPattern } from "@/markdown-matchers/pattern";
import { prepareMarkdownSource } from "./source";

// The GPUI desktop client matches these patterns with Boost.Regex, which reads some syntax
// differently from JavaScript. This compiles the bridge's regex code and runs Paseo's patterns
// through it. It needs a C++ compiler and the Boost headers; set BOOST_INCLUDE_DIR when they are
// not in /usr/include.
const boostInclude = process.env.BOOST_INCLUDE_DIR ?? "/usr/include";
const probeSource = path.resolve(
  __dirname,
  "../../../../react-native-enriched-markdown/desktop/cpp/tests/GpuiMarkdownRegexProbe.cpp",
);

describe.skipIf(!existsSync(path.join(boostInclude, "boost/regex.hpp")))(
  "link patterns on the GPUI regex engine",
  () => {
    let workdir: string;
    let probe: string;

    beforeAll(() => {
      workdir = mkdtempSync(path.join(tmpdir(), "gpui-markdown-regex-"));
      probe = path.join(workdir, "probe");
      // -idirafter keeps /usr/include behind the compiler's own headers.
      execFileSync(process.env.CXX ?? "c++", [
        "-std=c++20",
        "-idirafter",
        boostInclude,
        probeSource,
        "-o",
        probe,
      ]);
    }, 120_000);

    afterAll(() => {
      rmSync(workdir, { recursive: true, force: true });
    });

    function matches(pattern: string, text: string): string[] {
      const output = execFileSync(probe, ["matches", pattern, text], { encoding: "utf8" });
      return output
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [start, end] = line.split(" ").map(Number);
          return text.slice(start, end);
        });
    }

    function links(text: string): string[] {
      const { linkRecognition } = prepareMarkdownSource(text);
      return matches(toNativeLinkRecognition(linkRecognition).text.pattern, text);
    }

    it.each([
      ["see https://example.com/a/b?q=1.", ["https://example.com/a/b?q=1"]],
      ["local http://localhost:8080/issue/ENG-123", ["http://localhost:8080/issue/ENG-123"]],
      ["链接：https://example.com/issue/1。好", ["https://example.com/issue/1"]],
      ["(https://en.wikipedia.org/wiki/A_(b))", ["https://en.wikipedia.org/wiki/A_(b)"]],
    ])("links the bare URL in %j", (text, expected) => {
      expect(links(text)).toEqual(expected);
    });

    it.each([
      ["open docs/Résumé.md now", ["docs/Résumé.md"]],
      ["见 文档/说明.md。", ["文档/说明.md"]],
      ["/repo/docs/guide.md입니다", ["/repo/docs/guide.md"]],
    ])("links the file path in %j", (text, expected) => {
      expect(links(text)).toEqual(expected);
    });

    it("reads an escaped backslash before u as two literal characters", () => {
      expect(matches(String.raw`\\u0041`, String.raw`A \u0041`)).toEqual([String.raw`\u0041`]);
    });

    it("keeps an escaped metacharacter literal", () => {
      expect(matches(String.raw`a\u002Eb[\u005D]`, "axb] a.b]")).toEqual(["a.b]"]);
    });

    it("gives Paseo's own link variant precedence over a later matcher's", () => {
      const url = "https://example.com/issue/ENG-123";
      const matcher = compileMarkdownMatcherPattern(/https:\/\/example\.com\/issue\/[A-Z]+-\d+/);
      if (!matcher.ok) throw new Error(matcher.problem);
      const { builtInLinkPattern } = prepareMarkdownSource(url);

      const variant = execFileSync(
        probe,
        ["variant", url, builtInLinkPattern, matcher.pattern.wholeTextSource],
        { encoding: "utf8" },
      );

      expect(variant.trim()).toBe("0");
    });
  },
);
