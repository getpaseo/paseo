import TurndownService from "turndown";
import { tables } from "turndown-plugin-gfm";
import { createAssistantMarkdownParser } from "@/utils/assistant-markdown-parser";

const markdown = new TurndownService({
  codeBlockStyle: "fenced",
  bulletListMarker: "-",
});
// Heading tables become Markdown. Headerless tables become readable text: the
// GFM plugin would otherwise keep their HTML, which is how an email layout
// lands in the composer as raw tags.
markdown.use(tables);
markdown.addRule("rowlessTable", {
  filter: (node) => node.nodeName === "TABLE" && (node as HTMLTableElement).rows.length === 0,
  replacement: (content) => (content ? `\n\n${content}\n\n` : ""),
});
markdown.addRule("headerlessTable", {
  filter: (node: HTMLElement) => {
    if (node.nodeName !== "TABLE") return false;
    const row = (node as HTMLTableElement).rows[0];
    return row !== undefined && !isHeadingRow(row);
  },
  replacement: (content: string) => {
    const text = content.trim();
    return text ? `\n\n${text}\n\n` : "";
  },
});
markdown.addRule("headerlessRow", {
  filter: (node: HTMLElement) => node.nodeName === "TR" && isInHeaderlessTable(node),
  replacement: (content: string) => `\n${content.trim()}`,
});
markdown.addRule("tableCell", {
  filter: ["th", "td"],
  replacement: (content, node) => {
    if (isInHeaderlessTable(node)) {
      const cell = content.trim();
      if (!cell) return "";
      return (node as HTMLTableCellElement).cellIndex === 0 ? cell : ` ${cell}`;
    }
    const prefix = node.previousElementSibling ? " " : "| ";
    const cell = content.trim().replace(/\|/g, "\\|").replace(/ *\n/g, "<br>");
    return `${prefix}${cell} |`;
  },
});
const copiedMarkdown = createAssistantMarkdownParser();

// Same heading test as turndown-plugin-gfm. That plugin keeps every other table as HTML.
function isFirstTableBody(element: Node): boolean {
  const previous = element.previousSibling;
  return (
    element.nodeName === "TBODY" &&
    (previous === null ||
      (previous.nodeName === "THEAD" && /^\s*$/i.test(previous.textContent ?? "")))
  );
}

function isHeadingRow(row: HTMLTableRowElement): boolean {
  const parent = row.parentNode;
  if (!parent) return false;
  if (parent.nodeName === "THEAD") return true;
  return (
    parent.firstChild === row &&
    (parent.nodeName === "TABLE" || isFirstTableBody(parent)) &&
    row.childNodes.length > 0 &&
    Array.from(row.childNodes).every((cell) => cell.nodeName === "TH")
  );
}

function isInHeaderlessTable(node: Element): boolean {
  const table = node.closest("table");
  if (!table) return false;
  const row = (table as HTMLTableElement).rows[0];
  return row !== undefined && !isHeadingRow(row);
}

function linkDestinations(fragment: Document): string[] {
  return Array.from(fragment.querySelectorAll("a[href]"), (link) => link.getAttribute("href")!);
}

function containsDestinations(plainText: string, destinations: string[]): boolean {
  if (destinations.every((url) => plainText.includes(url))) return true;

  // Copy normalizes Markdown URLs in HTML (percent encoding, internationalized
  // domains). Compare parsed destinations using that same parser, not URL spelling.
  const rendered = new DOMParser().parseFromString(copiedMarkdown.render(plainText), "text/html");
  const links = new Set(linkDestinations(rendered));
  return destinations.every((url) => plainText.includes(url) || links.has(url));
}

// A full-page copy carries the page chrome: dozens of navigation links and far
// more markup than a fragment of text. Paste those as plain text, as other apps
// do, while a copied notice keeps its link conversion.
const PAGE_HTML_LIMIT = 100_000;
const PAGE_LINK_LIMIT = 20;

function isPageSizedClipboard(html: string, destinations: string[]): boolean {
  return html.length > PAGE_HTML_LIMIT || destinations.length > PAGE_LINK_LIMIT;
}

/**
 * Markdown for a paste whose HTML carries link destinations its plain text omits, or null when the
 * plain text already says everything and should be pasted as is.
 */
export function convertLinkedPasteToMarkdown(
  html: string | null,
  plainText: string,
): string | null {
  if (!html) return null;

  // Parse in a detached document. Clipboard markup is never mounted in the app.
  const fragment = new DOMParser().parseFromString(html, "text/html");
  const destinations = linkDestinations(fragment);
  if (isPageSizedClipboard(html, destinations)) return null;
  // Copy actions already put complete Markdown on the clipboard. Keep that
  // representation, including tables and formatting, whenever it carries the URLs.
  if (containsDestinations(plainText, destinations)) return null;
  return markdown.turndown(fragment.body);
}
