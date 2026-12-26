import {
  buildGpuiRegex,
  canBuildGpuiRegex,
} from "react-native-enriched-markdown/desktop/cpp/tests/gpuiRegex";
import { toNativeLinkRecognition } from "react-native-enriched-markdown/src/utils/regexParser";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compileMarkdownMatcherPattern } from "@/markdown-matchers/pattern";
import { prepareMarkdownSource } from "./source";

// The GPUI desktop client matches these patterns with Boost.Regex, which reads some syntax
// differently from JavaScript. This runs Paseo's patterns through the renderer's regex code.
describe.skipIf(!canBuildGpuiRegex)("link patterns on the GPUI regex engine", () => {
  let gpui: ReturnType<typeof buildGpuiRegex>;

  beforeAll(() => {
    gpui = buildGpuiRegex();
  }, 120_000);

  afterAll(() => {
    gpui?.dispose();
  });

  function links(text: string): string[] {
    const { linkRecognition } = prepareMarkdownSource(text);
    return gpui.findLinks(toNativeLinkRecognition(linkRecognition).text.pattern, text);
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
    expect(gpui.findLinks(String.raw`\\u0041`, String.raw`A \u0041`)).toEqual([String.raw`\u0041`]);
  });

  it("keeps an escaped metacharacter literal", () => {
    expect(gpui.findLinks(String.raw`a\u002Eb[\u005D]`, "axb] a.b]")).toEqual(["a.b]"]);
  });

  it("gives Paseo's own link variant precedence over a later matcher's", () => {
    const url = "https://example.com/issue/ENG-123";
    const matcher = compileMarkdownMatcherPattern(/https:\/\/example\.com\/issue\/[A-Z]+-\d+/);
    if (!matcher.ok) throw new Error(matcher.problem);
    const { builtInLinkPattern } = prepareMarkdownSource(url);

    const variant = gpui.firstMatchingPattern(url, [
      builtInLinkPattern,
      matcher.pattern.wholeTextSource,
    ]);

    expect(variant).toBe(0);
  });
});
