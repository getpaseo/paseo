export { parseHeadingFragment } from "./internal/fragment";

export const MARKDOWN_DOCUMENT_DATASET: Record<string, string> | undefined = undefined;

/** Native and GPUI Markdown views render headings inside a single text surface without DOM anchors. */
export function scrollToMarkdownHeading(_documentRoot: unknown, _fragment: string): boolean {
  return false;
}
