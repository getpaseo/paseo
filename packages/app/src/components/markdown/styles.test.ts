import { contrastRatio } from "@/utils/color";
import { resolveSyntaxColors } from "@getpaseo/highlight";
import { expect, it } from "vitest";
import { darkTheme, lightTheme } from "@/styles/theme";
import { createMarkdownStyles } from "./styles";

it.each([
  [lightTheme, "github"],
  [darkTheme, "github"],
  [darkTheme, "dracula"],
] as const)("applies the selected syntax palette to fenced code (%#)", (theme, id) => {
  const syntax = resolveSyntaxColors(id, theme.colorScheme);
  const themed = Object.assign({}, theme, { colors: { ...theme.colors, syntax } });
  const { markdownStyle } = createMarkdownStyles(themed, { blockGap: 16 });
  const { codeBlock } = markdownStyle;

  expect(codeBlock?.syntaxColors).toMatchObject({
    keyword: syntax.keyword,
    operator: syntax.operator,
    string: syntax.string,
    constant: syntax.literal,
  });
  expect(codeBlock?.backgroundColor).toBe(theme.colors.surface2);
});

it("keeps Dracula tokens readable on a light code block", () => {
  const syntax = resolveSyntaxColors("dracula", "light");
  const theme = { ...lightTheme, colors: { ...lightTheme.colors, syntax } };
  const { codeBlock } = createMarkdownStyles(theme, { blockGap: 16 }).markdownStyle;
  expect(codeBlock?.backgroundColor).toBe(lightTheme.colors.surface2);
  expect(codeBlock?.syntaxColors).toMatchObject({
    keyword: expect.any(String),
    variable: expect.any(String),
    punctuation: expect.any(String),
    string: expect.any(String),
  });
  expect(codeBlock?.syntaxColors?.keyword).not.toBe(codeBlock?.syntaxColors?.string);
  for (const token of Object.values(codeBlock?.syntaxColors ?? {})) {
    expect(contrastRatio(String(token), lightTheme.colors.surface2)).toBeGreaterThanOrEqual(4.5);
  }
});

it("preserves readable tokens on a translucent dark control", () => {
  const syntax = resolveSyntaxColors("github", "dark");
  const theme = {
    ...darkTheme,
    colors: { ...darkTheme.colors, syntax, surface0: "#161616", surface2: "#ffffff18" },
  };
  const { codeBlock } = createMarkdownStyles(theme, { blockGap: 16 }).markdownStyle;
  expect(codeBlock?.backgroundColor).toBe("#ffffff18");
  expect(codeBlock?.syntaxColors).toMatchObject({ keyword: syntax.keyword, string: syntax.string });
});

it("keeps strings readable when the theme foreground has insufficient contrast", () => {
  const syntax = resolveSyntaxColors("github", "light");
  const theme = {
    ...lightTheme,
    colors: { ...lightTheme.colors, syntax, foreground: "#707070", surface2: "#909090" },
  };
  const { codeBlock } = createMarkdownStyles(theme, { blockGap: 16 }).markdownStyle;
  expect(
    contrastRatio(String(codeBlock?.syntaxColors?.string), theme.colors.surface2),
  ).toBeGreaterThanOrEqual(4.5);
});

it("checks translucent code blocks against the raised plan card", () => {
  const syntax = resolveSyntaxColors("github", "dark");
  const theme = {
    ...darkTheme,
    colors: {
      ...darkTheme.colors,
      syntax,
      surface0: "#161616",
      surface1: "#515151",
      surface2: "#ffffff18",
      foreground: "#eeeeee",
    },
  };
  const { codeBlock } = createMarkdownStyles(theme, {
    blockGap: 16,
    surface: "surface1",
  }).markdownStyle;
  expect(codeBlock?.backgroundColor).toBe("#ffffff18");
  expect(contrastRatio(String(codeBlock?.syntaxColors?.keyword), "#616161")).toBeGreaterThanOrEqual(
    4.5,
  );
});
