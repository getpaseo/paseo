import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";
import { MARKDOWN_LINK_DESTINATION_ATTRIBUTE } from "@/rich-text";
import {
  createCodeClipboardContent,
  createSelectionClipboardContent,
  type MarkdownClipboardContent,
} from "@/utils/rich-clipboard";
import {
  KATEX_MATHML_SELECTOR,
  MARKDOWN_ADMONITION_TITLE_ATTRIBUTE,
  MARKDOWN_ADMONITION_TYPE_ATTRIBUTE,
  MARKDOWN_COPY_IMAGE_SOURCES_ATTRIBUTE,
  MARKDOWN_COPY_ALIGN_ATTRIBUTE,
  MARKDOWN_COPY_ALT_ATTRIBUTE,
  MARKDOWN_COPY_FENCE_SOURCE_ATTRIBUTE,
  MARKDOWN_COPY_IGNORE_ATTRIBUTE,
  MARKDOWN_COPY_LANGUAGE_ATTRIBUTE,
  MARKDOWN_COPY_LIST_MARKER_ATTRIBUTE,
  MARKDOWN_COPY_LIST_START_ATTRIBUTE,
  MARKDOWN_COPY_LINK_TITLE_ATTRIBUTE,
  MARKDOWN_COPY_SRC_ATTRIBUTE,
  MARKDOWN_COPY_TAG_ATTRIBUTE,
  MARKDOWN_COPY_RECOGNIZED_LINK_ATTRIBUTE,
  MARKDOWN_COPY_UNWRAP_ATTRIBUTE,
  MARKDOWN_MATH_DISPLAY_ATTRIBUTE,
  MARKDOWN_MATH_SOURCE_ATTRIBUTE,
  TRAILING_CODE_LINE_BREAKS,
} from "./markup";

const ASSISTANT_MESSAGE_SELECTOR = '[data-testid="assistant-message"]';
const MESSAGE_ROW_SELECTOR = "[data-message-id]";
const CHAT_SCROLL_SELECTOR = '[data-testid="agent-chat-scroll"]';
const messageRowSelector = (messageId: string) => `[data-message-id="${CSS.escape(messageId)}"]`;
const CODE_BLOCK_SELECTOR = `pre, [${MARKDOWN_COPY_TAG_ATTRIBUTE}="pre"]`;
const CODE_REGION_SELECTOR = `${CODE_BLOCK_SELECTOR}, code, [${MARKDOWN_COPY_TAG_ATTRIBUTE}="code"]`;
const IMAGE_FRAME_SELECTOR = `img, [${MARKDOWN_COPY_TAG_ATTRIBUTE}="img"]`;

const SEMANTIC_TAGS =
  "p,blockquote,br,code,pre,h1,h2,h3,h4,h5,h6,hr,img,li,ol,ul,strong,em,s,del,table,thead,tbody,tr,th,td";
function semanticTag(element: Element): string | null {
  return (
    element.getAttribute(MARKDOWN_COPY_TAG_ATTRIBUTE) ??
    (element.matches(SEMANTIC_TAGS) ? element.tagName.toLowerCase() : null)
  );
}
function copySemanticAttributes(original: Element, copy: Element): void {
  const tag = semanticTag(original);
  if (!tag || original.hasAttribute(MARKDOWN_COPY_TAG_ATTRIBUTE)) return;
  copy.setAttribute(MARKDOWN_COPY_TAG_ATTRIBUTE, tag);
  if (tag === "ol")
    copy.setAttribute(MARKDOWN_COPY_LIST_START_ATTRIBUTE, original.getAttribute("start") ?? "1");
  if (tag === "img") {
    const url = original.getAttribute("src") ?? "";
    const encodedSources = original
      .closest(`[${MARKDOWN_COPY_IMAGE_SOURCES_ATTRIBUTE}]`)
      ?.getAttribute(MARKDOWN_COPY_IMAGE_SOURCES_ATTRIBUTE);
    const sources: Record<string, string> = encodedSources ? JSON.parse(encodedSources) : {};
    copy.setAttribute(MARKDOWN_COPY_SRC_ATTRIBUTE, sources[url] ?? url);
    copy.setAttribute(MARKDOWN_COPY_ALT_ATTRIBUTE, original.getAttribute("alt") ?? "");
  }
  if (tag === "td" || tag === "th") {
    const align = (original as HTMLElement).style.textAlign;
    if (align) copy.setAttribute(MARKDOWN_COPY_ALIGN_ATTRIBUTE, align);
  }
  if (tag === "pre") copyCodeLanguage(original, copy);
  // A browser draws no line for a break that ends its block, as an editor leaves after an image.
  if (tag === "br" && endsItsBlock(original)) copy.setAttribute(MARKDOWN_COPY_IGNORE_ATTRIBUTE, "");
}

/** The language of `<pre><code class="language-ts">`, as HTML code blocks carry it. */
function copyCodeLanguage(original: Element, copy: Element): void {
  const className = original.querySelector(":scope > code")?.className ?? "";
  const language = /(?:^|\s)language-(\S+)/.exec(className)?.[1];
  if (language) copy.setAttribute(MARKDOWN_COPY_LANGUAGE_ATTRIBUTE, language);
}

function endsItsBlock(element: Element): boolean {
  let node: Element = element;
  for (;;) {
    for (let next = node.nextSibling; next; next = next.nextSibling) {
      if (next.nodeType !== Node.TEXT_NODE || next.textContent) return false;
    }
    const parent = node.parentElement;
    if (!parent) return true;
    if (getComputedStyle(parent).display !== "inline") return true;
    node = parent;
  }
}

/**
 * Holds the fragment text/html Markdown names an editor's link at. The fragment is unique to one
 * copy, so a link the text names cannot take an editor link's place.
 */
const EDITOR_LINK_PLACEHOLDER_ATTRIBUTE = "data-paseo-editor-link-placeholder";

/** A link as an editor drew it: the `href` the browser may follow, if any, and its destination. */
interface DrawnLink {
  href: string | null;
  destination: string;
}

function createTurndown(flavor: "markdown" | "plain"): TurndownService {
  const turndown = new TurndownService({
    bulletListMarker: "-",
    codeBlockStyle: "fenced",
    emDelimiter: "_",
    strongDelimiter: "**",
  });
  turndown.use(gfm);
  // text/plain still carries tables as GFM syntax, so a cell's pipe stays escaped there.
  // A row is one line, so a cell's line break goes back to `<br>`.
  turndown.addRule("escapedGfmTableCell", {
    filter: ["th", "td"],
    replacement: (content, node) => {
      const index = node.parentNode ? Array.from(node.parentNode.childNodes).indexOf(node) : 0;
      const prefix = index === 0 ? "| " : " ";
      return `${prefix}${content.replace(/\|/g, "\\|").replace(/ *\n/g, "<br>")} |`;
    },
  });
  // A link Paseo recognized pastes as the text the reply showed. Rich paste keeps it as a
  // link when it points to a web page, such as a forge reference.
  turndown.addRule("recognizedLink", {
    filter: (node) =>
      node.nodeName === "A" &&
      node.hasAttribute(MARKDOWN_COPY_RECOGNIZED_LINK_ATTRIBUTE) &&
      (flavor === "plain" || !isWebUrl(node.getAttribute("href") ?? "")),
    replacement: (content) => content,
  });
  if (flavor === "markdown") {
    // Turndown leaves `<` unescaped, so displayed text such as `<http://localhost>`
    // would render back into text/html as an autolink.
    const escapeMarkdown = turndown.escape.bind(turndown);
    // A `!` before a link would render it as an image.
    turndown.escape = (text) => escapeMarkdown(text).replace(/</g, "\\<").replace(/!/g, "\\!");
    // An editor's link renders into text/html at its placeholder, which takes the link as drawn.
    turndown.addRule("editorLink", {
      filter: (node) =>
        node.nodeName === "A" && node.hasAttribute(EDITOR_LINK_PLACEHOLDER_ATTRIBUTE),
      replacement: (content, node) =>
        `[${content}](${node.getAttribute(EDITOR_LINK_PLACEHOLDER_ATTRIBUTE)})`,
    });
  } else {
    turndown.escape = (text) => text;
  }
  // An admonition copies as its `> [!TYPE]` source.
  turndown.addRule("admonition", {
    filter: (node) => node.hasAttribute(MARKDOWN_ADMONITION_TYPE_ATTRIBUTE),
    replacement: (content, node) => {
      const type = (node as Element)
        .getAttribute(MARKDOWN_ADMONITION_TYPE_ATTRIBUTE)!
        .toUpperCase();
      const body = content.replace(/^\n+|\n+$/g, "");
      return `\n\n${`[!${type}]\n${body}`.replace(/^/gm, "> ")}\n\n`;
    },
  });
  // Rendered math copies back as `$tex$` (inline) or `$$\ntex\n$$` (block).
  turndown.addRule("mathSource", {
    filter: (node) => node.hasAttribute(MARKDOWN_MATH_SOURCE_ATTRIBUTE),
    replacement: (_content, node) => {
      const element = node as Element;
      const source = element.getAttribute(MARKDOWN_MATH_SOURCE_ATTRIBUTE) ?? "";
      const isBlock = element.getAttribute(MARKDOWN_MATH_DISPLAY_ATTRIBUTE) === "block";
      const formatted = flavor === "markdown" ? turndown.escape(source) : source;
      return isBlock ? `\n\n${formatted}\n\n` : formatted;
    },
  });
  turndown.addRule("gfmStrikethrough", {
    filter: ["del", "s"],
    replacement: (content) => `~~${content}~~`,
  });
  turndown.addRule("compactListItem", {
    filter: "li",
    replacement: (content, node, options) => {
      const item = content
        .replace(/^\n+/, "")
        .replace(/\n+$/, "\n")
        // Every non-empty line, so indented code lines stay inside the item.
        .replace(/\n(?=[^\n])/g, "\n    ");
      const parent = node.parentElement;
      if (parent?.nodeName !== "OL") {
        return `${options.bulletListMarker} ${item}\n`;
      }
      return `${node.getAttribute("value")}. ${item}\n`;
    },
  });
  return turndown;
}

function isWebUrl(href: string): boolean {
  return /^https?:\/\//i.test(href);
}

const markdownTurndown = createTurndown("markdown");
const plainTurndown = createTurndown("plain");

/**
 * A fence rendered as something other than its code, such as a Mermaid diagram, carries
 * its source in an attribute. Put the code block back so the fence is what gets copied.
 */
function restoreFenceSources(container: Element): void {
  for (const region of container.querySelectorAll(`[${MARKDOWN_COPY_FENCE_SOURCE_ATTRIBUTE}]`)) {
    const source = region.getAttribute(MARKDOWN_COPY_FENCE_SOURCE_ATTRIBUTE);
    if (source === null) continue;
    const pre = document.createElement("pre");
    const code = document.createElement("code");
    const language = region.getAttribute(MARKDOWN_COPY_LANGUAGE_ATTRIBUTE);
    if (language) code.className = `language-${language}`;
    code.textContent = source;
    pre.append(code);
    region.replaceWith(pre);
  }
}

/**
 * Clipboard payload for everything inside `element`, without the element's own syntax:
 * a quote's body carries no `>` prefix. Null when there is nothing to copy.
 */
export function createElementClipboardContent(element: Element): MarkdownClipboardContent | null {
  const container = document.createElement("div");
  container.append(...Array.from(element.childNodes, (child) => child.cloneNode(true)));
  const originals = element.querySelectorAll("*");
  const copies = container.querySelectorAll("*");
  originals.forEach((original, index) => copySemanticAttributes(original, copies[index]!));
  restoreFenceSources(container);
  restoreAdmonitions(container);
  restoreMarkdownElements(container);
  return clipboardContentFromMarkup(container);
}

/** Takes a container the caller built to copy: its links name their destination once it returns. */
function clipboardContentFromMarkup(container: HTMLElement): MarkdownClipboardContent | null {
  const drawnLinks = placeEditorLinks(container);
  const markdown = markdownTurndown.turndown(container).trim();
  if (!markdown) {
    return null;
  }
  // text/plain carries unescaped Markdown: a plain target shows backslashes literally.
  // text/html is rendered from escaped Markdown, so literal Markdown characters stay
  // literal in a rich target. Only text/plain names a link's destination as the file does: a
  // rich target gets the link the browser may follow, or its label.
  restoreLinkDestinations(container);
  const plainText = plainTurndown.turndown(container).trim();
  const content = createSelectionClipboardContent(markdown, plainText);
  return { ...content, html: richClipboardMarkup(content.html, drawnLinks) };
}

function richClipboardMarkup(html: string, drawnLinks: ReadonlyMap<string, DrawnLink>): string {
  const container = document.createElement("div");
  container.innerHTML = html;
  drawLinks(container, drawnLinks);
  flattenClipboardListMarkup(container);
  return container.innerHTML;
}

/** Gives each editor link a placeholder of its own, and returns each as drawn by placeholder. */
function placeEditorLinks(container: HTMLElement): Map<string, DrawnLink> {
  const copy = Math.random().toString(36).slice(2);
  const drawnLinks = new Map<string, DrawnLink>();
  container.querySelectorAll(`a[${MARKDOWN_LINK_DESTINATION_ATTRIBUTE}]`).forEach((link, index) => {
    const placeholder = `#paseo-editor-link-${copy}-${index}`;
    link.setAttribute(EDITOR_LINK_PLACEHOLDER_ATTRIBUTE, placeholder);
    drawnLinks.set(placeholder, {
      href: link.getAttribute("href"),
      destination: link.getAttribute(MARKDOWN_LINK_DESTINATION_ATTRIBUTE) ?? "",
    });
  });
  return drawnLinks;
}

/**
 * Rich paste gets an editor's links as drawn, so other apps follow only what the editor lets the
 * browser follow, and an editor reads the destination back.
 */
function drawLinks(container: HTMLElement, drawnLinks: ReadonlyMap<string, DrawnLink>): void {
  for (const link of container.querySelectorAll("a[href]")) {
    const drawn = drawnLinks.get(link.getAttribute("href") ?? "");
    if (!drawn) continue;
    link.removeAttribute("href");
    if (drawn.href !== null) link.setAttribute("href", drawn.href);
    link.setAttribute(MARKDOWN_LINK_DESTINATION_ATTRIBUTE, drawn.destination);
  }
}

export function createAssistantSelectionClipboardContent(
  selection: Selection | null,
): MarkdownClipboardContent | null {
  if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) {
    return null;
  }

  const range = startAfterImageFrame(selection.getRangeAt(0));
  const parts = selectedMessageParts(range)?.filter((part) => selectsContent(part.range));
  if (!parts?.length) {
    return null;
  }

  if (parts.length === 1) {
    const partialCode = createPartialCodeContent(range, parts[0]!.message);
    if (partialCode) {
      return partialCode;
    }
  }

  const container = document.createElement("div");
  for (const part of parts) {
    container.append(cloneMarkdownSelection(part.range, part.message));
  }
  restoreMarkdownElements(container);
  return clipboardContentFromMarkup(container);
}

/**
 * A drag that starts in the gap below an image anchors at the start of the image's
 * rendered internals, ahead of the hidden `img`, while only the text after it is
 * highlighted. Pressing on the image itself opens it instead of starting a selection,
 * so a selection that starts inside an image, before any of its text, and ends past it
 * starts after the image. A failed image shows its error as text, and a selection
 * starting in that text keeps the image.
 */
function startAfterImageFrame(range: Range): Range {
  const start =
    range.startContainer instanceof Element
      ? range.startContainer
      : range.startContainer.parentElement;
  const frame = start?.closest(IMAGE_FRAME_SELECTOR);
  if (!frame || frame.contains(range.endContainer)) {
    return range;
  }
  const insideFrame = range.cloneRange();
  insideFrame.setEnd(frame, frame.childNodes.length);
  if (insideFrame.toString()) {
    return range;
  }
  const afterFrame = range.cloneRange();
  afterFrame.setStartAfter(frame);
  return afterFrame;
}

/**
 * Partly-selected code copies as the code itself, never through Turndown.
 *
 * `removeUnselectedSemantics` strips the `pre`/`code` tags from a partial selection,
 * which is right for the Markdown syntax but leaves the code being serialized as
 * prose: Turndown collapses the indentation and the line breaks, and escapes
 * Markdown-significant characters inside it. Two selected lines arrive as one.
 *
 * A selection contained inside code always copies as code, even when it contains every
 * character. A selection that crosses the code boundary stays on the Markdown path so
 * a complete block retains its fence. Crossing means selecting content outside the code:
 * a drag that starts or ends in the gap beside a block anchors at the edge of the
 * neighbouring block, which selects nothing there.
 */
function createPartialCodeContent(range: Range, message: Element): MarkdownClipboardContent | null {
  const region = selectedCodeRegion(range, message);
  if (!region) {
    return null;
  }

  const code = selectedCodeText(range);
  if (!code) {
    return null;
  }

  // `closest` stops at the inner `code` span, but the fence language lives on the
  // outer `pre` wrapper.
  const fence = region.closest(CODE_BLOCK_SELECTOR);

  // Only multi-line code earns markup in the html half, and only because HTML would
  // otherwise collapse the newlines. A single line stays undecorated, like every
  // other partial selection.
  const block = Boolean(fence) && code.includes("\n");
  return createCodeClipboardContent(code, {
    language: fence?.getAttribute(MARKDOWN_COPY_LANGUAGE_ATTRIBUTE),
    block,
  });
}

function selectedCodeRegion(range: Range, message: Element): Element | null {
  const edgeRegions = [range.startContainer, range.endContainer].map((node) =>
    closestCodeRegion(node, message),
  );
  return (
    edgeRegions.find(
      // Measure against the whole block, so its own hover Copy button is not outside it.
      (edge) => edge && selectsNothingOutside(range, edge.closest(CODE_BLOCK_SELECTOR) ?? edge),
    ) ?? null
  );
}

function closestCodeRegion(node: Node, message: Element): Element | null {
  const element = node instanceof Element ? node : node.parentElement;
  const region = element?.closest(CODE_REGION_SELECTOR) ?? null;
  if (!region || !message.contains(region)) {
    return null;
  }
  // A selection sitting entirely inside the block's own hover Copy button is not
  // code. `cloneContents` of a single text node drops the ignore marker with the
  // element that carried it, so this has to be asked of the live DOM.
  return element?.closest(`[${MARKDOWN_COPY_IGNORE_ATTRIBUTE}]`) ? null : region;
}

function selectedCodeText(range: Range): string {
  const fragment = range.cloneContents();
  // The hover Copy button lives inside the `pre`, so a selection that reaches the
  // end of the block sweeps it up too.
  for (const ignored of fragment.querySelectorAll(`[${MARKDOWN_COPY_IGNORE_ATTRIBUTE}]`)) {
    ignored.remove();
  }
  // Deliberately untrimmed — leading indentation is part of the code. Trailing line
  // breaks are the exception: newlines are their own text nodes between rendered
  // lines, so a selection that overshoots the end of a line sweeps one in.
  return (fragment.textContent ?? "").replace(TRAILING_CODE_LINE_BREAKS, "");
}

function flattenClipboardListMarkup(container: HTMLElement): void {
  const lists = Array.from(container.querySelectorAll("ul, ol")).toReversed();
  for (const list of lists) {
    const replacement = document.createDocumentFragment();
    const items = Array.from(list.children).filter((child) => child.tagName === "LI");
    const start = list.tagName === "OL" ? Number(list.getAttribute("start") ?? 1) : null;

    items.forEach((item, index) => {
      const line = document.createElement("div");
      line.append(start === null ? "- " : `${start + index}. `);
      const nestedLines: HTMLDivElement[] = [];
      let hasParagraph = false;
      for (const child of Array.from(item.childNodes)) {
        if (child instanceof HTMLDivElement) {
          nestedLines.push(child);
        } else if (child instanceof HTMLParagraphElement) {
          if (hasParagraph) {
            line.append(document.createElement("br"), document.createElement("br"));
          }
          line.append(...child.childNodes);
          hasParagraph = true;
        } else {
          line.append(child);
        }
      }
      replacement.append(line, ...nestedLines);
    });
    list.replaceWith(replacement);
  }
}

function cloneMarkdownSelection(range: Range, message: Element): Node {
  const clonedMessage = message.cloneNode(true) as Element;
  const clonedRange = cloneRangeInto(range, message, clonedMessage);
  removeUnselectedSemantics(range, message, clonedMessage);

  let selected: Node = clonedRange.cloneContents();
  let ancestor =
    range.commonAncestorContainer instanceof Element
      ? range.commonAncestorContainer
      : range.commonAncestorContainer.parentElement;

  while (ancestor && ancestor !== message) {
    if (shouldPreserveSemanticElement(range, ancestor)) {
      const wrapper = ancestor.cloneNode(false) as Element;
      copySemanticAttributes(ancestor, wrapper);
      normalizeOrderedListStart(wrapper, ancestor, range);
      wrapper.append(selected);
      selected = wrapper;
    }
    ancestor = ancestor.parentElement;
  }

  return selected;
}

function cloneRangeInto(range: Range, source: Element, clone: Element): Range {
  const clonedRange = document.createRange();
  clonedRange.setStart(
    nodeAtPath(clone, nodePath(source, range.startContainer)),
    range.startOffset,
  );
  clonedRange.setEnd(nodeAtPath(clone, nodePath(source, range.endContainer)), range.endOffset);
  return clonedRange;
}

function nodePath(root: Node, node: Node): number[] {
  const path: number[] = [];
  let current = node;
  while (current !== root) {
    const parent = current.parentNode;
    if (!parent) {
      throw new Error("Selection boundary is outside its assistant message");
    }
    path.unshift(Array.from(parent.childNodes).findIndex((child) => child === current));
    current = parent;
  }
  return path;
}

function nodeAtPath(root: Node, path: number[]): Node {
  let current = root;
  for (const index of path) {
    const child = current.childNodes[index];
    if (!child) {
      throw new Error("Cloned assistant message does not match the selection source");
    }
    current = child;
  }
  return current;
}

function removeUnselectedSemantics(range: Range, source: Element, clone: Element): void {
  const selector = `[${MARKDOWN_COPY_TAG_ATTRIBUTE}], [${MARKDOWN_MATH_SOURCE_ATTRIBUTE}], a, ${SEMANTIC_TAGS}`;
  const originals = Array.from(source.querySelectorAll(selector));
  const copies = Array.from(clone.querySelectorAll(selector));

  originals.forEach((original, index) => {
    const copy = copies[index];
    if (original.hasAttribute(MARKDOWN_MATH_SOURCE_ATTRIBUTE)) {
      if (copy && (!range.intersectsNode(original) || !hasSelectedAllContents(range, original))) {
        copy.removeAttribute(MARKDOWN_MATH_SOURCE_ATTRIBUTE);
        copy.removeAttribute(MARKDOWN_MATH_DISPLAY_ATTRIBUTE);
      }
      return;
    }
    if (copy) copySemanticAttributes(original, copy);
    if (!copy || shouldPreserveSemanticElement(range, original)) {
      if (copy) {
        normalizeOrderedListStart(copy, original, range);
      }
      return;
    }
    const tag = semanticTag(original);
    if (tag && isBlockBoundary(tag)) {
      copy.setAttribute(MARKDOWN_COPY_TAG_ATTRIBUTE, "p");
      return;
    }
    copy.removeAttribute(MARKDOWN_COPY_TAG_ATTRIBUTE);
    if (copy.matches(SEMANTIC_TAGS) || copy.tagName === "A") {
      copy.setAttribute(MARKDOWN_COPY_UNWRAP_ATTRIBUTE, "true");
    }
  });
}

function shouldPreserveSemanticElement(range: Range, element: Element): boolean {
  if (!range.intersectsNode(element)) {
    return false;
  }
  if (element.hasAttribute(MARKDOWN_MATH_SOURCE_ATTRIBUTE)) {
    return hasSelectedAllContents(range, element);
  }
  const tag = semanticTag(element);
  // An image has no part to select, so touching it selects all of it.
  if (tag === "p" || tag === "img" || isTableStructure(tag)) {
    return true;
  }
  if (isCrossBoundaryCodeElement(range, element, tag)) {
    return true;
  }
  const isSelectableSemantic = tag !== null && tag !== "li" && tag !== "ol" && tag !== "ul";
  if (
    (isSelectableSemantic || element.tagName === "A") &&
    selectionStaysInsideElement(range, element)
  ) {
    return false;
  }
  if (tag === "ol" || tag === "ul") {
    const selectedItems = selectedListItems(element, range);
    return selectedItems.some(
      (item) => hasSelectedListMarker(range, item) || hasSelectedAllContents(range, item, true),
    );
  }
  if (tag === "li") {
    if (hasSelectedListMarker(range, element)) return true;
    // CSS list markers are outside text nodes. Starting inside a semantic item
    // excludes its marker even when all of the label's characters are selected.
    if (
      element.tagName === "LI" &&
      range.startContainer !== element &&
      element.contains(range.startContainer)
    )
      return false;
  }
  return hasSelectedAllContents(range, element, tag === "li");
}

function isCrossBoundaryCodeElement(range: Range, element: Element, tag: string | null): boolean {
  const isCode = tag === "pre" || (tag === "code" && Boolean(element.closest(CODE_BLOCK_SELECTOR)));
  return isCode && !selectionStaysInsideElement(range, element);
}

function selectionStaysInsideElement(range: Range, element: Element): boolean {
  return (
    range.startContainer !== element &&
    range.endContainer !== element &&
    element.contains(range.startContainer) &&
    element.contains(range.endContainer)
  );
}

function selectedListItems(list: Element, range: Range): Element[] {
  return Array.from(list.children).filter(
    (child) =>
      semanticTag(child) === "li" &&
      (child.contains(range.startContainer) ||
        child.contains(range.endContainer) ||
        hasSelectedAllContents(range, child, true)),
  );
}

function hasSelectedListMarker(range: Range, item: Element): boolean {
  const marker = item.querySelector(`:scope > [${MARKDOWN_COPY_LIST_MARKER_ATTRIBUTE}]`);
  if (!marker) {
    return item.tagName === "LI" && range.startContainer === item && range.startOffset === 0;
  }

  const markerContents = document.createRange();
  markerContents.selectNodeContents(marker);
  const selectionEndsBeforeMarker =
    range.compareBoundaryPoints(Range.END_TO_START, markerContents) >= 0;
  const selectionStartsAfterMarker =
    range.compareBoundaryPoints(Range.START_TO_END, markerContents) <= 0;
  if (selectionEndsBeforeMarker || selectionStartsAfterMarker) {
    return false;
  }

  if (range.compareBoundaryPoints(Range.START_TO_START, markerContents) > 0) {
    markerContents.setStart(range.startContainer, range.startOffset);
  }
  if (range.compareBoundaryPoints(Range.END_TO_END, markerContents) < 0) {
    markerContents.setEnd(range.endContainer, range.endOffset);
  }
  return hasMarkdownContent(markerContents.cloneContents(), true);
}

function normalizeOrderedListStart(copy: Element, original: Element, range: Range): void {
  if (semanticTag(original) !== "ol") {
    return;
  }
  const firstSelectedItem = selectedListItems(original, range)[0];
  if (!firstSelectedItem) {
    return;
  }
  const items = Array.from(original.children).filter((child) => semanticTag(child) === "li");
  const omittedItems = items.indexOf(firstSelectedItem);
  const originalStart = Number(
    original.getAttribute(MARKDOWN_COPY_LIST_START_ATTRIBUTE) ??
      original.getAttribute("start") ??
      1,
  );
  copy.setAttribute(MARKDOWN_COPY_LIST_START_ATTRIBUTE, String(originalStart + omittedItems));
}

function hasSelectedAllContents(range: Range, element: Element, includeIgnored = false): boolean {
  const contents = document.createRange();
  contents.selectNodeContents(element);

  if (range.compareBoundaryPoints(Range.START_TO_START, contents) > 0) {
    const before = contents.cloneRange();
    before.setEnd(range.startContainer, range.startOffset);
    if (hasMarkdownContent(before.cloneContents(), includeIgnored)) {
      return false;
    }
  }
  if (range.compareBoundaryPoints(Range.END_TO_END, contents) < 0) {
    const after = contents.cloneRange();
    after.setStart(range.endContainer, range.endOffset);
    if (hasMarkdownContent(after.cloneContents(), includeIgnored)) {
      return false;
    }
  }
  return true;
}

function selectsContent(range: Range): boolean {
  return hasMarkdownContent(range.cloneContents(), true);
}

function selectsNothingOutside(range: Range, element: Element): boolean {
  const contents = document.createRange();
  contents.selectNodeContents(element);

  if (range.compareBoundaryPoints(Range.START_TO_START, contents) < 0) {
    const before = range.cloneRange();
    before.setEnd(contents.startContainer, contents.startOffset);
    if (selectsContent(before)) {
      return false;
    }
  }
  if (range.compareBoundaryPoints(Range.END_TO_END, contents) > 0) {
    const after = range.cloneRange();
    after.setStart(contents.endContainer, contents.endOffset);
    if (selectsContent(after)) {
      return false;
    }
  }
  return true;
}

function hasMarkdownContent(fragment: DocumentFragment, includeIgnored: boolean): boolean {
  if (!includeIgnored) {
    for (const ignored of fragment.querySelectorAll(
      `[${MARKDOWN_COPY_IGNORE_ATTRIBUTE}], ${KATEX_MATHML_SELECTOR}`,
    )) {
      ignored.remove();
    }
  }
  if (fragment.textContent) {
    return true;
  }
  const visibleVoidSelector = ["br", "hr", "img"]
    .map((tag) => `[${MARKDOWN_COPY_TAG_ATTRIBUTE}="${tag}"]`)
    .concat("img")
    .join(",");
  return Boolean(fragment.querySelector(visibleVoidSelector));
}

function isBlockBoundary(tag: string): boolean {
  return tag === "li" || tag === "blockquote" || tag === "pre" || /^h[1-6]$/.test(tag);
}

function isTableStructure(tag: string | null): boolean {
  return ["table", "thead", "tbody", "tr", "th", "td"].includes(tag ?? "");
}

function closestAssistantMessage(node: Node): Element | null {
  const element = node instanceof Element ? node : node.parentElement;
  return element?.closest(ASSISTANT_MESSAGE_SELECTOR) ?? null;
}

interface SelectedMessagePart {
  message: Element;
  range: Range;
}

function messageIdOf(node: Element): string | undefined {
  return node.closest<HTMLElement>(MESSAGE_ROW_SELECTOR)?.dataset.messageId;
}

/**
 * A retained inactive panel keeps rendering its chat, so the same agent — and the same
 * message id — can exist twice in the document. The selection's own transcript is the
 * only one that can answer for it.
 */
function assistantMessagesOfGroup(node: Element, messageId: string): Element[] {
  const transcript = node.closest(CHAT_SCROLL_SELECTOR);
  if (!transcript) {
    return [];
  }
  const rows = transcript.querySelectorAll<HTMLElement>(messageRowSelector(messageId));
  return Array.from(rows).flatMap((row) => {
    const message = row.querySelector(ASSISTANT_MESSAGE_SELECTOR);
    return message ? [message] : [];
  });
}

/**
 * The selection cut into one range per assistant message element it covers.
 *
 * An assistant message renders one row per Markdown block, so a selection that runs
 * past a paragraph ends in a different element of the same message. Each block is
 * serialized against its own element, exactly as a selection inside one block is, and
 * the results are concatenated — Turndown never sees the row wrappers between them.
 * A selection reaching a second message, or anything that is not assistant Markdown,
 * copies as plain text.
 */
function selectedMessageParts(range: Range): SelectedMessagePart[] | null {
  const start = closestAssistantMessage(range.startContainer);
  const end = closestAssistantMessage(range.endContainer);
  if (!start || !end) {
    return null;
  }
  if (start === end) {
    return [{ message: start, range }];
  }
  const messageId = messageIdOf(start);
  if (!messageId || messageId !== messageIdOf(end)) {
    return null;
  }
  const messages = assistantMessagesOfGroup(start, messageId);
  const first = messages.indexOf(start);
  const last = messages.indexOf(end);
  if (first < 0 || last < first) {
    return null;
  }
  return messages.slice(first, last + 1).map((message) => {
    const part = message.ownerDocument.createRange();
    part.selectNodeContents(message);
    if (message === start) part.setStart(range.startContainer, range.startOffset);
    if (message === end) part.setEnd(range.endContainer, range.endOffset);
    return { message, range: part };
  });
}

function restoreMathSources(container: HTMLElement): void {
  for (const math of container.querySelectorAll(`[${MARKDOWN_MATH_SOURCE_ATTRIBUTE}]`)) {
    const source = math.getAttribute(MARKDOWN_MATH_SOURCE_ATTRIBUTE);
    if (source !== null) {
      math.textContent = source;
    }
  }
}

function restoreLinkTitles(container: HTMLElement): void {
  for (const link of container.querySelectorAll(`a[${MARKDOWN_COPY_LINK_TITLE_ATTRIBUTE}]`)) {
    const title = link.getAttribute(MARKDOWN_COPY_LINK_TITLE_ATTRIBUTE);
    link.removeAttribute(MARKDOWN_COPY_LINK_TITLE_ATTRIBUTE);
    if (title !== null && !link.hasAttribute("title")) {
      link.setAttribute("title", title);
    }
  }
}

/** Links an editor drew name their destination as the Markdown does, not the `href` it drew. */
function restoreLinkDestinations(container: HTMLElement): void {
  for (const link of container.querySelectorAll(`a[${MARKDOWN_LINK_DESTINATION_ATTRIBUTE}]`)) {
    const destination = link.getAttribute(MARKDOWN_LINK_DESTINATION_ATTRIBUTE) ?? "";
    link.removeAttribute(MARKDOWN_LINK_DESTINATION_ATTRIBUTE);
    link.setAttribute("href", destination);
  }
}

function restoreMarkdownElements(container: HTMLElement): void {
  for (const ignored of container.querySelectorAll(
    `[${MARKDOWN_COPY_IGNORE_ATTRIBUTE}], ${KATEX_MATHML_SELECTOR}`,
  )) {
    ignored.remove();
  }

  const marked = Array.from(container.querySelectorAll(`[${MARKDOWN_COPY_TAG_ATTRIBUTE}]`));
  for (const element of marked.toReversed()) {
    const tagName = element.getAttribute(MARKDOWN_COPY_TAG_ATTRIBUTE);
    if (!tagName) {
      continue;
    }
    const semanticElement = document.createElement(tagName);
    if (tagName !== "br" && tagName !== "img") {
      semanticElement.append(...element.childNodes);
    }
    if (tagName === "img") {
      semanticElement.setAttribute("src", element.getAttribute(MARKDOWN_COPY_SRC_ATTRIBUTE) ?? "");
      semanticElement.setAttribute("alt", element.getAttribute(MARKDOWN_COPY_ALT_ATTRIBUTE) ?? "");
    }
    if (tagName === "ol") {
      const start = element.getAttribute(MARKDOWN_COPY_LIST_START_ATTRIBUTE);
      if (start) {
        semanticElement.setAttribute("start", start);
      }
      numberOrderedListItems(semanticElement, Number(start ?? 1));
    }
    if (tagName === "pre") {
      const language = element.getAttribute(MARKDOWN_COPY_LANGUAGE_ATTRIBUTE);
      const code = semanticElement.querySelector(":scope > code");
      if (language && code) {
        code.className = `language-${language}`;
      }
    }
    if (tagName === "th" || tagName === "td") {
      const alignment = element.getAttribute(MARKDOWN_COPY_ALIGN_ATTRIBUTE);
      if (alignment) {
        semanticElement.setAttribute("align", alignment);
      }
    }
    element.replaceWith(semanticElement);
  }

  unwrapIncompleteTables(container);

  const generatedLinks = Array.from(
    container.querySelectorAll(`[${MARKDOWN_COPY_UNWRAP_ATTRIBUTE}]`),
  );
  for (const element of generatedLinks.toReversed()) {
    element.replaceWith(...element.childNodes);
  }

  restoreMathSources(container);
  restoreLinkTitles(container);

  freeTaskCheckboxes(container);
  const presentational = Array.from(
    container.querySelectorAll(`div, span:not([${MARKDOWN_MATH_SOURCE_ATTRIBUTE}])`),
  );
  for (const element of presentational.toReversed()) {
    element.replaceWith(...element.childNodes);
  }
  // Turndown escapes line-start Markdown per text node, so text split by an unwrapped
  // element, such as `#` and ` for`, has to be one node to keep `# for` literal.
  container.normalize();
}

/**
 * An editor draws a task as a label that holds its checkbox and names it for screen readers, then
 * the task's content. The label is not content, and the task rule reads the checkbox only straight
 * inside `li`. The content's first paragraph joins the checkbox, so the task reads `[x] text`.
 */
function freeTaskCheckboxes(container: HTMLElement): void {
  for (const label of container.querySelectorAll("label")) {
    const checkbox = label.querySelector('input[type="checkbox"]');
    if (!checkbox) continue;
    const firstParagraph = label.nextElementSibling?.firstChild;
    label.replaceWith(checkbox);
    if (firstParagraph instanceof HTMLParagraphElement) {
      firstParagraph.replaceWith(...firstParagraph.childNodes);
    }
  }
}

/**
 * Assign item numbers before passing the DOM to Turndown. A partly selected item
 * still takes its original list position when copied as a paragraph, so the following
 * items keep their numbers.
 */
function numberOrderedListItems(list: Element, start: number): void {
  Array.from(list.children).forEach((child, index) => {
    if (child.tagName === "LI") {
      child.setAttribute("value", String(start + index));
    }
  });
}

/**
 * The library renders an admonition as a box with a generated title. Keep it a quote
 * with its type, so it copies as its callout source rather than as the title's prose.
 * Only a whole-element copy does this: a selection cannot tell from its cloned markup
 * whether it holds the whole callout, so it copies the text it shows.
 */
function restoreAdmonitions(container: Element): void {
  const admonitions = Array.from(
    container.querySelectorAll(`[${MARKDOWN_ADMONITION_TYPE_ATTRIBUTE}]`),
  );
  for (const admonition of admonitions.toReversed()) {
    admonition.querySelector(`:scope > [${MARKDOWN_ADMONITION_TITLE_ATTRIBUTE}]`)?.remove();
    const quote = document.createElement("blockquote");
    quote.setAttribute(
      MARKDOWN_ADMONITION_TYPE_ATTRIBUTE,
      admonition.getAttribute(MARKDOWN_ADMONITION_TYPE_ATTRIBUTE) ?? "note",
    );
    quote.append(...admonition.childNodes);
    admonition.replaceWith(quote);
  }
}

function unwrapIncompleteTables(container: HTMLElement): void {
  for (const table of container.querySelectorAll("table")) {
    if (hasUsableTableColumnContract(table)) {
      continue;
    }
    const cells = Array.from(table.querySelectorAll("th, td"));
    const selectedContent = document.createDocumentFragment();
    cells.forEach((cell, index) => {
      if (index > 0) {
        selectedContent.append("\n");
      }
      selectedContent.append(...cell.childNodes);
    });
    table.replaceWith(selectedContent);
  }
}

function hasUsableTableColumnContract(table: Element): boolean {
  const headerWidth = table.querySelectorAll("thead th").length;
  return (
    headerWidth > 0 &&
    Array.from(table.querySelectorAll("tbody tr")).every(
      (row) => row.children.length <= headerWidth,
    )
  );
}
