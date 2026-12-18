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
    variable: expect.any(String),
    punctuation: expect.any(String),
    string: expect.any(String),
  });
  for (const token of Object.values(codeBlock?.syntaxColors ?? {})) {
    expect(contrastRatio(String(token), lightTheme.colors.surface2)).toBeGreaterThanOrEqual(4.5);
  }
});
