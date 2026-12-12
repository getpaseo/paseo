import { resolveSyntaxColors } from "@getpaseo/highlight";
import { expect, it } from "vitest";
import { darkTheme, lightTheme } from "@/styles/theme";
import { createMarkdownStyles } from "./styles";

it.each([lightTheme, darkTheme])(
  "applies the selected syntax palette to fenced code in $colorScheme mode",
  (theme) => {
    for (const id of ["github", "dracula"] as const) {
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
    }
  },
);
