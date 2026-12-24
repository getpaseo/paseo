import { createElement as h } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { within } from "@testing-library/dom";
import { EnrichedMarkdownText } from "react-native-enriched-markdown";
import { I18nextProvider } from "react-i18next";
import { View } from "react-native";
import { userEvent } from "vitest/browser";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppearanceText } from "@/appearance/text";
import { WEB_RENDERERS } from "@/components/markdown/renderers.web";
import type { ToastApi } from "@/components/toast-host";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { i18n } from "@/i18n/i18next";
import {
  createPromptLanguage,
  PromptEditor,
  PromptText,
  type PromptEditorHandle,
  type PromptEditorProps,
} from "@/rich-text";
import {
  createAssistantSelectionClipboardContent,
  createElementClipboardContent,
} from "./content.web";
import { MARKDOWN_COPY_FENCE_SOURCE_ATTRIBUTE } from "./markup";
import { AssistantSelectionCopySurface } from "./surface.web";

const fixture = `
  <div data-testid="assistant-message">
    <div data-paseo-markdown-tag="p">Prefix <span data-paseo-markdown-tag="strong">bold text</span> and <span data-paseo-markdown-tag="code">inline code</span> suffix.</div>
    <div data-paseo-markdown-tag="ul">
      <div data-paseo-markdown-tag="li"><span data-paseo-markdown-ignore="true" data-paseo-markdown-list-marker="true">•</span><div><span>First bullet text</span></div></div>
      <div data-paseo-markdown-tag="li"><span data-paseo-markdown-ignore="true" data-paseo-markdown-list-marker="true">•</span><div><span>Second bullet text</span></div></div>
    </div>
    <div data-paseo-markdown-tag="pre" data-paseo-markdown-language="ts"><span data-paseo-markdown-tag="code">const answer = true;</span></div>
  </div>
`;

function mountFixture(): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = fixture;
  document.body.append(host);
  const message = host.querySelector<HTMLElement>('[data-testid="assistant-message"]');
  if (!message) {
    throw new Error("Expected assistant message fixture");
  }
  return message;
}

function fixtureElement<T extends Element = HTMLElement>(
  root: ParentNode,
  selector: string,
  index = 0,
): T {
  const element = root.querySelectorAll<T>(selector).item(index);
  if (!element) {
    throw new Error(`Expected fixture element ${selector} at index ${index}`);
  }
  return element;
}

function textNode(element: Element): Text {
  const node = element.firstChild;
  if (!(node instanceof Text)) {
    throw new Error("Expected text node");
  }
  return node;
}

function selectText(element: Element, start: number, end: number): Selection {
  const node = textNode(element);
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  const selection = window.getSelection();
  if (!selection) {
    throw new Error("Expected browser selection");
  }
  selection.removeAllRanges();
  selection.addRange(range);
  return selection;
}

function selectRange(
  startElement: Element,
  startOffset: number,
  endElement: Element,
  endOffset: number,
): Selection {
  const range = document.createRange();
  range.setStart(textNode(startElement), startOffset);
  range.setEnd(textNode(endElement), endOffset);
  const selection = window.getSelection();
  if (!selection) {
    throw new Error("Expected browser selection");
  }
  selection.removeAllRanges();
  selection.addRange(range);
  return selection;
}

function selectNodeContents(element: Element): Selection {
  const range = document.createRange();
  range.selectNodeContents(element);
  const selection = window.getSelection();
  if (!selection) {
    throw new Error("Expected browser selection");
  }
  selection.removeAllRanges();
  selection.addRange(range);
  return selection;
}

interface TranscriptMessage {
  messageId: string;
  blocks: string[];
}

/**
 * The web transcript's shape: a scroll container holding one row per Markdown block,
 * each row carrying its message id and wrapping its own assistant message element.
 */
function mountTranscript(messages: TranscriptMessage[]): HTMLElement {
  const transcript = document.createElement("div");
  transcript.setAttribute("data-testid", "agent-chat-scroll");
  for (const { messageId, blocks } of messages) {
    for (const [index, text] of blocks.entries()) {
      const row = document.createElement("div");
      row.setAttribute("data-history-row-id", `${messageId}:block:${index}`);
      row.setAttribute("data-message-id", messageId);
      row.innerHTML = `<div data-testid="assistant-message"><div data-paseo-markdown-tag="p">${text}</div></div>`;
      transcript.append(row);
    }
  }
  document.body.append(transcript);
  return transcript;
}

function copiedMarkdown(selection: Selection): string | null {
  return createAssistantSelectionClipboardContent(selection)?.plainText ?? null;
}

afterEach(() => {
  window.getSelection()?.removeAllRanges();
  document.body.replaceChildren();
});

describe("assistant selection copy ranges", () => {
  it("does not handle absent, collapsed, or non-assistant selections", () => {
    expect(createAssistantSelectionClipboardContent(null)).toBeNull();

    const message = mountFixture();
    const strong = fixtureElement(message, '[data-paseo-markdown-tag="strong"]');
    expect(copiedMarkdown(selectText(strong, 2, 2))).toBeNull();

    const outside = document.createElement("span");
    outside.textContent = "outside";
    document.body.append(outside);
    expect(copiedMarkdown(selectText(outside, 0, 7))).toBeNull();
  });

  it("copies a selection that runs across the block rows of one message", () => {
    const transcript = mountTranscript([
      { messageId: "message-1", blocks: ["First paragraph.", "Second paragraph."] },
    ]);
    const blocks = transcript.querySelectorAll('[data-paseo-markdown-tag="p"]');
    expect(copiedMarkdown(selectRange(blocks[0]!, 6, blocks[1]!, 6))).toBe("paragraph.\n\nSecond");
  });

  // Chrome anchors a drag that starts in the gap below an image at the start of the
  // image's rendered internals: the background-image layer, ahead of the hidden `img`.
  // Only the text after it is highlighted.
  it("leaves out an image when the selection starts in the gap below it", () => {
    const transcript = mountTranscript([
      {
        messageId: "message-1",
        blocks: [
          "Before the image.",
          '<div data-paseo-markdown-tag="img" data-paseo-markdown-src="https://example.test/chart.png" data-paseo-markdown-alt="chart"><div><div style="background-image: url(blob:https://example.test/preview)"></div><img src="blob:https://example.test/preview" alt=""></div></div>',
          "After the image.",
        ],
      },
    ]);
    const frame = fixtureElement(transcript, '[data-paseo-markdown-tag="img"]');
    const range = document.createRange();
    range.setStart(frame.firstElementChild!.firstElementChild!, 0);
    range.setEnd(textNode(fixtureElement(transcript, '[data-paseo-markdown-tag="p"]', 2)), 9);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    expect(copiedMarkdown(selection)).toBe("After the");
  });

  it("keeps a failed image when the selection starts in its error text", () => {
    const transcript = mountTranscript([
      {
        messageId: "message-1",
        blocks: [
          '<div data-paseo-markdown-tag="img" data-paseo-markdown-src="https://example.test/chart.png" data-paseo-markdown-alt="chart"><div>Image failed to load</div></div>',
          "After the image.",
        ],
      },
    ]);
    const frame = fixtureElement(transcript, '[data-paseo-markdown-tag="img"]');
    const selection = selectRange(
      frame.firstElementChild!,
      6,
      fixtureElement(transcript, '[data-paseo-markdown-tag="p"]', 1),
      9,
    );

    expect(copiedMarkdown(selection)).toBe("![chart](https://example.test/chart.png)\n\nAfter the");
  });

  it("does not replace the browser clipboard for a selection reaching a second message", () => {
    const transcript = mountTranscript([
      { messageId: "message-1", blocks: ["First paragraph.", "Second paragraph."] },
      { messageId: "message-2", blocks: ["Reply paragraph."] },
    ]);
    const blocks = transcript.querySelectorAll('[data-paseo-markdown-tag="p"]');
    expect(copiedMarkdown(selectRange(blocks[1]!, 0, blocks[2]!, 5))).toBeNull();
  });

  // A retained inactive panel renders the same agent, so the same message id can exist
  // twice in the document. A group is only ever read out of one transcript, and rows
  // that belong to no transcript are not a group at all.
  it("does not assemble a message group from rows outside a transcript", () => {
    const transcript = mountTranscript([
      { messageId: "message-1", blocks: ["First paragraph.", "Second paragraph."] },
    ]);
    document.body.append(...transcript.children);
    transcript.remove();
    const blocks = document.querySelectorAll('[data-paseo-markdown-tag="p"]');
    expect(copiedMarkdown(selectRange(blocks[0]!, 0, blocks[1]!, 17))).toBeNull();
  });

  it("does not replace the browser clipboard for a range spanning assistant messages", () => {
    const firstMessage = mountFixture();
    const secondMessage = mountFixture();
    const firstText = fixtureElement(firstMessage, '[data-paseo-markdown-tag="strong"]');
    const secondText = fixtureElement(secondMessage, '[data-paseo-markdown-tag="strong"]');
    expect(copiedMarkdown(selectRange(firstText, 0, secondText, 4))).toBeNull();
  });

  it("preserves all structure when the complete assistant message is selected", () => {
    const message = mountFixture();
    const content = createAssistantSelectionClipboardContent(selectNodeContents(message));
    expect(content?.plainText).toBe(
      [
        "Prefix **bold text** and `inline code` suffix.",
        "",
        "- First bullet text",
        "- Second bullet text",
        "",
        "```ts",
        "const answer = true;",
        "```",
      ].join("\n"),
    );
    expect(content?.html).not.toContain("<ul>");
    expect(content?.html).not.toContain("<li>");
    expect(content?.html).toContain("<div>- First bullet text</div>");
    expect(content?.html).toContain("<div>- Second bullet text</div>");
  });

  it.each([
    { tag: "strong", range: [1, 5], expected: "old", forbiddenHtml: "<strong>" },
    { tag: "code", range: [2, 8], expected: "line c", forbiddenHtml: "<code>" },
  ])(
    "copies a partial $tag range without expanding to its delimiters",
    ({ tag, range, expected, forbiddenHtml }) => {
      const message = mountFixture();
      const element = fixtureElement(message, `[data-paseo-markdown-tag="${tag}"]`);
      const content = createAssistantSelectionClipboardContent(
        selectText(element, range[0], range[1]),
      );
      expect(content?.plainText).toBe(expected);
      expect(content?.html).not.toContain(forbiddenHtml);
    },
  );

  it.each(["strong", "em", "s", "h2", "blockquote"])(
    "copies all content selected from inside a %s element without its syntax",
    (tag) => {
      const message = mountFixture();
      const element = fixtureElement(message, '[data-paseo-markdown-tag="strong"]');
      element.setAttribute("data-paseo-markdown-tag", tag);
      const content = createAssistantSelectionClipboardContent(
        selectText(element, 0, textNode(element).length),
      );
      expect(content?.plainText).toBe("bold text");
      expect(content?.html).not.toContain(`<${tag}>`);
    },
  );

  it("copies complete inline code without delimiters when the selection stays inside", () => {
    const message = mountFixture();
    const element = fixtureElement(message, '[data-paseo-markdown-tag="code"]');
    const content = createAssistantSelectionClipboardContent(
      selectText(element, 0, textNode(element).length),
    );
    expect(content?.plainText).toBe("inline code");
    expect(content?.html).not.toContain("<code>");
  });

  it("keeps a complete inline node but drops formatting from a partial node at the other edge", () => {
    const message = mountFixture();
    const strong = fixtureElement(message, '[data-paseo-markdown-tag="strong"]');
    const code = fixtureElement(message, '[data-paseo-markdown-tag="code"]');
    expect(copiedMarkdown(selectRange(strong, 0, code, 6))).toBe("**bold text** and inline");
  });

  it("copies list-item text without inventing a bullet", () => {
    const message = mountFixture();
    const itemText = fixtureElement(message, '[data-paseo-markdown-tag="li"] div span');
    const content = createAssistantSelectionClipboardContent(
      selectText(itemText, 0, textNode(itemText).length),
    );
    expect(content?.plainText).toBe("First bullet text");
    expect(content?.html).toContain("<p>First bullet text</p>");
    expect(content?.html).not.toContain("<li>");
  });

  it("retains a bullet when the range includes the marker and the complete item", () => {
    const message = mountFixture();
    const item = fixtureElement(message, '[data-paseo-markdown-tag="li"]');
    expect(copiedMarkdown(selectNodeContents(item))).toBe("- First bullet text");
  });

  it("retains a bullet when a drag selects from the rendered marker through the item text", () => {
    const message = mountFixture();
    const marker = fixtureElement(message, '[data-paseo-markdown-list-marker="true"]');
    const itemText = fixtureElement(message, '[data-paseo-markdown-tag="li"] div span');

    const content = createAssistantSelectionClipboardContent(
      selectRange(marker, 0, itemText, textNode(itemText).length),
    );
    expect(content?.plainText).toBe("- First bullet text");
    expect(content?.html).toContain("<div>- First bullet text</div>");
    expect(content?.html).not.toContain("<ul>");
    expect(content?.html).not.toContain("<li>");
  });

  it("retains a bullet when a drag includes the marker and part of the item text", () => {
    const message = mountFixture();
    const marker = fixtureElement(message, '[data-paseo-markdown-list-marker="true"]');
    const itemText = fixtureElement(message, '[data-paseo-markdown-tag="li"] div span');

    expect(copiedMarkdown(selectRange(marker, 0, itemText, 5))).toBe("- First");
  });

  it("does not invent a bullet when a drag starts after the rendered marker", () => {
    const message = mountFixture();
    const marker = fixtureElement(message, '[data-paseo-markdown-list-marker="true"]');
    const itemText = fixtureElement(message, '[data-paseo-markdown-tag="li"] div span');

    expect(
      copiedMarkdown(
        selectRange(marker, textNode(marker).length, itemText, textNode(itemText).length),
      ),
    ).toBe("First bullet text");
  });

  it("retains every selected marker across a partial multi-item drag", () => {
    const message = mountFixture();
    const markerSelector = '[data-paseo-markdown-list-marker="true"]';
    const textSelector = '[data-paseo-markdown-tag="li"] div span';
    const firstMarker = fixtureElement(message, markerSelector);
    const secondText = fixtureElement(message, textSelector, 1);

    expect(copiedMarkdown(selectRange(firstMarker, 0, secondText, 6))).toBe(
      "- First bullet text\n- Second",
    );
  });

  it("retains the original number when a marker drag starts mid-list", () => {
    const message = mountFixture();
    const list = fixtureElement(message, '[data-paseo-markdown-tag="ul"]');
    list.setAttribute("data-paseo-markdown-tag", "ol");
    list.setAttribute("data-paseo-markdown-list-start", "5");
    const markers = list.querySelectorAll<HTMLElement>('[data-paseo-markdown-list-marker="true"]');
    markers.item(0).textContent = "5.";
    markers.item(1).textContent = "6.";
    const secondMarker = fixtureElement(list, '[data-paseo-markdown-list-marker="true"]', 1);
    const secondText = fixtureElement(list, '[data-paseo-markdown-tag="li"] div span', 1);

    expect(
      copiedMarkdown(selectRange(secondMarker, 0, secondText, textNode(secondText).length)),
    ).toBe("6. Second bullet text");
  });

  it("keeps the next number when a drag crosses a code block nested in an item", () => {
    const message = mountFixture();
    const list = fixtureElement(message, '[data-paseo-markdown-tag="ul"]');
    list.outerHTML = [
      '<div data-paseo-markdown-tag="ol" data-paseo-markdown-list-start="1">',
      '<div data-paseo-markdown-tag="li">',
      '<div data-paseo-markdown-ignore="true" data-paseo-markdown-list-marker="true">1.</div>',
      "<div><div><span>Install it:</span></div>",
      '<div data-paseo-markdown-tag="pre" data-paseo-markdown-language="sh">',
      '<div data-paseo-markdown-tag="code"><span>brew install foo</span></div>',
      '<button data-paseo-markdown-ignore="true">Copy</button>',
      "</div></div>",
      "</div>",
      '<div data-paseo-markdown-tag="li">',
      '<div data-paseo-markdown-ignore="true" data-paseo-markdown-list-marker="true">2.</div>',
      "<div><div><span>Done.</span></div></div>",
      "</div>",
      "</div>",
    ].join("");

    const content = copyAcross(message, "Install it:", "Done.");

    expect(content?.plainText).toBe("Install it:\n\n```sh\nbrew install foo\n```\n\n2. Done.");
    expect(content?.html).toContain("<div>2. Done.</div>");
  });

  it("retains nested markers when a drag includes the complete outer item", () => {
    const message = mountFixture();
    const firstItem = fixtureElement(message, '[data-paseo-markdown-tag="li"]');
    firstItem.innerHTML = [
      '<span data-paseo-markdown-ignore="true" data-paseo-markdown-list-marker="true">•</span>',
      "<div>",
      "<span>Outer text</span>",
      '<div data-paseo-markdown-tag="ul">',
      '<div data-paseo-markdown-tag="li">',
      '<span data-paseo-markdown-ignore="true" data-paseo-markdown-list-marker="true">•</span>',
      "<div><span>Inner text</span></div>",
      "</div>",
      "</div>",
      "</div>",
    ].join("");
    const outerMarker = fixtureElement(
      firstItem,
      ':scope > [data-paseo-markdown-list-marker="true"]',
    );
    const innerText = fixtureElement(
      firstItem,
      ':scope [data-paseo-markdown-tag="ul"] > [data-paseo-markdown-tag="li"] > div > span',
    );

    expect(copiedMarkdown(selectRange(outerMarker, 0, innerText, textNode(innerText).length))).toBe(
      "- Outer text\n    - Inner text",
    );
  });

  it("preserves paragraph breaks when rich HTML flattens a loose list item", () => {
    const message = mountFixture();
    const item = fixtureElement(message, '[data-paseo-markdown-tag="li"]');
    item.replaceChildren();
    item.insertAdjacentHTML(
      "beforeend",
      '<div data-paseo-markdown-tag="p">First paragraph</div><div data-paseo-markdown-tag="p">Second paragraph</div>',
    );

    const content = createAssistantSelectionClipboardContent(selectNodeContents(item));
    expect(content?.plainText).toBe("- First paragraph\n\n    Second paragraph");
    expect(content?.html).toMatch(/<div>-\s*First paragraph\s*<br><br>Second paragraph\s*<\/div>/);
  });

  it("omits a partial leading bullet and retains the marker crossed before the trailing item", () => {
    const message = mountFixture();
    const selector = '[data-paseo-markdown-tag="li"] div span';
    const first = fixtureElement(message, selector);
    const second = fixtureElement(message, selector, 1);
    expect(copiedMarkdown(selectRange(first, 6, second, textNode(second).length))).toBe(
      "bullet text\n\n- Second bullet text",
    );
  });

  it("copies part of a fenced code block without adding an inline or fenced delimiter", () => {
    const message = mountFixture();
    const blockCode = fixtureElement(
      message,
      '[data-paseo-markdown-tag="pre"] [data-paseo-markdown-tag="code"]',
    );
    const content = createAssistantSelectionClipboardContent(selectText(blockCode, 6, 12));
    expect(content?.plainText).toBe("answer");
    expect(content?.html).not.toContain("<code>");
    expect(content?.html).not.toContain("<pre>");
  });

  it("copies an image as its Markdown when the selection stays inside the rendered image", () => {
    const message = mountFixture();
    const frame = document.createElement("div");
    frame.setAttribute("data-paseo-markdown-tag", "img");
    frame.setAttribute("data-paseo-markdown-src", "https://example.test/chart.png");
    frame.setAttribute("data-paseo-markdown-alt", "chart");
    frame.innerHTML = '<div><div><img src="blob:https://example.test/preview" alt=""></div></div>';
    message.prepend(frame);

    expect(copiedMarkdown(selectNodeContents(fixtureElement(frame, "img").parentElement!))).toBe(
      "![chart](https://example.test/chart.png)",
    );
  });

  it("copies code without a fence when every character is selected inside the block", () => {
    const message = mountFixture();
    const blockCode = fixtureElement(
      message,
      '[data-paseo-markdown-tag="pre"] [data-paseo-markdown-tag="code"]',
    );
    expect(copiedMarkdown(selectText(blockCode, 0, textNode(blockCode).length))).toBe(
      "const answer = true;",
    );
  });
});

/**
 * The fixture above holds a code block in one text node. The real renderer splits a
 * highlighted line across one text node per syntax token and emits each newline as a
 * node of its own (`highlighted-code-block.tsx`), and it puts the hover Copy button
 * inside the `pre`. Line breaks and indentation only survive if the code skips
 * Turndown, so those cases need a fixture shaped like the real thing.
 */
function highlightedFixture(language: string | null): string {
  return [
    '<div data-testid="assistant-message">',
    '<div data-paseo-markdown-tag="p"><span>Before the block.</span></div>',
    highlightedCodeBlock(language),
    '<div data-paseo-markdown-tag="p"><span>After the block.</span></div>',
    "</div>",
  ].join("");
}

function highlightedCodeBlock(language: string | null): string {
  const languageAttribute =
    language === null ? "" : ` data-paseo-markdown-language="${escapeAttribute(language)}"`;
  return [
    `<div data-paseo-markdown-tag="pre"${languageAttribute}>`,
    '<span data-paseo-markdown-tag="code">',
    "<span>const</span><span> answer</span><span> = 1;</span>",
    "<span>\n</span>",
    "<span>  if</span><span> (answer)</span><span> {</span>",
    "<span>\n</span>",
    "<span>    doThing();</span>",
    "</span>",
    '<div data-paseo-markdown-ignore="true"><span>Copy</span></div>',
    "</div>",
  ].join("");
}

function escapeAttribute(value: string): string {
  const holder = document.createElement("div");
  holder.setAttribute("data-value", value);
  return holder.outerHTML.slice('<div data-value="'.length, -"></div>".length);
}

function mountHighlighted(language: string | null = "typescript"): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = highlightedFixture(language);
  document.body.append(host);
  const message = host.querySelector<HTMLElement>('[data-testid="assistant-message"]');
  if (!message) {
    throw new Error("Expected assistant message fixture");
  }
  return message;
}

/** The single text node whose content is exactly `text`. */
function tokenText(root: Node, text: string): Text {
  const matches = allTextNodes(root, text);
  if (matches.length !== 1) {
    throw new Error(`Expected exactly one text node "${text}", found ${matches.length}`);
  }
  return matches[0];
}

function allTextNodes(root: Node, text: string): Text[] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const matches: Text[] = [];
  while (walker.nextNode()) {
    if (walker.currentNode.textContent === text) {
      matches.push(walker.currentNode as Text);
    }
  }
  return matches;
}

/** The standalone `\n` node that ends rendered code line `index`. */
function lineBreak(root: Node, index: number): Text {
  const breaks = allTextNodes(root, "\n");
  const node = breaks[index];
  if (!node) {
    throw new Error(`Expected a line break at index ${index}, found ${breaks.length}`);
  }
  return node;
}

function copyBetween(start: [Text, number], end: [Text, number]) {
  const range = document.createRange();
  range.setStart(start[0], start[1]);
  range.setEnd(end[0], end[1]);
  const selection = window.getSelection();
  if (!selection) {
    throw new Error("Expected browser selection");
  }
  selection.removeAllRanges();
  selection.addRange(range);
  return createAssistantSelectionClipboardContent(selection);
}

/** Select from the start of one text node to the end of another. */
function copyAcross(root: Node, startText: string, endText: string) {
  return copyBetween([tokenText(root, startText), 0], [tokenText(root, endText), endText.length]);
}

describe("assistant selection copy inside highlighted code", () => {
  it("keeps the line break and the indentation of a partial multi-line selection", () => {
    const message = mountHighlighted();

    const content = copyAcross(message, "const", " {");

    expect(content?.plainText).toBe("const answer = 1;\n  if (answer) {");
  });

  it("keeps multi-line code as a block in the html half so the lines survive", () => {
    const message = mountHighlighted();

    const content = copyAcross(message, "const", " {");

    expect(content?.html).toBe(
      '<meta charset="utf-8"><pre><code class="language-typescript">const answer = 1;\n  if (answer) {</code></pre>',
    );
  });

  it("does not escape Markdown characters inside copied code", () => {
    const message = mountHighlighted();

    const content = copyBetween([tokenText(message, " = 1;"), 1], [tokenText(message, " = 1;"), 5]);

    expect(content?.plainText).toBe("= 1;");
  });

  it("handles a common ancestor that is an element rather than a text node", () => {
    const message = mountHighlighted();

    // Spanning two token spans makes `commonAncestorContainer` the `code` element.
    const content = copyBetween(
      [tokenText(message, "const"), 1],
      [tokenText(message, " answer"), 4],
    );

    expect(content?.plainText).toBe("onst ans");
  });

  it("drops a trailing line break swept in from the end of a line", () => {
    const message = mountHighlighted();

    const content = copyBetween([tokenText(message, " = 1;"), 1], [lineBreak(message, 0), 1]);

    expect(content?.plainText).toBe("= 1;");
  });

  it("drops a trailing line break together with the indentation after it", () => {
    const message = mountHighlighted();

    const content = copyBetween([tokenText(message, "const"), 0], [tokenText(message, "  if"), 2]);

    expect(content?.plainText).toBe("const answer = 1;");
  });

  it("keeps line breaks that are not at the end of the selection", () => {
    const message = mountHighlighted();

    const content = copyBetween([tokenText(message, "const"), 0], [tokenText(message, "  if"), 4]);

    expect(content?.plainText).toBe("const answer = 1;\n  if");
  });

  it("leaves the hover copy button out of the copied code", () => {
    const message = mountHighlighted();

    const content = copyAcross(message, " answer", "Copy");

    expect(content?.plainText).toBe(" answer = 1;\n  if (answer) {\n    doThing();");
    expect(content?.plainText).not.toContain("Copy");
  });

  it("does not treat a selection inside the copy button as code", () => {
    const message = mountHighlighted();

    expect(copyAcross(message, "Copy", "Copy")).toBeNull();
  });

  it("omits the language class when the fence carries no info string", () => {
    const message = mountHighlighted(null);

    const content = copyAcross(message, "const", " {");

    expect(content?.html).toBe(
      '<meta charset="utf-8"><pre><code>const answer = 1;\n  if (answer) {</code></pre>',
    );
  });

  it("escapes a fence info string that would break out of the class attribute", () => {
    const message = mountHighlighted('ts" onload="x');

    const content = copyAcross(message, "const", " {");

    expect(content?.html).toContain('class="language-ts&quot; onload=&quot;x"');
    expect(content?.html).not.toContain('onload="x"');
  });

  it("copies a fully selected multi-line region as code when the selection stays inside", () => {
    const message = mountHighlighted();
    const blockCode = fixtureElement(
      message,
      '[data-paseo-markdown-tag="pre"] [data-paseo-markdown-tag="code"]',
    );

    expect(copiedMarkdown(selectNodeContents(blockCode))).toBe(
      "const answer = 1;\n  if (answer) {\n    doThing();",
    );
  });

  // A drag that starts or ends in the gap beside a block anchors the selection at the
  // edge of the neighbouring block. Nothing outside the code is highlighted or selected.
  it("copies code without a fence when the selection only touches the end of the block before it", () => {
    const message = mountHighlighted();
    const before = tokenText(message, "Before the block.");

    const content = copyBetween(
      [before, before.length],
      [tokenText(message, "    doThing();"), 14],
    );

    expect(content?.plainText).toBe("const answer = 1;\n  if (answer) {\n    doThing();");
  });

  it("copies code without a fence when the selection only touches the start of the block after it", () => {
    const message = mountHighlighted();

    const content = copyBetween(
      [tokenText(message, "const"), 0],
      [tokenText(message, "After the block."), 0],
    );

    expect(content?.plainText).toBe("const answer = 1;\n  if (answer) {\n    doThing();");
  });

  it("copies code without a fence when the selection only touches the row before the block", () => {
    const transcript = mountTranscript([{ messageId: "message-1", blocks: ["Run this:", "code"] }]);
    const codeRow = transcript.querySelectorAll('[data-testid="assistant-message"]')[1]!;
    codeRow.innerHTML = highlightedCodeBlock("typescript");
    const before = tokenText(transcript, "Run this:");

    const content = copyBetween(
      [before, before.length],
      [tokenText(transcript, "    doThing();"), 14],
    );

    expect(content?.plainText).toBe("const answer = 1;\n  if (answer) {\n    doThing();");
  });

  it("keeps an image selected beside the code in the copy", () => {
    const message = mountHighlighted();
    const image = document.createElement("div");
    image.setAttribute("data-paseo-markdown-tag", "p");
    // The rendered `img` shows a preview URL with no alt text; the frame carries the Markdown.
    image.innerHTML =
      '<div data-paseo-markdown-tag="img" data-paseo-markdown-src="https://example.test/chart.png" data-paseo-markdown-alt="chart"><img src="blob:https://example.test/preview" alt=""></div>';
    message.querySelector('[data-paseo-markdown-tag="pre"]')!.before(image);
    const before = tokenText(message, "Before the block.");

    const content = copyBetween(
      [before, before.length],
      [tokenText(message, "    doThing();"), 14],
    );

    expect(content?.plainText).toBe(
      "![chart](https://example.test/chart.png)\n\n```typescript\nconst answer = 1;\n  if (answer) {\n    doThing();\n```",
    );
  });

  it("retains the fence when a complete code block is selected across its boundary", () => {
    const message = mountHighlighted();

    const content = copyAcross(message, "const", "After the block.");

    expect(content?.plainText).toBe(
      "```typescript\nconst answer = 1;\n  if (answer) {\n    doThing();\n```\n\nAfter the block.",
    );
  });

  it("keeps line breaks when a quote selection ends partway through code", () => {
    const message = mountHighlighted();
    const quote = document.createElement("div");
    quote.setAttribute("data-paseo-markdown-tag", "blockquote");
    quote.textContent = "Quoted context";
    message.querySelector('[data-paseo-markdown-tag="pre"]')!.before(quote);

    const content = copyBetween(
      [tokenText(message, "Quoted context"), 0],
      [tokenText(message, " (answer)"), 9],
    );

    expect(content?.plainText).toBe(
      "> Quoted context\n\n```typescript\nconst answer = 1;\n  if (answer)\n```",
    );
  });

  it("keeps indented code lines inside their list item", () => {
    const host = document.createElement("div");
    host.innerHTML = [
      '<div data-testid="assistant-message">',
      '<div data-paseo-markdown-tag="ol" data-paseo-markdown-list-start="1">',
      '<div data-paseo-markdown-tag="li">',
      '<div data-paseo-markdown-ignore="true" data-paseo-markdown-list-marker="true">1.</div>',
      '<div><div data-paseo-markdown-tag="p"><span>Item text</span></div>',
      highlightedCodeBlock("typescript"),
      "</div></div></div></div>",
    ].join("");
    document.body.append(host);

    const content = copyBetween([tokenText(host, "1."), 0], [tokenText(host, " (answer)"), 9]);

    expect(content?.plainText).toBe(
      "1. Item text\n\n    ```typescript\n    const answer = 1;\n      if (answer)\n    ```",
    );
  });

  it("keeps line breaks when a selection starts partway through code", () => {
    const message = mountHighlighted();

    const content = copyBetween(
      [tokenText(message, " answer"), 1],
      [tokenText(message, "After the block."), "After the block.".length],
    );

    expect(content?.plainText).toBe(
      "```typescript\nanswer = 1;\n  if (answer) {\n    doThing();\n```\n\nAfter the block.",
    );
  });
});

describe("semantic library output", () => {
  it("copies a partial strong span as plain text", () => {
    const host = document.createElement("div");
    host.innerHTML =
      '<div data-testid="assistant-message"><p>Before <strong>bold text</strong> after</p></div>';
    document.body.append(host);
    const text = host.querySelector("strong")!.firstChild!;
    const range = document.createRange();
    range.setStart(text, 1);
    range.setEnd(text, 4);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    expect(createAssistantSelectionClipboardContent(selection)?.plainText).toBe("old");
    expect(createAssistantSelectionClipboardContent(selection)?.html).not.toContain("<strong>");
    host.remove();
  });
});

it("copies native semantic ordered lists with their original numbers", () => {
  const host = document.createElement("div");
  host.innerHTML =
    '<div data-testid="assistant-message"><ol start="3"><li>Third item</li><li>Fourth item</li></ol></div>';
  document.body.append(host);
  const selection = selectNodeContents(host.querySelector("ol")!);
  const content = createAssistantSelectionClipboardContent(selection);
  expect(content?.plainText).toContain("3. Third item");
  expect(content?.plainText).toContain("4. Fourth item");
  host.remove();
});

it("copies a selection inside semantic inline code without Markdown escaping", () => {
  const message = mountFixture();
  message.innerHTML = "<p>Run <code>apply_patch</code> now.</p>";
  const code = fixtureElement(message, "code");
  expect(createAssistantSelectionClipboardContent(selectText(code, 0, 11))?.plainText).toBe(
    "apply_patch",
  );
});

it("keeps intraword underscores in prose unescaped", () => {
  const message = mountFixture();
  message.innerHTML = "<p>Set max_retries and snake_case before the call.</p>";
  const paragraph = fixtureElement(message, "p");
  expect(createAssistantSelectionClipboardContent(selectNodeContents(paragraph))?.plainText).toBe(
    "Set max_retries and snake_case before the call.",
  );
});

it("copies literal paired underscores raw in text/plain and escaped in text/html", () => {
  const message = mountFixture();
  message.innerHTML = "<p>literal _word_ stays literal</p>";
  const paragraph = fixtureElement(message, "p");
  const content = createAssistantSelectionClipboardContent(selectNodeContents(paragraph));
  expect(content?.plainText).toBe("literal _word_ stays literal");
  expect(content?.html).toContain("literal _word_ stays literal");
});

it("copies a path the renderer recognized as text, and an authored link as a link", () => {
  const message = mountFixture();
  message.innerHTML =
    '<p>See <a href="src/index.ts" data-paseo-markdown-recognized-link="true">src/index.ts</a> and <a href="https://example.test/doc">the doc</a>.</p>';
  const content = createAssistantSelectionClipboardContent(selectNodeContents(message));
  expect(content?.plainText).toBe("See src/index.ts and [the doc](https://example.test/doc).");
  expect(content?.html).not.toContain('href="src/index.ts"');
});

it("copies a recognized inline-code path without its link", () => {
  const message = mountFixture();
  message.innerHTML =
    '<p>Edited <a href="src/app.tsx" data-paseo-markdown-recognized-link="true"><code>src/app.tsx</code></a> today.</p>';
  const content = createAssistantSelectionClipboardContent(selectNodeContents(message));
  expect(content?.plainText).toBe("Edited `src/app.tsx` today.");
  expect(content?.html).not.toContain('href="src/app.tsx"');
});

it("copies a recognized web link as its text in text/plain and as a link in text/html", () => {
  const message = mountFixture();
  message.innerHTML =
    '<p>Fixed in <a href="https://github.com/o/r/issues/12" data-paseo-markdown-recognized-link="true">#12</a> today.</p>';
  const content = createAssistantSelectionClipboardContent(selectNodeContents(message));
  expect(content?.plainText).toBe("Fixed in #12 today.");
  expect(content?.html).toContain('<a href="https://github.com/o/r/issues/12">#12</a>');
});

it("copies a recognized Windows drive path as text in both clipboard flavors", () => {
  const message = mountFixture();
  message.innerHTML =
    '<p>Open <a href="C:%5Crepo%5Csrc%5Cx.ts" data-paseo-markdown-recognized-link="true">C:\\repo\\src\\x.ts</a> now.</p>';
  const content = createAssistantSelectionClipboardContent(selectNodeContents(message));
  expect(content?.plainText).toBe("Open C:\\repo\\src\\x.ts now.");
  expect(content?.html).not.toContain("<a ");
});

it("keeps literal angle brackets around a URL in text/html", () => {
  const message = mountFixture();
  message.innerHTML = "<p>Open &lt;http://localhost:3000&gt; before the call.</p>";
  const content = createAssistantSelectionClipboardContent(selectNodeContents(message));
  expect(content?.plainText).toBe("Open <http://localhost:3000> before the call.");
  expect(content?.html).toContain("<p>Open &lt;http://localhost:3000&gt; before the call.</p>");
});

it("keeps a heading marker split across inline elements literal in text/html", () => {
  const message = mountFixture();
  message.innerHTML = "<p>Use <strong>C#</strong> for the service layer.</p>";
  const paragraph = fixtureElement(message, "p");
  const range = document.createRange();
  range.setStart(textNode(fixtureElement(message, "strong")), 1);
  range.setEnd(paragraph.lastChild!, paragraph.lastChild!.textContent!.length);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  const content = createAssistantSelectionClipboardContent(selection);
  expect(content?.plainText).toBe("# for the service layer.");
  expect(content?.html).toContain("<p># for the service layer.</p>");
});

it("keeps table cell pipes escaped in text/plain table syntax and literal in text/html", () => {
  const message = mountFixture();
  message.innerHTML =
    "<table><thead><tr><th>Header | label</th></tr></thead><tbody><tr><td>Value | detail</td></tr></tbody></table>";
  const content = createAssistantSelectionClipboardContent(selectNodeContents(message));
  expect(content?.plainText).toContain("Header \\| label");
  expect(content?.plainText).toContain("Value \\| detail");
  expect(content?.html).toContain("<th>Header | label</th>");
  expect(content?.html).toContain("<td>Value | detail</td>");
});

it("keeps a table cell's line breaks inside its row", () => {
  const message = mountFixture();
  message.innerHTML =
    "<table><thead><tr><th>Name<br>label</th><th>Note</th></tr></thead><tbody><tr><td>first<br>second</td><td>&lt;br&gt; stays text</td></tr></tbody></table>";
  const content = createAssistantSelectionClipboardContent(selectNodeContents(message));
  expect(content?.plainText).toBe(
    "| Name<br>label | Note |\n| --- | --- |\n| first<br>second | <br> stays text |",
  );
  expect(content?.html).toContain("<th>Name<br>\nlabel</th>");
  expect(content?.html).toContain("<td>first<br>\nsecond</td>");
  expect(content?.html).toContain("<td>&lt;br&gt; stays text</td>");
});

it("copies a workspace image path instead of its temporary display URL", () => {
  const message = mountFixture();
  const sources = JSON.stringify({ "blob:preview": "assets/chart.png" });
  message.innerHTML = '<div><img src="blob:preview" alt="chart"></div>';
  message.firstElementChild!.setAttribute("data-paseo-markdown-image-sources", sources);
  const selection = window.getSelection()!;
  const range = document.createRange();
  range.selectNode(message.querySelector("img")!);
  selection.removeAllRanges();
  selection.addRange(range);
  expect(createAssistantSelectionClipboardContent(selection)?.plainText).toBe(
    "![chart](assets/chart.png)",
  );
});

describe("quote copy", () => {
  let root: Root | undefined;
  let host: HTMLDivElement | undefined;
  const toast: ToastApi = { show: () => () => {}, copied: () => {}, error: () => {} };
  const queryClient = new QueryClient();

  afterEach(() => {
    const mounted = root;
    if (mounted) flushSync(() => mounted.unmount());
    root = undefined;
    host?.remove();
    host = undefined;
  });

  /** Renders Markdown through the web engine with the app's renderers, as a message does. */
  async function renderMarkdown(
    markdown: string,
    lastText: string,
    latexMath = false,
  ): Promise<HTMLElement> {
    if (!host || !root) {
      host = document.createElement("div");
      document.body.append(host);
      root = createRoot(host);
    }
    const mounted = root;
    flushSync(() =>
      mounted.render(
        h(
          QueryClientProvider,
          { client: queryClient },
          h(
            I18nextProvider,
            { i18n },
            h(ToastApiProvider, {
              api: toast,
              children: h(EnrichedMarkdownText, {
                markdown,
                flavor: "github",
                md4cFlags: { latexMath, admonitions: true },
                renderers: WEB_RENDERERS,
              }),
            }),
          ),
        ),
      ),
    );
    const rendered = host;
    await vi.waitFor(() => expect(rendered.textContent).toContain(lastText));
    return rendered;
  }

  it("copies a quote's body with its formatting and without the quote marker", async () => {
    const rendered = await renderMarkdown(
      "> Hello **team**, see [the PR](https://example.test/pr).\n>\n> - Review\n>\n> > Nested reply",
      "Nested reply",
    );

    const content = createElementClipboardContent(fixtureElement(rendered, "blockquote"));

    expect(content?.plainText).toBe(
      "Hello **team**, see [the PR](https://example.test/pr).\n\n- Review\n\n> Nested reply",
    );
    expect(content?.html).toContain("<strong>team</strong>");
    expect(content?.html).toContain("<blockquote>");
    expect(content?.html).not.toContain("Copy quote");
  });

  it("gives a nested quote its own control that copies only the nested quote", async () => {
    const rendered = await renderMarkdown("> Outer\n>\n> > Nested reply", "Nested reply");
    const nested = fixtureElement(rendered, "blockquote", 1);

    expect(within(rendered).getAllByRole("button", { name: "Copy quote" })).toHaveLength(2);
    expect(within(nested).getAllByRole("button", { name: "Copy quote" })).toHaveLength(1);
    expect(createElementClipboardContent(nested)?.plainText).toBe("Nested reply");
  });

  it("copies a code block inside a quote as its fence and keeps the code's own control", async () => {
    const rendered = await renderMarkdown("> Run:\n>\n> ```sh\n> npm test\n> ```", "npm test");
    const quote = fixtureElement(rendered, "blockquote");

    expect(within(quote).getByRole("button", { name: "Copy code" })).toBeTruthy();
    expect(createElementClipboardContent(quote)?.plainText).toBe("Run:\n\n```sh\nnpm test\n```");
  });

  it("copies what a streaming quote shows at the time of the copy", async () => {
    const first = await renderMarkdown("> First draft", "First draft");
    const quote = fixtureElement(first, "blockquote");

    const revised = await renderMarkdown("> First draft, revised", "revised");

    expect(fixtureElement(revised, "blockquote")).toBe(quote);
    expect(createElementClipboardContent(quote)?.plainText).toBe("First draft, revised");
  });

  it("copies literal Markdown characters raw in text/plain and escaped in text/html", async () => {
    const rendered = await renderMarkdown("> literal \\_word\\_ stays literal", "stays literal");

    const content = createElementClipboardContent(fixtureElement(rendered, "blockquote"));

    expect(content?.plainText).toBe("literal _word_ stays literal");
    expect(content?.html).toContain("literal _word_ stays literal");
    expect(content?.html).not.toContain("<em>");
  });

  it("gives an admonition no copy control", async () => {
    const rendered = await renderMarkdown("> [!NOTE]\n> Heads up", "Heads up");

    expect(within(rendered).queryByRole("button", { name: "Copy quote" })).toBeNull();
  });

  it("copies a nested admonition as its callout source", async () => {
    const rendered = await renderMarkdown(
      "> Before\n>\n> > [!WARNING]\n> > Do not deploy.\n>\n> After",
      "After",
    );

    const content = createElementClipboardContent(fixtureElement(rendered, "blockquote"));

    expect(content?.plainText).toBe("Before\n\n> [!WARNING]\n> Do not deploy.\n\nAfter");
  });

  it("copies a selection across an admonition as the text it shows, without a callout marker", async () => {
    const rendered = await renderMarkdown(
      "> Before\n>\n> > [!WARNING]\n> > Do not deploy.\n>\n> After",
      "After",
    );
    rendered.setAttribute("data-testid", "assistant-message");
    const body = tokenText(rendered, "Do not deploy.");

    expect(
      copyBetween([body, "Do not ".length], [tokenText(rendered, "After"), 5])?.plainText,
    ).toBe("deploy.\n\nAfter");
    expect(
      copyBetween([tokenText(rendered, "Before"), 0], [tokenText(rendered, "Warning"), 4])
        ?.plainText,
    ).toBe("Before\n\nWarn");
    expect(
      copyBetween([tokenText(rendered, "Before"), 0], [body, "Do not".length])?.plainText,
    ).not.toContain("[!WARNING]");
  });

  it("copies a rendered Mermaid diagram as its fence", () => {
    const quote = document.createElement("blockquote");
    quote.innerHTML = `<p>Before</p><div ${MARKDOWN_COPY_FENCE_SOURCE_ATTRIBUTE}="graph TD; A-->B" data-paseo-markdown-language="mermaid"><svg aria-label="diagram"></svg></div><p>After</p>`;

    expect(createElementClipboardContent(quote)?.plainText).toBe(
      "Before\n\n```mermaid\ngraph TD; A-->B\n```\n\nAfter",
    );
  });

  it("copies nothing from a quote that holds only its control", () => {
    const quote = document.createElement("blockquote");
    quote.innerHTML = '<button data-paseo-markdown-ignore="true">Copy quote</button>';

    expect(createElementClipboardContent(quote)).toBeNull();
  });

  it("copies rendered inline and display math inside a quote as LaTeX", async () => {
    const rendered = await renderMarkdown(
      "> Inline $E = mc^2$ and:\n>\n> $$\nx^2\n$$",
      "Inline",
      true,
    );
    await vi.waitFor(() =>
      expect(rendered.querySelectorAll(".katex").length).toBeGreaterThanOrEqual(2),
    );

    const content = createElementClipboardContent(fixtureElement(rendered, "blockquote"));

    expect(content?.plainText).toBe("Inline $E = mc^2$ and:\n\n$$\nx^2\n$$");
  });
});

describe("math selection copy", () => {
  let root: Root | undefined;
  let host: HTMLDivElement | undefined;
  const toast: ToastApi = { show: () => () => {}, copied: () => {}, error: () => {} };
  const queryClient = new QueryClient();

  afterEach(() => {
    const mounted = root;
    if (mounted) flushSync(() => mounted.unmount());
    root = undefined;
    host?.remove();
    host = undefined;
  });

  async function renderMathMarkdown(
    markdown: string,
    waitSelector = ".katex",
  ): Promise<HTMLElement> {
    host = document.createElement("div");
    host.setAttribute("data-testid", "assistant-message");
    document.body.append(host);
    root = createRoot(host);
    flushSync(() =>
      root!.render(
        h(
          QueryClientProvider,
          { client: queryClient },
          h(
            I18nextProvider,
            { i18n },
            h(ToastApiProvider, {
              api: toast,
              children: h(EnrichedMarkdownText, {
                markdown,
                flavor: "github",
                md4cFlags: { latexMath: true, admonitions: true },
                renderers: WEB_RENDERERS,
              }),
            }),
          ),
        ),
      ),
    );
    const rendered = host;
    await vi.waitFor(() => expect(rendered.querySelector(waitSelector)).not.toBeNull());
    return rendered;
  }

  it("copies inline math as $tex$ and display math as $$\\ntex\\n$$ without leaking MathML", async () => {
    const rendered = await renderMathMarkdown(
      "Before $a_i < b_j$ after.\n\n$$\n\\frac{1}{2}\n$$\n\nEnd.",
    );

    const content = createAssistantSelectionClipboardContent(selectNodeContents(rendered));
    expect(content?.plainText).toBe("Before $a_i < b_j$ after.\n\n$$\n\\frac{1}{2}\n$$\n\nEnd.");
    expect(content?.html).not.toContain("<em>");
    expect(content?.html).toContain("$a_i &lt; b_j$");
  });

  it("copies a standalone selected math formula as its LaTeX source", async () => {
    const rendered = await renderMathMarkdown("Equation $E = mc^2$ here.");
    const mathEl = fixtureElement(rendered, '[role="math"]');

    const content = createAssistantSelectionClipboardContent(selectNodeContents(mathEl));
    expect(content?.plainText).toBe("$E = mc^2$");
  });

  it("strips .katex-mathml, annotation, and annotation-xml on partial math selection", async () => {
    const rendered = await renderMathMarkdown("Formula $a + b + c$ end.");
    const mathmlAnnotation = fixtureElement(rendered, ".katex-mathml annotation");
    const katexHtml = fixtureElement(rendered, ".katex-html");
    const firstLeaf = tokenText(katexHtml, "a");
    const secondLeaf = tokenText(katexHtml, "b");

    // Partial selection inside .katex-html
    const partial = copyBetween([firstLeaf, 0], [secondLeaf, 1]);
    expect(partial?.plainText).toBe("a+b");
    expect(partial?.plainText).not.toContain("a + b + c");

    // Selection starting inside .katex-mathml annotation and ending inside .katex-html
    const crossing = copyBetween([textNode(mathmlAnnotation), 0], [secondLeaf, 1]);
    expect(crossing?.plainText).toBe("a+b");
    expect(crossing?.plainText).not.toContain("a + b + c");
  });

  it("preserves Markdown link titles in selection copy while omitting native anchor title", async () => {
    const rendered = await renderMathMarkdown(
      'See [docs](https://docs.example.com "Reference") here.',
      "a",
    );
    const anchor = fixtureElement<HTMLAnchorElement>(rendered, "a");
    expect(anchor.hasAttribute("title")).toBe(false);

    const content = createAssistantSelectionClipboardContent(selectNodeContents(rendered));
    expect(content?.plainText).toBe('See [docs](https://docs.example.com "Reference") here.');
    expect(content?.html).toContain(
      '<a href="https://docs.example.com" title="Reference">docs</a>',
    );
  });
});

describe("copying a transcript selection that holds prompt pills", () => {
  const PROMPT = createPromptLanguage({ atStart: [], inline: [{ name: "review", kind: "skill" }] });
  const FIRST = 'Read @"docs/release notes.md" then /review it';
  const SECOND = '@"a.ts"@"b \\"quoted\\".ts"\nand the second line';
  // No code block: Chrome adds a blank line for the empty Copy button of one, which is no text of
  // the selection's.
  const REPLY = [
    "## Result",
    "",
    "A paragraph with **bold** and `code`,",
    "wrapped onto a second line.",
    "",
    "- one",
    "- two",
    "",
    "| Name | Note |",
    "| --- | --- |",
    "| a | b |",
    "",
    "Done.",
  ].join("\n");
  const toast: ToastApi = { show: () => () => {}, copied: () => {}, error: () => {} };
  const roots: Root[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) flushSync(() => root.unmount());
  });

  function mount(element: Parameters<Root["render"]>[0]): HTMLElement {
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    roots.push(root);
    flushSync(() => root.render(element));
    return host;
  }

  /**
   * A transcript: two prompts and a reply inside the copy surface. With `pills: false` the prompts
   * are written out as they are, which is what the browser copies of them on its own.
   */
  async function mountChat({ pills, reply }: { pills: boolean; reply?: string }) {
    const prompt = (source: string) =>
      h(
        View,
        { key: source },
        pills
          ? h(PromptText, { source, prompt: PROMPT, testID: "prompt" })
          : h(AppearanceText, { selectable: true }, source),
      );
    // Between the prompts, what a transcript row holds that a copy passes over or breaks at.
    const chrome = h(
      View,
      { key: "chrome" },
      h(AppearanceText, { selectable: false }, "not selectable"),
      h(View, { style: { display: "none" } }, h(AppearanceText, null, "not displayed")),
      h("span", { style: { visibility: "hidden" } }, "not visible"),
      h(AppearanceText, { selectable: true }, "10:42"),
    );
    const rows = [prompt(FIRST), chrome, prompt(SECOND)];
    if (reply) {
      rows.push(
        h(
          View,
          { key: "reply", testID: "assistant-message" },
          h(EnrichedMarkdownText, {
            markdown: reply,
            flavor: "github",
            renderers: WEB_RENDERERS,
          }),
        ),
      );
    }
    const host = mount(
      h(
        QueryClientProvider,
        { client: new QueryClient() },
        h(
          I18nextProvider,
          { i18n },
          h(ToastApiProvider, {
            api: toast,
            children: h(AssistantSelectionCopySurface, { children: rows }),
          }),
        ),
      ),
    );
    if (reply) await vi.waitFor(() => expect(host.textContent).toContain("Done."));
    return host;
  }

  /** Copies the selection with the keyboard and pastes it into a plain text field. */
  async function copyAndPaste(): Promise<string> {
    // A collapsed selection copies nothing, and the paste would read an earlier test's clipboard.
    expect(window.getSelection()!.isCollapsed).toBe(false);
    await userEvent.copy();
    const field = document.body.appendChild(document.createElement("textarea"));
    await userEvent.click(field);
    await userEvent.paste();
    const pasted = field.value;
    field.remove();
    return pasted;
  }

  function selectFromTo(start: [Node, number], end: [Node, number]): Selection {
    const selection = window.getSelection()!;
    selection.setBaseAndExtent(...start, ...end);
    return selection;
  }

  function textIn(root: Element, content: string): Text {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      if (walker.currentNode.textContent === content) return walker.currentNode as Text;
    }
    throw new Error(`Expected the text ${JSON.stringify(content)}`);
  }

  it("pastes the source a drag across the abbreviated pills stands for", async () => {
    const chat = await mountChat({ pills: true });
    const body = fixtureElement(chat, '[data-testid="prompt"]');
    const { width, height } = body.getBoundingClientRect();
    const left = { x: 1, y: height / 2 };
    const right = { x: width - 1, y: height / 2 };

    await userEvent.dragAndDrop(body, body, { sourcePosition: left, targetPosition: right });
    expect(await copyAndPaste()).toBe(FIRST);

    window.getSelection()!.removeAllRanges();
    await userEvent.dragAndDrop(body, body, { sourcePosition: right, targetPosition: left });
    expect(await copyAndPaste()).toBe(FIRST);
  });

  it.each([
    { from: "a pill's icon", of: "icon", expected: '@"docs/release notes.md" then /review it' },
    { from: "just past a pill", of: "pill", expected: " then /review it" },
  ])("pastes a drag from $from to the end of the line", async ({ of, expected }) => {
    const chat = await mountChat({ pills: true });
    const body = fixtureElement(chat, '[data-testid="prompt"]');
    const pill = fixtureElement(body, "[data-token-source]").getBoundingClientRect();
    const box = body.getBoundingClientRect();
    const y = box.height / 2;
    const start = of === "icon" ? pill.left - box.left + 1 : pill.right - box.left + 1;

    await userEvent.dragAndDrop(body, body, {
      sourcePosition: { x: start, y },
      targetPosition: { x: box.width - 1, y },
    });

    expect(await copyAndPaste()).toBe(expected);
  });

  it("leaves a pill out of a drag that stops at its left edge", async () => {
    const chat = await mountChat({ pills: true });
    const body = fixtureElement(chat, '[data-testid="prompt"]');
    const pill = fixtureElement(body, "[data-token-source]").getBoundingClientRect();
    const box = body.getBoundingClientRect();
    const y = box.height / 2;

    await userEvent.dragAndDrop(body, body, {
      sourcePosition: { x: 1, y },
      targetPosition: { x: pill.left - box.left, y },
    });

    expect(await copyAndPaste()).toBe("Read ");
  });

  it("pastes the whole source for a drag from the middle of one file name", async () => {
    const chat = await mountChat({ pills: true });
    const label = textIn(chat, "release notes.md");
    selectFromTo([label, 3], [label, 7]);

    expect(await copyAndPaste()).toBe('@"docs/release notes.md"');
  });

  it("pastes into the composer as the same prompt", async () => {
    const chat = await mountChat({ pills: true });
    const appearance: PromptEditorProps["appearance"] = {
      fontFamily: "monospace",
      fontSize: 16,
      lineHeight: 20,
      textColor: "#111111",
      placeholderColor: "#888888",
      caretColor: "#111111",
      selectionColor: "#bbddff",
    };
    const composer: { current: PromptEditorHandle | null } = { current: null };
    const ignore = () => {};
    const host = mount(
      h(PromptEditor, {
        ref: composer,
        prompt: PROMPT,
        initialText: "",
        resetKey: "initial",
        documentKey: "initial",
        placeholder: "Message agent...",
        accessibilityLabel: "Message agent",
        editable: true,
        autoFocus: false,
        minHeight: 24,
        maxHeight: 96,
        fullscreen: false,
        appearance,
        trailingInset: 0,
        reserveEnter: false,
        onChangeText: ignore,
        onSelectionChange: ignore,
        onKeyPress: ignore,
        onFocus: ignore,
        onBlur: ignore,
        onRenderedLinesChange: ignore,
      }),
    );
    const range = document.createRange();
    range.selectNodeContents(fixtureElement(chat, '[data-testid="prompt"]'));
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);

    await userEvent.copy();
    await userEvent.click(within(host).getByRole("textbox", { name: "Message agent" }));
    await userEvent.paste();

    await vi.waitFor(() => expect(composer.current?.getSnapshot().text).toBe(FIRST));
  });

  // What the browser copies of the same transcript with every prompt written out is what a copy of
  // the pilled one must paste, line breaks included.
  // Each selection runs from the start of the first prompt to the end of a text node, which pills
  // cut shorter than the written-out prompt it belongs to.
  it.each([
    { name: "across two prompts", last: "\nand the second line", lastWritten: SECOND },
    { name: "from a prompt into a reply", last: "Done.", lastWritten: "Done." },
  ])(
    "pastes a selection $name as the browser would with no pills",
    async ({ last, lastWritten }) => {
      const select = async (pills: boolean, firstRun: string, lastRun: string) => {
        document.body.replaceChildren();
        const chat = await mountChat({ pills, reply: REPLY });
        const end = textIn(chat, lastRun);
        selectFromTo([textIn(chat, firstRun), 0], [end, end.length]);
        return copyAndPaste();
      };

      const native = await select(false, FIRST, lastWritten);
      expect(native).toContain(FIRST);
      expect(await select(true, "Read ", last)).toBe(native);
    },
  );

  it("leaves a selection of the reply alone", async () => {
    const chat = await mountChat({ pills: true, reply: REPLY });
    const bold = textIn(chat, "bold");
    selectFromTo([textIn(chat, "A paragraph with "), 0], [bold, bold.length]);

    expect(await copyAndPaste()).toBe("A paragraph with **bold**");
  });

  it("leaves a prompt selection that only touches a pill to the browser", async () => {
    const chat = await mountChat({ pills: true });
    const lead = textIn(chat, "Read ");
    selectFromTo([lead, 0], [lead, 5]);

    expect(await copyAndPaste()).toBe("Read ");
  });
});
