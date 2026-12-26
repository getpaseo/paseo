import { describe, expect, it } from "vitest";
import { createMarkdownStyles } from "@/components/markdown/styles";
import { prepareMarkdownSource } from "@/components/markdown/source";
import type { MarkdownLinkVariantOptions } from "@/components/markdown/renderer";
import { darkTheme, lightTheme, type Theme } from "@/styles/theme";
import { type HostMarkdownMatcher, createMarkdownMatchers, findOwningMatcher } from "./index";
import { compileMarkdownMatcherPattern } from "./pattern";

function matcher(
  pluginId: string,
  id: string,
  pattern: RegExp,
  style?: HostMarkdownMatcher["style"],
): HostMarkdownMatcher {
  const result = compileMarkdownMatcherPattern(pattern);
  if (!result.ok) {
    throw new Error(`${pattern} was rejected: ${result.problem}`);
  }
  return { pluginId, id, pattern: result.pattern, style };
}

function linkVariants(
  matchers: readonly HostMarkdownMatcher[],
  options: MarkdownLinkVariantOptions,
) {
  return createMarkdownMatchers(matchers, () => {}).linkVariants?.(options);
}

type LinkVariants = ReturnType<typeof linkVariants>;

/** How the engine picks a style: the first key, in order, that matches the link's text. */
function lookOf(variants: LinkVariants, text: string) {
  return Object.entries(variants ?? {}).find(([key]) => new RegExp(key).test(text))?.[1];
}

function paseoStyles(theme: Theme) {
  return createMarkdownStyles(theme, { blockGap: 16 }).markdownStyle;
}

function builtInLinkPattern(options: Parameters<typeof prepareMarkdownSource>[2] = {}): string {
  return prepareMarkdownSource("", undefined, options).builtInLinkPattern;
}

describe("findOwningMatcher", () => {
  it("returns null when no pattern fits the whole text", () => {
    const tickets = matcher("linear", "issue", /\bENG-\d+\b/);
    expect(findOwningMatcher([tickets], "see ENG-412")).toBeNull();
    expect(findOwningMatcher([tickets], "ENG-412x")).toBeNull();
    expect(findOwningMatcher([], "ENG-412")).toBeNull();
  });

  it("finds a matcher whose pattern looks outside its match", () => {
    const accented = matcher("words", "accented", /\bé\d+/);
    expect(findOwningMatcher([accented], "é42")).toBe(accented);
  });

  it("goes by plugin id, then by the order a plugin registered in", () => {
    const zed = matcher("zed", "any", /\bENG-\d+\b/);
    const second = matcher("acme", "a-second", /\bENG-\d+\b/);
    const first = matcher("acme", "z-first", /\b[A-Z]+-\d+\b/);

    expect(findOwningMatcher([zed, first, second], "ENG-1")).toBe(first);
    expect(findOwningMatcher([zed, second, first], "ENG-1")).toBe(second);
  });

  it("compares plugin ids by code unit, the same on every device", () => {
    const lower = matcher("alpha", "a", /#\d+/);
    const upper = matcher("Zulu", "z", /#\d+/);
    expect(findOwningMatcher([lower, upper], "#1")).toBe(upper);
  });
});

describe("createMarkdownMatchers", () => {
  // Hermes, which runs the app on iOS and Android, has no `Array.prototype.toSorted`.
  it("orders matchers without it", () => {
    const zed = matcher("zed", "any", /\bZ-\d+\b/);
    const acme = matcher("acme", "issue", /\bA-\d+\b/);
    const toSorted = Object.getOwnPropertyDescriptor(Array.prototype, "toSorted")!;
    Reflect.deleteProperty(Array.prototype, "toSorted");
    let patterns: unknown;
    try {
      ({ patterns } = createMarkdownMatchers([zed, acme], () => {}));
    } finally {
      Reflect.defineProperty(Array.prototype, "toSorted", toSorted);
    }

    expect(patterns).toEqual([acme.pattern, zed.pattern]);
  });

  const zed = matcher("zed", "incident", /\bINC-\d+\b/);
  const acme = matcher("acme", "ticket", /\b[A-Z]{2,5}-\d+\b/);

  it("hands the renderer the patterns in the order that decides ownership", () => {
    const { patterns } = createMarkdownMatchers([zed, acme], () => {});
    expect(patterns).toEqual([acme.pattern, zed.pattern]);
  });

  it("presses the owning matcher with the matched text", () => {
    const pressed: [string, string][] = [];
    const matchers = createMarkdownMatchers([zed, acme], (owner, text) => {
      pressed.push([owner.pluginId, text]);
    });

    matchers.pressFor("INC-7")?.(() => {});

    expect(pressed).toEqual([["acme", "INC-7"]]);
    expect(matchers.pressFor("nothing")).toBeNull();
  });

  it("recognizes its matchers in a Markdown source", () => {
    const { patterns } = createMarkdownMatchers([zed, acme], () => {});
    const { linkRecognition } = prepareMarkdownSource("", undefined, { matcherPatterns: patterns });
    expect("see INC-7 and ENG-1".match(linkRecognition.text)).toEqual(["INC-7", "ENG-1"]);
  });
});

describe("a matcher set's link variants", () => {
  const theme = darkTheme;
  const { link } = paseoStyles(theme);
  const options = {
    theme,
    proseColor: theme.colors.foreground,
    builtInLinkPattern: builtInLinkPattern(),
  };

  it("adds no styles when no matcher sets one", () => {
    const tickets = matcher("linear", "issue", /\bENG-\d+\b/);
    expect(linkVariants([], options)).toBeUndefined();
    expect(linkVariants([tickets], options)).toBeUndefined();
  });

  it("draws a matcher with a style from scratch, not on top of the link look", () => {
    const variants = linkVariants([matcher("linear", "issue", /\bENG-\d+\b/, {})], options);
    expect(lookOf(variants, "ENG-1")).toStrictEqual({
      color: theme.colors.foreground,
      underline: false,
    });
  });

  it("draws a reset match in the surrounding prose color", () => {
    const variants = linkVariants(
      [matcher("linear", "issue", /\bENG-\d+\b/, { underline: true })],
      { ...options, proseColor: theme.colors.foregroundMuted },
    );
    expect(lookOf(variants, "ENG-1")).toStrictEqual({
      color: theme.colors.foregroundMuted,
      underline: true,
    });
  });

  it.each([
    ["dark", darkTheme],
    ["light", lightTheme],
  ] as const)("resolves color names against the %s theme", (_name, selected) => {
    const variants = linkVariants(
      [
        matcher("linear", "issue", /\bENG-\d+\b/, {
          color: "statusWarning",
          backgroundColor: "surface2",
        }),
      ],
      { ...options, theme: selected },
    );
    expect(lookOf(variants, "ENG-1")).toStrictEqual({
      color: selected.colors.statusWarning,
      underline: false,
      backgroundColor: selected.colors.surface2,
    });
  });

  it.each([
    ["host", {}, "docs/ENG-1.md"],
    ["https-only", { destinations: "https" as const }, "https://example.com/ENG-1"],
    ["forge", { forgeReferencePattern: "#\\d+" }, "#12"],
  ])("draws the built-in links of a %s source as links", (_name, source, ownLink) => {
    const everything = matcher("linear", "path", /\bdocs\/ENG-\d+\.md\b|#\d+|https:\/\/[\w./-]+/, {
      color: "statusDanger",
    });
    const variants = linkVariants([everything], {
      ...options,
      builtInLinkPattern: builtInLinkPattern(source),
    });
    expect(everything.pattern.matchesText(ownLink)).toBe(true);
    expect(lookOf(variants, ownLink)).toEqual(link);
  });

  it("gives a matcher without a style the link look, ahead of a later styled one", () => {
    const plain = matcher("acme", "issue", /\bENG-\d+\b/);
    const styled = matcher("zed", "any", /\b[A-Z]+-\d+\b/, { color: "statusDanger" });

    const variants = linkVariants([styled, plain], options);

    expect(lookOf(variants, "ENG-1")).toEqual(link);
    expect(lookOf(variants, "OPS-1")?.color).toBe(theme.colors.statusDanger);
  });

  it("keeps the earlier matcher's style when two share a pattern", () => {
    const first = matcher("acme", "first", /\bENG-\d+\b/, { color: "statusWarning" });
    const second = matcher("acme", "second", /\bENG-\d+\b/, { color: "statusDanger" });

    const variants = linkVariants([first, second], options);

    expect(lookOf(variants, "ENG-1")?.color).toBe(theme.colors.statusWarning);
    expect(Object.keys(variants ?? {})).toHaveLength(2);
  });

  it("keeps a digits-only pattern in its place", () => {
    const variants = linkVariants(
      [
        matcher("acme", "any", /[0-9]{3}/, { color: "statusWarning" }),
        matcher("zed", "missing", /404/, { color: "statusDanger" }),
      ],
      { ...options, builtInLinkPattern: "^(?:own)$" },
    );
    expect(Object.keys(variants ?? {})).toEqual(["^(?:own)$", "^(?:[0-9]{3})$", "^(?:404)$"]);
    expect(lookOf(variants, "404")?.color).toBe(theme.colors.statusWarning);
  });
});
