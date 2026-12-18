import type { ReactElement } from "react";

/** Why a Markdown body stays read-only. */
export type MarkdownReadOnlyReason =
  | "too-large"
  /** Raw HTML, JSX or MDX. */
  | "html"
  | "footnotes"
  | "reference-links"
  /** Math, diagrams and admonitions. */
  | "embeds"
  /** The round-trip proof failed. */
  | "unstable";

export type MarkdownLineSeparator = "\n" | "\r\n" | "\r";

export interface MarkdownImage {
  src: string;
  alt: string;
  title: string | null;
}

/** A colored range of a code block's text, in UTF-16 offsets. */
export interface MarkdownCodeSpan {
  from: number;
  to: number;
  color: string;
}

export interface MarkdownTextAppearance {
  fontSize: number;
  lineHeight: number;
  color: string;
}

/**
 * Everything the editor draws with, in px and CSS colors. Built from the same values the read-only
 * preview draws with, so the two lay out alike.
 */
export interface MarkdownEditorAppearance {
  fontFamily: string;
  monoFontFamily: string;
  /** Paragraphs, list items and table cells. */
  body: MarkdownTextAppearance;
  /** h1 to h6, all bold. */
  headings: readonly MarkdownTextAppearance[];
  /** Space after every block but the last. */
  blockGap: number;
  linkColor: string;
  strikethroughColor: string;
  caretColor: string;
  selectionColor: string;
  /**
   * Least top and end padding of code blocks and quotes, where the read-only preview shows their
   * copy control. Zero keeps the block's own padding.
   */
  blockCopyRoom: { top: number; end: number };
  inlineCode: {
    /** Relative to the surrounding text. */
    fontScale: number;
    color: string;
    backgroundColor: string;
    borderColor: string;
  };
  codeBlock: MarkdownTextAppearance & {
    backgroundColor: string;
    borderRadius: number;
    padding: number;
  };
  blockquote: MarkdownTextAppearance & {
    backgroundColor: string;
    borderColor: string;
    borderWidth: number;
    padding: number;
    /** Space between the border and the text, on top of the padding. */
    gap: number;
  };
  list: {
    /** Start of an item's text from the list's edge. */
    indent: number;
    itemSpacing: number;
  };
  taskList: {
    checkboxSize: number;
    checkboxRadius: number;
    checkedColor: string;
    checkedTextColor: string;
  };
  table: {
    borderColor: string;
    borderWidth: number;
    borderRadius: number;
    cellPaddingVertical: number;
    cellPaddingHorizontal: number;
    headerBackgroundColor: string;
    headerColor: string;
    evenRowBackgroundColor: string;
    oddRowBackgroundColor: string;
  };
  thematicBreak: { color: string; height: number };
}

export interface MarkdownEditorProps {
  /** Markdown body in any line ending. Front matter and BOM are the caller's concern. */
  value: string;
  /** Line ending used for text the editor writes. */
  lineSeparator: MarkdownLineSeparator;
  /** Fires only for user edits. Never fires for mount, focus, selection or an external `value`. */
  onChange(value: string): void;
  /** Cmd/Ctrl+S. */
  onSave(): void;
  /** Shown until the editor shows `value`, while the editor loads and checks it. */
  placeholder: ReactElement;
  /** Shown instead of the editor when `value` cannot be edited safely. */
  fallback: ReactElement;
  /** Why the editor shows `fallback`, or null once it shows `value` editable. */
  onReadOnlyChange(reason: MarkdownReadOnlyReason | null): void;
  renderImage(image: MarkdownImage): ReactElement;
  highlightCode?(code: string, language: string | null): readonly MarkdownCodeSpan[];
  /** Cmd/Ctrl+click on a link. */
  onOpenLink(href: string): void;
  appearance: MarkdownEditorAppearance;
  testID?: string;
}
