import type { MarkdownStyle } from "react-native-enriched-markdown";
import type { MarkdownEditorAppearance } from "@/rich-text";
import type { Theme } from "@/styles/theme";
import { isWeb } from "@/constants/platform";
import { blockCopyGlyphInset, blockCopyRoom } from "./block-copy-button";

// iOS Safari needs the prefix to override the gesture host's selection suppression.
const WEB_CONTAINER = { userSelect: "text", WebkitUserSelect: "text" } as const;

// What the read-only renderer and the editor both draw with, so a file looks the same in each.
const HEADING_SCALES = [1.6, 1.4, 1.2, 1.1, 1, 1] as const;
const CODE_BLOCK = { borderRadius: 8, padding: 12 } as const;
const BLOCKQUOTE = { borderWidth: 3, padding: 12, gapWidth: 8 } as const;
const LIST = { marginLeft: 20, itemSpacing: 4 } as const;
const TABLE = {
  borderWidth: 1,
  borderRadius: 6,
  cellPaddingVertical: 8,
  cellPaddingHorizontal: 12,
};
const TASK_CHECKBOX = { scale: 0.9, borderRadius: 3 } as const;

interface BodyFontSizeInput {
  theme: Theme;
  /** The dense text of chat surfaces, not the compact layout. */
  compact: boolean;
}

function bodyFontSize({ theme, compact }: BodyFontSizeInput): number {
  if (compact) return theme.fontSize.base;
  return theme.fontSize.content;
}

function codeLineHeight(theme: Theme): number {
  return Math.round(theme.fontSize.code * 1.45);
}

export function createMarkdownStyles(
  theme: Theme,
  {
    compact = false,
    muted = false,
    blockGap,
  }: { compact?: boolean; muted?: boolean; blockGap: number },
): { markdownStyle: MarkdownStyle; selectionColor: string; containerStyle?: typeof WEB_CONTAINER } {
  const fontSize = bodyFontSize({ theme, compact });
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
      h1: heading(HEADING_SCALES[0]),
      h2: heading(HEADING_SCALES[1]),
      h3: heading(HEADING_SCALES[2]),
      h4: heading(HEADING_SCALES[3]),
      h5: heading(HEADING_SCALES[4]),
      h6: { ...heading(HEADING_SCALES[5]), color: theme.colors.foregroundMuted },
      list: {
        ...paragraph,
        bulletColor: theme.colors.foregroundMuted,
        markerColor: theme.colors.foregroundMuted,
        gapWidth: 7,
        ...LIST,
      },
      blockquote: {
        ...paragraph,
        color: `${theme.colors.foreground}cc`,
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.surface2,
        ...BLOCKQUOTE,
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
        ...CODE_BLOCK,
      },
      table: {
        ...paragraph,
        borderColor: theme.colors.border,
        headerBackgroundColor: theme.colors.surface2,
        headerTextColor: theme.colors.foreground,
        rowEvenBackgroundColor: theme.colors.surface0,
        rowOddBackgroundColor: theme.colors.surface1,
        ...TABLE,
      },
      strikethrough: { color: theme.colors.foregroundMuted },
      taskList: {
        checkedTextColor: theme.colors.foregroundMuted,
        checkedColor: theme.colors.accent,
        checkmarkColor: theme.colors.accentForeground,
        borderColor: theme.colors.foregroundMuted,
        checkboxSize: Math.round(fontSize * TASK_CHECKBOX.scale),
        checkboxBorderRadius: TASK_CHECKBOX.borderRadius,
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

interface MarkdownEditorAppearanceInput {
  blockGap: number;
  compactLayout: boolean;
}

/**
 * The editor's appearance for a file's Markdown, from the same values as `createMarkdownStyles`.
 * The editor keeps the room the read-only blocks keep for their copy control, so text wraps alike.
 */
export function createMarkdownEditorAppearance(
  theme: Theme,
  { blockGap, compactLayout }: MarkdownEditorAppearanceInput,
): MarkdownEditorAppearance {
  // A file's Markdown reads at the regular size on every layout, as the read-only preview draws it.
  const fontSize = bodyFontSize({ theme, compact: false });
  const body = {
    fontSize,
    lineHeight: Math.round(fontSize * 1.4),
    color: theme.colors.foreground,
  };
  const headings = HEADING_SCALES.map((scale, index) => ({
    fontSize: Math.round(fontSize * scale),
    lineHeight: Math.round(fontSize * scale * 1.3),
    color:
      index === HEADING_SCALES.length - 1 ? theme.colors.foregroundMuted : theme.colors.foreground,
  }));
  const room = blockCopyRoom(compactLayout, blockCopyGlyphInset(theme));
  return {
    fontFamily: theme.fontFamily.ui,
    monoFontFamily: theme.fontFamily.mono,
    body,
    headings,
    blockGap,
    linkColor: theme.colors.accentBright,
    strikethroughColor: theme.colors.foregroundMuted,
    caretColor: theme.colors.foreground,
    selectionColor: theme.colors.terminal.selectionBackground,
    blockCopyRoom: {
      // The room replaces the block's padding on its side; the other side keeps the padding.
      top: room.paddingTop ?? 0,
      end: room.paddingRight ?? 0,
    },
    inlineCode: {
      fontScale: theme.fontSize.code / fontSize,
      color: theme.colors.foreground,
      backgroundColor: theme.colors.surface2,
      borderColor: "transparent",
    },
    codeBlock: {
      fontSize: theme.fontSize.code,
      lineHeight: codeLineHeight(theme),
      color: theme.colors.foreground,
      backgroundColor: theme.colors.surface2,
      ...CODE_BLOCK,
    },
    // Quoted text keeps the body color: the read-only preview draws a quote's paragraphs with the
    // paragraph style.
    blockquote: {
      ...body,
      backgroundColor: theme.colors.surface1,
      borderColor: theme.colors.surface2,
      borderWidth: BLOCKQUOTE.borderWidth,
      padding: BLOCKQUOTE.padding,
      gap: BLOCKQUOTE.gapWidth,
    },
    list: { indent: LIST.marginLeft, itemSpacing: LIST.itemSpacing },
    taskList: {
      checkboxSize: Math.round(fontSize * TASK_CHECKBOX.scale),
      checkboxRadius: TASK_CHECKBOX.borderRadius,
      checkedColor: theme.colors.accent,
      checkedTextColor: theme.colors.foregroundMuted,
    },
    table: {
      borderColor: theme.colors.border,
      borderWidth: TABLE.borderWidth,
      borderRadius: TABLE.borderRadius,
      cellPaddingVertical: TABLE.cellPaddingVertical,
      cellPaddingHorizontal: TABLE.cellPaddingHorizontal,
      headerBackgroundColor: theme.colors.surface2,
      headerColor: theme.colors.foreground,
      evenRowBackgroundColor: theme.colors.surface0,
      oddRowBackgroundColor: theme.colors.surface1,
    },
    thematicBreak: { color: theme.colors.border, height: 1 },
  };
}
