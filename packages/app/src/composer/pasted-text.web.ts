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

/** Paste linked HTML as Markdown through the browser's undoable editing command. */
export function pasteLinkedClipboardText(
  input: HTMLElement,
  clipboard: Pick<DataTransfer, "getData"> | null,
): boolean {
  const html = clipboard?.getData("text/html");
  if (!html) return false;

  // Parse in a detached document. Clipboard markup is never mounted in the app.
  const fragment = new DOMParser().parseFromString(html, "text/html");
  const destinations = linkDestinations(fragment);
  const plainText = clipboard!.getData("text/plain");
  // Copy actions already put complete Markdown on the clipboard. Keep that
  // representation, including tables and formatting, whenever it carries the URLs.
  if (containsDestinations(plainText, destinations)) return false;
  const text = markdown.turndown(fragment.body);
  input.focus();
  // Direct value assignment drops the textarea's undo history. This also emits
  // the normal input event so the editor publishes its new draft as for typing.
  return input.ownerDocument.execCommand("insertText", false, text);
}
