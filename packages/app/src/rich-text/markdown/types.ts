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
  | "unstable"
  /** The editor's code failed to load. */
  | "unavailable";

export type MarkdownLineSeparator = "\n" | "\r\n" | "\r";

/**
 * Every link the editor draws names its destination, as the file does, in this attribute, whatever
 * `href` the caller gives it. A link copied within the editor keeps its destination through it.
 */
export const MARKDOWN_LINK_DESTINATION_ATTRIBUTE = "data-markdown-link-destination";

/** A point in page coordinates. */
export interface MarkdownPoint {
  x: number;
  y: number;
}

export interface MarkdownImage {
  src: string;
  alt: string;
  title: string | null;
  /**
   * Inside a line of text. An image alone on its line is drawn as a block, as the read-only
   * preview draws it.
   */
  inline: boolean;
}

/** The top trailing corner of a code block or a quote, outside the editable text. */
export interface MarkdownBlockCorner {
  kind: "code" | "quote";
  /** The pointer is over the block. */
  hovered: boolean;
  /** The block's body as shown: the code of a code block, the rendered text of a quote. */
  content(): HTMLElement | null;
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
/** Room kept clear at a block's top and end corner. */
export interface MarkdownBlockCopyRoom {
  top: number;
  end: number;
}

export interface MarkdownInlineCodeAppearance {
  /** Relative to the surrounding text. */
  fontScale: number;
  color: string;
  backgroundColor: string;
  borderColor: string;
}

export interface MarkdownCodeBlockAppearance extends MarkdownTextAppearance {
  backgroundColor: string;
  borderRadius: number;
  padding: number;
}

export interface MarkdownBlockquoteAppearance extends MarkdownTextAppearance {
  backgroundColor: string;
  borderColor: string;
  borderWidth: number;
  padding: number;
  /** Space between the border and the text, on top of the padding. */
  gap: number;
}

export interface MarkdownListAppearance {
  /** Start of an item's text from the list's edge. */
  indent: number;
  itemSpacing: number;
}

export interface MarkdownTaskListAppearance {
  checkboxSize: number;
  checkboxRadius: number;
  checkedColor: string;
  checkedTextColor: string;
}

export interface MarkdownTableAppearance {
  borderColor: string;
  borderWidth: number;
  borderRadius: number;
  cellPaddingVertical: number;
  cellPaddingHorizontal: number;
  headerBackgroundColor: string;
  headerColor: string;
  evenRowBackgroundColor: string;
  oddRowBackgroundColor: string;
}

export interface MarkdownThematicBreakAppearance {
  color: string;
  height: number;
}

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
  blockCopyRoom: MarkdownBlockCopyRoom;
  inlineCode: MarkdownInlineCodeAppearance;
  codeBlock: MarkdownCodeBlockAppearance;
  blockquote: MarkdownBlockquoteAppearance;
  list: MarkdownListAppearance;
  taskList: MarkdownTaskListAppearance;
  table: MarkdownTableAppearance;
  thematicBreak: MarkdownThematicBreakAppearance;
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
  /** Drawn in the corner of every code block and quote, such as a control that copies it. */
  renderBlockCorner(corner: MarkdownBlockCorner): ReactElement;
  highlightCode?(code: string, language: string | null): readonly MarkdownCodeSpan[];
  /**
   * Attributes of the `<a>` drawn for a link to `destination`, as the document holds it. The
   * browser follows its `href` on its own, as on a middle click, and other apps take it from the
   * clipboard; without one the link is inert. The destination itself is always drawn in
   * `MARKDOWN_LINK_DESTINATION_ATTRIBUTE`.
   */
  linkAttributes(destination: string): Readonly<Record<string, string>>;
  /** Cmd/Ctrl+click on a link. */
  onOpenLink(href: string): void;
  /**
   * Right click on a link, at a point in page coordinates. True when the caller shows its own
   * menu, so the browser's stays closed.
   */
  onLinkContextMenu(href: string, point: MarkdownPoint): boolean;
  appearance: MarkdownEditorAppearance;
  testID?: string;
}
