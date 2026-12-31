import { promptMatchRanges } from "@/rich-text";
import { textRunMatches, type TextRun } from "@/utils/text-run-ranges.web";

const BLOCKS = [
  ...["p", "pre", "li", "td", "th", "h1", "h2", "h3", "h4", "h5", "h6"].flatMap((tag) => [
    tag,
    `[data-paseo-markdown-tag="${tag}"]`,
  ]),
  '[role="math"][data-display="block"]',
].join(",");
const IGNORED =
  '[data-paseo-markdown-ignore="true"], [aria-hidden="true"], .katex-mathml, annotation, annotation-xml, button, [role="button"], svg, script, style';

/** Rendered rows carrying a source message identity, in reading order. */
export function findMessageRows(root: HTMLElement | null, messageId: string): HTMLElement[] {
  if (!root) return [];
  return Array.from(
    root.querySelectorAll<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`),
  );
}

/** Occurrences in one message, ordered by row and then by position inside the row. */
export function findMessageMatches(
  root: HTMLElement | null,
  messageId: string,
  query: string,
): Range[] {
  return findMessageRows(root, messageId).flatMap((row) => findRenderedMatches(row, query));
}

/** The elements of a row whose text is searched, each on its own. */
function searchedElements(row: HTMLElement): Iterable<HTMLElement> {
  // A plugin renderer owns the DOM of the message it replaced and sets no markers, so the
  // whole row is searched.
  if (row.dataset.pluginRow === "true") return [row];
  return row.querySelectorAll<HTMLElement>('[data-message-text="true"]');
}

/** The searched string a node draws, if it draws any. A line break inside a block is whitespace. */
function drawnText(node: Node): string | null {
  if (node instanceof Text) return node.data;
  return node instanceof HTMLBRElement ? "\n" : null;
}

/** Whether a plugin row shows what a node draws. */
function isDrawn(node: Node): boolean {
  // A line break breaks the line as long as it has a box, even an invisible one.
  if (node instanceof HTMLBRElement) return node.checkVisibility();
  return !!node.parentElement?.checkVisibility({ opacityProperty: true, visibilityProperty: true });
}

function renderedTextGroups(content: HTMLElement, pluginRow: boolean): TextRun[][] {
  const groups: TextRun[][] = [];
  // In a plugin row each div (a React Native View or Text) bounds a match.
  const blocks = pluginRow ? `${BLOCKS},div` : BLOCKS;
  let group: { block: Element; runs: TextRun[] } | undefined;
  const walker = document.createTreeWalker(content, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  let node: Node | null;
  while ((node = walker.nextNode())) {
    // Even an empty nested block separates the text before and after it.
    if (node instanceof Element && node.matches(blocks)) {
      group = undefined;
      continue;
    }
    const text = drawnText(node);
    if (text === null || node.parentElement?.closest(IGNORED)) continue;
    if (pluginRow && !isDrawn(node)) continue;
    const block = node.parentElement?.closest(blocks) ?? content;
    if (group?.block !== block) {
      group = { block, runs: [] };
      groups.push(group.runs);
    }
    group.runs.push({ node, text });
  }
  return groups;
}

/** Local offsets belong to the DOM that supplied the text, never to a host parser. */
export function findRenderedMatches(row: HTMLElement, query: string): Range[] {
  if (!query.trim()) return [];
  const source = query
    .trim()
    .split(/\s+/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("\\s+");
  const pattern = new RegExp(source, "giu");
  const pluginRow = row.dataset.pluginRow === "true";
  return Array.from(searchedElements(row)).flatMap(
    (content) =>
      // A sent prompt shortens what it names, so it is searched as written.
      promptMatchRanges(content, pattern) ??
      renderedTextGroups(content, pluginRow).flatMap((runs) => textRunMatches(runs, pattern)),
  );
}
