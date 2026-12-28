import { selectedPromptPills } from "@/rich-text";

// A selection that takes in a prompt pill is read from the DOM: the browser's own plain text holds
// the pill's short label, on lines of its own. This breaks lines where the browser's copy does.

/** The plain text of a selection that takes in a prompt pill. Null for any other selection. */
export function createPromptSelectionText(selection: Selection | null): string | null {
  if (selection?.rangeCount !== 1) return null;
  const range = selection.getRangeAt(0);
  const pills = selectedPromptPills(range);
  return pills && readPlainText(range, pills);
}

/** What `range` reads as, with each element in `replacements` written as its string. */
function readPlainText(range: Range, replacements: ReadonlyMap<Element, string>): string {
  const copy = new PlainText();

  function readText(node: Text): void {
    const style = getComputedStyle(node.parentElement!);
    if (style.userSelect === "none" || style.visibility !== "visible") return;
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : node.length;
    copy.write(node.data.slice(start, end));
  }

  function readElement(node: Element): void {
    const style = getComputedStyle(node);
    const { display, userSelect, visibility } = style;
    if (display === "none") return;
    const replacement = replacements.get(node);
    if (replacement !== undefined) {
      if (userSelect !== "none" && visibility === "visible") copy.write(replacement);
      return;
    }
    if (node.tagName === "BR") {
      copy.write("\n");
      return;
    }
    const isCell = display === "table-cell";
    const isBlock = !isCell && !display.startsWith("inline") && display !== "contents";
    if (isCell && node.previousElementSibling) copy.tab();
    if (isBlock) copy.breakLine("\n");
    for (const child of node.childNodes) read(child);
    if (isBlock) copy.breakLine(endsWithBlankLine(node, style) ? "\n\n" : "\n");
  }

  function read(node: Node): void {
    if (!range.intersectsNode(node)) return;
    if (node instanceof Text) readText(node);
    else if (node instanceof Element) readElement(node);
  }

  const ancestor = range.commonAncestorContainer;
  const element = ancestor instanceof Element ? ancestor : ancestor.parentElement!;
  // A selection inside a replaced element reads that element.
  const enclosing = Array.from(replacements.keys()).find((replaced) => replaced.contains(element));
  read(enclosing ?? element);
  return copy.toString();
}

/** Chrome sets a paragraph or heading with a wide bottom margin apart with a blank line. */
function endsWithBlankLine(node: Element, style: CSSStyleDeclaration): boolean {
  if (!/^(P|H[1-6])$/.test(node.tagName)) return false;
  return parseFloat(style.marginBottom) * 2 >= parseFloat(style.fontSize);
}

/**
 * Text written run by run. A line break asked for between two runs is written once, before the
 * second run, and not at all at either end.
 */
class PlainText {
  private text = "";
  private lineBreak: "" | "\n" | "\n\n" = "";

  breakLine(lineBreak: "\n" | "\n\n"): void {
    if (lineBreak.length > this.lineBreak.length) this.lineBreak = lineBreak;
  }

  /** The tab before a table cell, kept for an empty one. A line not yet started takes none. */
  tab(): void {
    if (this.lineBreak || !this.text || this.text.endsWith("\n")) return;
    this.text += "\t";
  }

  write(run: string): void {
    if (!run) return;
    let lineBreak: string = this.text ? this.lineBreak : "";
    // The text's own trailing newline is the first of the line breaks.
    if (this.text.endsWith("\n")) lineBreak = lineBreak.slice(1);
    this.text += lineBreak + run;
    this.lineBreak = "";
  }

  toString(): string {
    return this.text;
  }
}
