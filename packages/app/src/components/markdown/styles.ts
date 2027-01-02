import type { MarkdownStyle } from "react-native-enriched-markdown";
import type { Theme } from "@/styles/theme";
import { isWeb } from "@/constants/platform";

// iOS Safari needs the prefix to override the gesture host's selection suppression.
const WEB_CONTAINER = { userSelect: "text", WebkitUserSelect: "text" } as const;

export interface MarkdownStylesResult {
  markdownStyle: MarkdownStyle & { paragraph: { color: string } };
  selectionColor: string;
  containerStyle?: typeof WEB_CONTAINER;
}

const markdownStylesCache = new WeakMap<Theme, Map<string, MarkdownStylesResult>>();

/** How Paseo draws a link it recognizes itself. */
export function markdownLinkLook(theme: Theme) {
  return { color: theme.colors.accentBright, underline: false };
}

export function createMarkdownStyles(
  theme: Theme,
  {
    compact = false,
    muted = false,
    blockGap,
  }: { compact?: boolean; muted?: boolean; blockGap: number },
): MarkdownStylesResult {
  let byVariant = markdownStylesCache.get(theme);
  const cacheKey = `${compact ? 1 : 0}:${muted ? 1 : 0}:${blockGap}`;
  const cached = byVariant?.get(cacheKey);
  if (cached) return cached;

  const fontSize = compact ? theme.fontSize.base : theme.fontSize.content;
  // Every block is followed by the same gap; the library drops it after the last block.
  const block = { marginTop: 0, marginBottom: blockGap };
  const link = markdownLinkLook(theme);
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
  const result: MarkdownStylesResult = {
    containerStyle: isWeb ? WEB_CONTAINER : undefined,
    selectionColor: theme.colors.terminal.selectionBackground,
    markdownStyle: {
      paragraph,
      // Always set: a style change lays the Markdown out again, so it cannot wait for find to open.
      findMatch: { backgroundColor: theme.colors.statusWarning, color: theme.colors.surface0 },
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
      link,
      linkVariants: {
        "^(?!https?://).+": {
          color: link.color,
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
        syntaxColors: { ...theme.colors.syntax },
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
      // Web block images keep their own size up to the preview height. A fixed box
      // stretched small standalone icons in review comments to fill it.
      image: {
        ...block,
        ...(isWeb ? { maxHeight: 320 } : { height: 320 }),
        resizeMode: "contain",
        borderRadius: 8,
      },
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
  if (!byVariant) {
    byVariant = new Map();
    markdownStylesCache.set(theme, byVariant);
  }
  byVariant.set(cacheKey, result);
  return result;
}
