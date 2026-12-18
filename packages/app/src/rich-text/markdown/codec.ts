// The seam a Markdown engine fills. The pure core (eligibility, reconcile) works only through these
// contracts, so replacing the engine means implementing them again and running the same suites.

import type { MarkdownEditorProps } from "./types";

export interface MarkdownBlock {
  /** Exact source text of one top-level block. */
  source: string;
  /** Exact text between this block and the next, or the end of input. */
  separator: string;
  /** What the editor writes for this block, parsed on its own without its neighbours. */
  canonical: string;
}

export interface ParsedMarkdown {
  /** Blank lines before the first block. */
  leading: string;
  blocks: readonly MarkdownBlock[];
}

export interface MarkdownCodec {
  /** LF input. Null when the source cannot be attributed block by block. Needs no DOM. */
  parse(source: string): ParsedMarkdown | null;
  /**
   * LF input. The info-string language of every fenced code block, in quotes and list items too,
   * lowercased; empty for a fence without one. Indented code has no language and is not listed.
   */
  codeLanguages(source: string): readonly string[];
}

export interface MarkdownEngineViewProps extends Pick<
  MarkdownEditorProps,
  | "onSave"
  | "renderImage"
  | "renderBlockCorner"
  | "highlightCode"
  | "linkAttributes"
  | "onOpenLink"
  | "onLinkContextMenu"
  | "appearance"
  | "testID"
> {
  /** LF Markdown to show. A new revision replaces the document and clears undo history. */
  source: string;
  /** Changes whenever `source` is to be shown again, even as the same text. */
  revision: number;
  /** Canonical Markdown of every top-level block, once the editor shows `source`. */
  onLoad(blocks: readonly string[]): void;
  /** Canonical Markdown of every top-level block, after each user edit but Undo and Redo. */
  onBlocksChange(blocks: readonly string[]): void;
  /** Canonical Markdown of every top-level block, after each Undo and Redo. */
  onBlocksRestore(blocks: readonly string[]): void;
}
