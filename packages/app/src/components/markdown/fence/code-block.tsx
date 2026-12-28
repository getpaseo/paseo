import { withUnistyles } from "react-native-unistyles";
import { HighlightedCodeBlock } from "@/components/highlighted-code-block";
import type { Theme } from "@/styles/theme";

/** The `uniProps` of a code block in Markdown, and of anything drawn in place of one. */
export const fencedCodeStyles = (theme: Theme) => ({
  inheritedStyles: {
    color: theme.colors.foreground,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.code,
  },
  textStyle: { backgroundColor: theme.colors.surface2, padding: 12, borderRadius: 8 },
});

const ThemedCodeBlock = withUnistyles(HighlightedCodeBlock);

/** The normal code block of a fence. */
export function FencedCodeBlock({ code, language }: { code: string; language: string }) {
  return <ThemedCodeBlock code={code} language={language} uniProps={fencedCodeStyles} />;
}
