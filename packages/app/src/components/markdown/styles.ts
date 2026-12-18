import { contrastRatio, mixHexColors, paintHexOver } from "@/utils/color";
import type { MarkdownStyle } from "react-native-enriched-markdown";
import type { Theme } from "@/styles/theme";
import { isWeb } from "@/constants/platform";

// iOS Safari needs the prefix to override the gesture host's selection suppression.
const WEB_CONTAINER = { userSelect: "text", WebkitUserSelect: "text" } as const;

export function createMarkdownStyles(
  theme: Theme,
  {
    compact = false,
    muted = false,
    blockGap,
    surface = "surface0",
  }: { compact?: boolean; muted?: boolean; blockGap: number; surface?: "surface0" | "surface1" },
): { markdownStyle: MarkdownStyle; selectionColor: string; containerStyle?: typeof WEB_CONTAINER } {
  const { syntax, surface0, surface1, surface2, foreground, palette } = theme.colors;
  const host = surface === "surface1" ? paintHexOver(surface0, surface1) : surface0;
  const background = paintHexOver(host, surface2);
  const text = paintHexOver(background, foreground);
  const minimumContrast = 4.5;
  let target = text;
  if (contrastRatio(text, background) < minimumContrast) {
    target =
      contrastRatio(palette.black, background) >= minimumContrast ? palette.black : palette.white;
  }

  function tokenColor(color: string) {
    if (contrastRatio(color, background) >= minimumContrast) return color;
    for (let step = 1; step < 10; step++) {
      const candidate = mixHexColors(color, target, step / 10);
      if (contrastRatio(candidate, background) >= minimumContrast) return candidate;
    }
    return target;
  }

  const fontSize = compact ? theme.fontSize.base : theme.fontSize.content;
  // Every block is followed by the same gap; the library drops it after the last block.
  const block = { marginTop: 0, marginBottom: blockGap };
  const paragraph = {
    fontSize,
    fontFamily: theme.fontFamily.ui,
    lineHeight: Math.round(fontSize * 1.4),
    color: muted ? theme.colors.foregroundMuted : theme.colors.foreground,
    ...block,
  };
  const heading = (scale: number) => ({
    ...paragraph,
    fontSize: Math.round(fontSize * scale),
    lineHeight: Math.round(fontSize * scale * 1.3),
    fontWeight: "bold",
  });
  return {
    containerStyle: isWeb ? WEB_CONTAINER : undefined,
    selectionColor: theme.colors.terminal.selectionBackground,
    markdownStyle: {
      paragraph,
      h1: heading(1.6),
      h2: heading(1.4),
      h3: heading(1.2),
      h4: heading(1.1),
      h5: heading(1),
      h6: { ...heading(1), color: theme.colors.foregroundMuted },
      list: {
        ...paragraph,
        bulletColor: theme.colors.foregroundMuted,
        markerColor: theme.colors.foregroundMuted,
        gapWidth: 7,
        itemSpacing: 4,
        marginLeft: 20,
      },
      blockquote: {
        ...paragraph,
        color: `${theme.colors.foreground}cc`,
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.surface2,
        borderWidth: 3,
        padding: 12,
        gapWidth: 8,
        admonitions: {
          note: { color: theme.colors.accentBright, backgroundColor: theme.colors.surface2 },
          tip: { color: theme.colors.statusSuccess, backgroundColor: theme.colors.surface2 },
          important: { color: theme.colors.statusMerged, backgroundColor: theme.colors.surface2 },
          warning: { color: theme.colors.statusWarning, backgroundColor: theme.colors.surface2 },
          caution: { color: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 },
        },
      },
      link: { color: theme.colors.accentBright, underline: false },
      linkVariants: {
        "^(?!https?://).+": {
          color: theme.colors.accentBright,
        },
      },
      code: {
        fontFamily: theme.fontFamily.mono === "ui-monospace" && !isWeb ? "" : theme.fontFamily.mono,
        fontScale: theme.fontSize.code / fontSize,
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface2,
        borderColor: "transparent",
      },
      codeBlock: {
        ...paragraph,
        fontFamily: theme.fontFamily.mono === "ui-monospace" && !isWeb ? "" : theme.fontFamily.mono,
        fontSize: theme.fontSize.code,
        backgroundColor: theme.colors.surface2,
        borderColor: theme.colors.border,
        borderRadius: 8,
        padding: 12,
        syntaxColors: {
          keyword: tokenColor(syntax.keyword),
          operator: tokenColor(syntax.operator),
          punctuation: tokenColor(syntax.punctuation),
          string: tokenColor(syntax.string),
          number: tokenColor(syntax.number),
          constant: tokenColor(syntax.literal),
          comment: tokenColor(syntax.comment),
          function: tokenColor(syntax.function),
          type: tokenColor(syntax.type),
          variable: tokenColor(syntax.variable),
          property: tokenColor(syntax.property),
          tag: tokenColor(syntax.tag),
          attribute: tokenColor(syntax.attribute),
        },
      },
      table: {
        ...paragraph,
        borderColor: theme.colors.border,
        headerBackgroundColor: theme.colors.surface2,
        headerTextColor: theme.colors.foreground,
        rowEvenBackgroundColor: theme.colors.surface0,
        rowOddBackgroundColor: theme.colors.surface1,
      },
      taskList: {
        checkedTextColor: theme.colors.foregroundMuted,
        checkedColor: theme.colors.accent,
        checkmarkColor: theme.colors.accentForeground,
        borderColor: theme.colors.foregroundMuted,
      },
      inlineImage: { size: paragraph.lineHeight },
      image: { ...block, height: 320, resizeMode: "contain", borderRadius: 8 },
      thematicBreak: { ...block, color: theme.colors.border, height: 1 },
      math: {
        fontSize,
        color: paragraph.color,
        backgroundColor: "transparent",
        padding: 8,
        ...block,
        textAlign: "center",
      },
      inlineMath: {
        color: paragraph.color,
      },
    },
  };
}
