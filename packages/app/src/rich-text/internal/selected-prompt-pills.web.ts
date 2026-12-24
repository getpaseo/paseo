import { TEXT_PILL_SELECTOR } from "./pill.web";

// The text of a selection with each pill written out as its source. A pill shows a short label and
// the browser lays its parts out as lines of their own, so neither `Range.toString()` nor the
// selection's text holds the prompt. This reads the selected DOM instead and breaks lines where the
// browser's plain-text copy does.

/**
 * What `range` copies, in reading order, when it takes in part of a `PromptText` pill. Null when it
 * takes in none, which leaves the copy to whoever owns it otherwise.
 */
export function selectedPromptSource(range: Range): string | null {
  const ancestor = range.commonAncestorContainer;
  const element = ancestor instanceof Element ? ancestor : ancestor.parentElement;
  if (range.collapsed || !element) return null;
  // A selection inside one pill has an ancestor below the pill itself.
  const root = element.closest(TEXT_PILL_SELECTOR) ?? element;
  if (!root.matches(TEXT_PILL_SELECTOR) && !root.querySelector(TEXT_PILL_SELECTOR)) return null;

  const copy = new PlainText();
  let tookPill = false;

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
    if (node.matches(TEXT_PILL_SELECTOR)) {
      if (userSelect === "none" || visibility !== "visible" || !takesIn(range, node)) return;
      tookPill = true;
      copy.write(node.getAttribute("data-token-source")!);
      return;
    }
    if (node.tagName === "BR") {
      copy.write("\n");
      return;
    }
    const isBlock = !display.startsWith("inline") && display !== "contents";
    const isCell = display === "table-cell";
    if (isCell) copy.separate("\t");
    else if (isBlock) copy.separate("\n");
    for (const child of node.childNodes) read(child);
    if (isBlock && !isCell) copy.separate(endsWithBlankLine(node, style) ? "\n\n" : "\n");
  }

  function read(node: Node): void {
    if (!range.intersectsNode(node)) return;
    if (node instanceof Text) readText(node);
    else if (node instanceof Element) readElement(node);
  }

  read(root);
  return tookPill ? copy.toString() : null;
}

/**
 * Whether `range` selects something of `pill`: a character of its label, or its icon. A boundary
 * resting on either edge of the pill selects nothing of it.
 */
function takesIn(range: Range, pill: Element): boolean {
  const selected = document.createRange();
  selected.selectNodeContents(pill);
  if (range.compareBoundaryPoints(Range.START_TO_START, selected) > 0) {
    selected.setStart(range.startContainer, range.startOffset);
  }
  if (range.compareBoundaryPoints(Range.END_TO_END, selected) < 0) {
    selected.setEnd(range.endContainer, range.endOffset);
  }
  const content = selected.cloneContents();
  return content.textContent !== "" || content.querySelector("svg") !== null;
}

/** Chrome sets a paragraph or heading with a wide bottom margin apart with a blank line. */
function endsWithBlankLine(node: Element, style: CSSStyleDeclaration): boolean {
  if (!/^(P|H[1-6])$/.test(node.tagName)) return false;
  return parseFloat(style.marginBottom) * 2 >= parseFloat(style.fontSize);
}

type Separator = "" | "\t" | "\n" | "\n\n";

/**
 * Text written run by run. A separator asked for between two runs is written once, before the
 * second run, and not at all at either end.
 */
class PlainText {
  private text = "";
  private separator: Separator = "";

  separate(separator: "\t" | "\n" | "\n\n"): void {
    // The widest one asked for wins, and any line break outranks the tab between two cells.
    if (separator === "\t" && this.separator) return;
    if (separator.length >= this.separator.length) this.separator = separator;
  }

  write(run: string): void {
    if (!run) return;
    let separator: string = this.text ? this.separator : "";
    // The text's own trailing newline is the first of the line breaks.
    if (this.text.endsWith("\n") && separator.startsWith("\n")) separator = separator.slice(1);
    this.text += separator + run;
    this.separator = "";
  }

  toString(): string {
    return this.text;
  }
}
