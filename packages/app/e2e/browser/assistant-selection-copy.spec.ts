import type { BrowserContext, Locator } from "@playwright/test";
import { expect, test, type Page } from "../support/fixtures";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { shiftDragText } from "../support/helpers/selection-copy";

const CROSS_STRUCTURE_MARKDOWN = [
  "# P1 — High-value UI behavior",
  "",
  "5. Claude model and thinking preferences",
  "",
  "   - Switch Claude models and confirm each model retains its own thinking choice.",
  "   - Cover new-workspace drafts, queued launches, schedules, and editing existing schedules.",
  "   - Confirm Opus 5 exposes the Fast toggle.",
  "   - Smoke with an older saved Fabel/model alias and with daemon/client version drift.",
  "",
  "6. Chat, composer, and timeline stability",
].join("\n");

const ASSISTANT_MARKDOWN = [
  CROSS_STRUCTURE_MARKDOWN,
  "",
  "Direct matches:",
  "",
  "Formatted **strong prose**, _emphasized prose_, and ~~struck prose~~.",
  "",
  "- **[First issue](https://example.com/issues/1)**: exact `apply_patch` failure.",
  "- [Second issue](https://example.com/issues/2): repeated sandbox setup.",
  "",
  "5. Fifth item",
  "6. Sixth item",
  "7. Seventh item",
  "8. Eighth item",
  "",
  "Nested list:",
  "",
  "3. Outer three",
  "",
  "   7. Inner seven",
  "   8. Inner eight",
  "   9. Inner nine",
  "",
  "A hard break  ",
  "stays hard.",
  "",
  "www.example.com stays plain Markdown text.",
  "",
  '[docs](https://docs.example.com "Reference") and <https://autolink.example.com>.',
  "",
  "[workspace file](file:///tmp/paseo%20notes.md#L4)",
  "",
  "`https://example.com/generated` stays code, not a generated link.",
  "",
  "```typescript",
  'const answer = "yes";',
  "  return answer;",
  "```",
  "",
  "After code.",
  "",
  "```bash",
  "echo trailing",
  "",
  "```",
  "",
  "````text",
  "before",
  "```",
  "after",
  "````",
  "",
  "| Left | Right | Center |",
  "| :-- | --: | :-: |",
  "| Current \\| active | ~~obsolete~~ | ready |",
].join("\n");

// text/plain carries the selection as displayed, so an inline code span the renderer
// linked copies without its destination.
const EXPECTED_WHOLE_SELECTION_TEXT = ASSISTANT_MARKDOWN.replace(
  "www.example.com stays",
  "[www.example.com](http://www.example.com) stays",
)
  .replace(`${CROSS_STRUCTURE_MARKDOWN}\n\n`, "")
  .replace(
    "<https://autolink.example.com>",
    "[https://autolink.example.com](https://autolink.example.com)",
  )
  .replace(
    "3. Outer three\n\n   7. Inner seven\n   8. Inner eight\n   9. Inner nine",
    "3. Outer three\n    7. Inner seven\n    8. Inner eight\n    9. Inner nine",
  )
  // Rendering drops the blank line before a closing fence, so copying cannot bring it
  // back. The fence is here to cover a body that ends in more than one newline.
  .replace("```bash\necho trailing\n\n```", "```bash\necho trailing\n```");

interface ClipboardContent {
  html: string;
  plainText: string;
}

async function allowRichClipboard(context: BrowserContext): Promise<void> {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
}

/**
 * Locate assistant rows by source-message identity.
 */
function assistantMessageBlocks(page: Page): Locator {
  return page.locator("[data-message-id]").filter({ has: page.getByTestId("assistant-message") });
}

async function selectStructuredClipboardFixture(page: Page): Promise<void> {
  await selectAssistantTextRange(page, "Direct matches:", "ready");
}

async function selectAssistantElement(page: Page, selector: string): Promise<void> {
  const assistantMessage = assistantMessageBlocks(page);
  await assistantMessage.locator(selector).evaluate((element) => {
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(element);
    selection?.removeAllRanges();
    selection?.addRange(range);
  });
}

/**
 * Select an element from the end of the text before it. A drag that starts in the gap
 * above a block anchors there, so nothing outside the element is highlighted.
 */
async function selectAssistantElementFromEndOf(
  page: Page,
  startText: string,
  selector: string,
): Promise<void> {
  await assistantMessageBlocks(page).evaluateAll(
    (blocks, selected) => {
      let startNode: Text | null = null;
      for (const block of blocks) {
        const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          if (walker.currentNode.textContent?.endsWith(selected.startText)) {
            startNode = walker.currentNode as Text;
          }
        }
      }
      const end = blocks.map((block) => block.querySelector(selected.selector)).find(Boolean);
      if (!startNode || !end) {
        throw new Error(`Could not find ${selected.startText} — ${selected.selector}`);
      }
      const range = document.createRange();
      range.setStart(startNode, startNode.length);
      range.setEnd(end, end.childNodes.length);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    },
    { startText, selector },
  );
}

/** A drag over an image alone selects it inside its rendered frame. */
async function selectAssistantImage(page: Page): Promise<void> {
  await assistantMessageBlocks(page)
    .locator("img")
    .evaluate((element) => {
      const range = document.createRange();
      range.selectNode(element);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    });
}

/** Press in the gap below the image and drag to the end of `text` in the block after it. */
async function dragFromBelowImageTo(page: Page, text: string): Promise<void> {
  const blocks = assistantMessageBlocks(page);
  const target = blocks.getByText(text);
  await target.scrollIntoViewIfNeeded();
  const frame = await blocks.locator("img").boundingBox();
  const end = await target.evaluate((element, selectedText) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      const offset = node.textContent?.indexOf(selectedText) ?? -1;
      if (offset >= 0) {
        const range = document.createRange();
        range.setStart(node, offset);
        range.setEnd(node, offset + selectedText.length);
        const box = range.getBoundingClientRect();
        return { x: box.right - 1, y: box.top + box.height / 2, left: box.left };
      }
    }
    throw new Error(`Could not find ${selectedText}`);
  }, text);
  if (!frame) {
    throw new Error("Expected a rendered image");
  }
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  await page.mouse.move(end.left + 1, end.y - 14);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 10 });
  await page.mouse.up();
}

async function selectAssistantText(page: Page, text: string): Promise<void> {
  await selectAssistantTextRange(page, text, text);
}

async function selectAssistantListItemFromMarker(
  page: Page,
  listTag: "ol" | "ul",
  itemText: string,
  endText: string,
): Promise<void> {
  const assistantMessage = assistantMessageBlocks(page);
  const item = assistantMessage
    .locator(listTag)
    .filter({ hasText: itemText })
    .locator(":scope > li")
    .filter({ hasText: itemText });

  await item.evaluate((element, selectedEndText) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let endNode: Text | null = null;
    let endOffset = -1;
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const offset = node.textContent?.indexOf(selectedEndText) ?? -1;
      if (node instanceof Text && offset >= 0) {
        endNode = node;
        endOffset = offset + selectedEndText.length;
        break;
      }
    }
    if (!endNode) {
      throw new Error(`Could not find list item selection end: ${selectedEndText}`);
    }

    const range = document.createRange();
    range.setStart(element, 0);
    range.setEnd(endNode, endOffset);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }, endText);
}

async function doubleClickAssistantMarkdownText(
  page: Page,
  tag: "code" | "strong",
  text: string,
): Promise<void> {
  const assistantMessage = assistantMessageBlocks(page);
  await assistantMessage
    .locator(tag)
    .filter({ hasText: text })
    .dblclick({ position: { x: 5, y: 5 } });
}

async function selectAssistantTextRange(
  page: Page,
  startText: string,
  endText: string,
): Promise<void> {
  await assistantMessageBlocks(page).evaluateAll(
    (blocks, selectedRange) => {
      // The message's text nodes in reading order, across every block row.
      const nodes: Text[] = [];
      for (const block of blocks) {
        const blockWalker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
        let found = blockWalker.nextNode();
        while (found) {
          nodes.push(found as Text);
          found = blockWalker.nextNode();
        }
      }
      const text = nodes.map((node) => node.data).join("");
      const start = text.indexOf(selectedRange.startText);
      const end = text.indexOf(selectedRange.endText, start);
      if (start < 0 || end < 0)
        throw new Error(
          `Could not find assistant text range: ${selectedRange.startText} — ${selectedRange.endText}`,
        );
      const boundary = (offset: number, isEnd = false): [Text, number] => {
        for (const node of nodes) {
          if (offset < node.length || (isEnd && offset === node.length)) return [node, offset];
          offset -= node.length;
        }
        throw new Error("Selection extends beyond message");
      };
      const range = document.createRange();
      range.setStart(...boundary(start));
      range.setEnd(...boundary(end + selectedRange.endText.length, true));
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    },
    { startText, endText },
  );
}

/**
 * Select from `startText` into the middle of the next rendered code line.
 *
 * Highlighted code splits a line across one text node per syntax token and puts the
 * newline in a node of its own, so this is a partial selection that crosses a line
 * break — the shape whose whitespace Turndown would collapse.
 */
async function selectAssistantAcrossCodeLines(
  page: Page,
  startText: string,
  endText: string,
): Promise<void> {
  await assistantMessageBlocks(page).evaluateAll(
    (blocks, selectedRange) => {
      // The message's text nodes in reading order, across every block row.
      const nodes: Text[] = [];
      for (const block of blocks) {
        const blockWalker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
        let found = blockWalker.nextNode();
        while (found) {
          nodes.push(found as Text);
          found = blockWalker.nextNode();
        }
      }
      let cursor = 0;
      const walker = { nextNode: () => nodes[cursor++] ?? null };
      let startNode: Node | null = null;
      let startOffset = -1;
      let textNode = walker.nextNode();
      while (textNode) {
        if (!startNode) {
          const offset = textNode.textContent?.indexOf(selectedRange.startText) ?? -1;
          if (offset >= 0) {
            startNode = textNode;
            startOffset = offset;
          }
          textNode = walker.nextNode();
          continue;
        }
        const endOffset = textNode.textContent?.indexOf(selectedRange.endText) ?? -1;
        if (endOffset >= 0) {
          const range = document.createRange();
          range.setStart(startNode, startOffset);
          range.setEnd(textNode, endOffset + selectedRange.endText.length);
          const selection = window.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
          return;
        }
        textNode = walker.nextNode();
      }
      throw new Error(
        `Could not find a code range: ${selectedRange.startText} — ${selectedRange.endText}`,
      );
    },
    { startText, endText },
  );
}

async function copySelection(page: Page): Promise<void> {
  await page.keyboard.press("ControlOrMeta+c");
}

/** The Copy button writes text/plain only, so the rich reader would throw on it. */
async function readPlainClipboard(page: Page): Promise<string> {
  return page.evaluate(() => navigator.clipboard.readText());
}

async function readRichClipboard(page: Page): Promise<ClipboardContent> {
  return page.evaluate(async () => {
    const items = await navigator.clipboard.read();
    const item = items[0];
    if (!item) {
      throw new Error("Expected clipboard content");
    }
    return {
      html: await (await item.getType("text/html")).text(),
      plainText: await (await item.getType("text/plain")).text(),
    };
  });
}

test("copying an assistant selection preserves Markdown structure and links", async ({
  context,
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem("@paseo:app-settings", JSON.stringify({ uiFontFamily: "serif" }));
  });
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "assistant-selection-copy-",
    title: "Assistant selection copy",
    initialPrompt: "Render the clipboard fixture.",
    featureValues: { mockAssistantResponse: ASSISTANT_MARKDOWN },
  });

  try {
    await allowRichClipboard(context);
    await agent.client.waitForAgentUpsert(
      agent.agentId,
      (snapshot) => snapshot.status === "idle",
      30_000,
    );
    await openAgentRoute(page, agent);

    const assistantMessage = assistantMessageBlocks(page);
    for (const [tag, text] of [
      ["strong", "strong prose"],
      ["em", "emphasized prose"],
      ["s", "struck prose"],
    ]) {
      const formattedProse = assistantMessage.locator(tag).filter({ hasText: text });
      await expect(formattedProse).toHaveCSS("font-family", "serif");
      await expect(formattedProse).not.toHaveAttribute("data-pmono");
    }
    const inlineCode = assistantMessage.locator("code").filter({ hasText: "apply_patch" });
    await expect(inlineCode).toHaveCSS("font-family", /monospace|Mono/);

    await selectStructuredClipboardFixture(page);
    await copySelection(page);

    const clipboard = await readRichClipboard(page);
    expect(clipboard.plainText).toBe(EXPECTED_WHOLE_SELECTION_TEXT);
    expect(clipboard.html).not.toContain("<ul>");
    expect(clipboard.html).not.toContain("<li>");
    expect(clipboard.html).toContain("<div>- ");
    expect(clipboard.html).toContain(
      '<strong><a href="https://example.com/issues/1">First issue</a></strong>',
    );
    expect(clipboard.html).toContain("<code>apply_patch</code>");
    expect(clipboard.html).toContain("<div>5. Fifth item</div>");
    expect(clipboard.html).toContain("A hard break<br>");
    expect(clipboard.html).toContain(
      '<a href="http://www.example.com/">www.example.com</a> stays plain Markdown text.',
    );
    expect(clipboard.html).toContain(
      '<a href="https://docs.example.com/" title="Reference">docs</a>',
    );
    expect(clipboard.html).toContain(
      '<a href="https://autolink.example.com/">https://autolink.example.com</a>',
    );
    expect(clipboard.html).toContain(
      '<a href="file:///tmp/paseo%20notes.md#L4">workspace file</a>',
    );
    expect(clipboard.html).toContain("<code>https://example.com/generated</code>");
    expect(clipboard.html).toContain(
      '<a href="https://example.com/generated"><code>https://example.com/generated</code></a>',
    );
    expect(clipboard.html).toContain('<code class="language-typescript">');
    expect(clipboard.html).toContain(
      '<pre><code class="language-text">before\n```\nafter\n</code></pre>',
    );
    expect(clipboard.html).toContain("<table>");
    expect(clipboard.html).toContain('<td style="text-align:left">Current | active</td>');
    expect(clipboard.html.match(/<td\b/g)).toHaveLength(3);
    expect(clipboard.html).toContain("<s>obsolete</s>");
    expect(clipboard.html).toContain('<th style="text-align:left">Left</th>');
    expect(clipboard.html).toContain('<th style="text-align:right">Right</th>');
    expect(clipboard.html).toContain('<th style="text-align:center">Center</th>');

    await doubleClickAssistantMarkdownText(page, "code", "apply_patch");
    await copySelection(page);

    const doubleClickedCodeClipboard = await readRichClipboard(page);
    expect(doubleClickedCodeClipboard.plainText).toBe("apply_patch");
    expect(doubleClickedCodeClipboard.html).not.toContain("<code>");

    await doubleClickAssistantMarkdownText(page, "strong", "strong prose");
    await copySelection(page);

    const doubleClickedBoldClipboard = await readRichClipboard(page);
    expect(doubleClickedBoldClipboard.plainText).toBe("strong");
    expect(doubleClickedBoldClipboard.html).not.toContain("<strong>");

    await selectAssistantTextRange(
      page,
      "P1 — High-value UI behavior",
      "Smoke with an older saved Fabel/model alias and with daemon/client version drift.",
    );
    await copySelection(page);

    const headingAndListClipboard = await readRichClipboard(page);
    expect(headingAndListClipboard.plainText).toBe(
      [
        "P1 — High-value UI behavior",
        "===========================",
        "",
        "5. Claude model and thinking preferences",
        "    - Switch Claude models and confirm each model retains its own thinking choice.",
        "    - Cover new-workspace drafts, queued launches, schedules, and editing existing schedules.",
        "    - Confirm Opus 5 exposes the Fast toggle.",
        "    - Smoke with an older saved Fabel/model alias and with daemon/client version drift.",
      ].join("\n"),
    );
    expect(headingAndListClipboard.html).toMatch(
      /<h1>P1 — High-value UI behavior<\/h1>\s*<div>5\. Claude model and thinking preferences\s*<\/div><div>- Switch Claude models/,
    );

    await selectAssistantText(page, "First");
    await copySelection(page);

    const partialClipboard = await readRichClipboard(page);
    expect(partialClipboard.plainText).toBe("First");
    expect(partialClipboard.html).toContain("<p>First</p>");

    await selectAssistantTextRange(page, "Direct matches:", "repeated sandbox setup.");
    await copySelection(page);

    const paragraphAndListClipboard = await readRichClipboard(page);
    expect(paragraphAndListClipboard.plainText).toBe(
      [
        "Direct matches:",
        "",
        "Formatted **strong prose**, _emphasized prose_, and ~~struck prose~~.",
        "",
        "- **[First issue](https://example.com/issues/1)**: exact `apply_patch` failure.",
        "- [Second issue](https://example.com/issues/2): repeated sandbox setup.",
      ].join("\n"),
    );
    expect(paragraphAndListClipboard.html).not.toContain("<ul>");
    expect(paragraphAndListClipboard.html).not.toContain("<li>");
    expect(paragraphAndListClipboard.html).toContain(
      '<div>- <strong><a href="https://example.com/issues/1">First issue</a></strong>',
    );

    await selectAssistantListItemFromMarker(page, "ul", "First issue", "failure.");
    await copySelection(page);

    const draggedBulletClipboard = await readRichClipboard(page);
    expect(draggedBulletClipboard.plainText).toBe(
      "- **[First issue](https://example.com/issues/1)**: exact `apply_patch` failure.",
    );
    expect(draggedBulletClipboard.html).toContain(
      '<div>- <strong><a href="https://example.com/issues/1">First issue</a></strong>',
    );

    await selectAssistantListItemFromMarker(page, "ol", "Sixth item", "Sixth item");
    await copySelection(page);

    const draggedNumberClipboard = await readRichClipboard(page);
    expect(draggedNumberClipboard.plainText).toBe("6. Sixth item");
    expect(draggedNumberClipboard.html).toContain("<div>6. Sixth item</div>");

    await selectAssistantText(page, "docs");
    await copySelection(page);

    const titledLinkClipboard = await readRichClipboard(page);
    expect(titledLinkClipboard.plainText).toBe("docs");
    expect(titledLinkClipboard.html).not.toContain("<a ");

    await selectAssistantText(page, "https://autolink.example.com");
    await copySelection(page);

    const autolinkClipboard = await readRichClipboard(page);
    expect(autolinkClipboard.plainText).toBe("https://autolink.example.com");

    await selectAssistantText(page, "workspace file");
    await copySelection(page);

    const fileLinkClipboard = await readRichClipboard(page);
    expect(fileLinkClipboard.plainText).toBe("workspace file");
    expect(fileLinkClipboard.html).not.toContain("<a ");

    await selectAssistantTextRange(page, "Seventh item", "Eighth item");
    await copySelection(page);

    const midListClipboard = await readRichClipboard(page);
    expect(midListClipboard.plainText).toBe("Seventh item\n\n8. Eighth item");
    expect(midListClipboard.html).toContain("<div>8. Eighth item</div>");

    await selectAssistantTextRange(page, "Inner eight", "Inner nine");
    await copySelection(page);

    const nestedListClipboard = await readRichClipboard(page);
    expect(nestedListClipboard.plainText).toBe("Inner eight\n\n9. Inner nine");
    expect(nestedListClipboard.html).toContain("<div>9. Inner nine</div>");

    await selectAssistantTextRange(page, "Seventh item", "Nested list:");
    await copySelection(page);

    const crossBlockClipboard = await readRichClipboard(page);
    expect(crossBlockClipboard.plainText).toBe("Seventh item\n\n8. Eighth item\n\nNested list:");
    expect(crossBlockClipboard.html).toContain("<div>8. Eighth item</div>");

    await selectAssistantText(page, "Current");
    await copySelection(page);

    const partialTableClipboard = await readRichClipboard(page);
    expect(partialTableClipboard.plainText).toBe("Current");
    expect(partialTableClipboard.html).toContain("<p>Current</p>");
    expect(partialTableClipboard.html).not.toContain("&lt;table");

    await selectAssistantTextRange(page, "Right", "ready");
    await copySelection(page);

    const columnSliceClipboard = await readRichClipboard(page);
    expect(columnSliceClipboard.plainText).toContain("ready");
    expect(columnSliceClipboard.html).not.toContain("<table>");
    expect(columnSliceClipboard.html).toContain("ready");
    expect(columnSliceClipboard.html).toContain("<s>obsolete</s>");

    // A partial selection loses its `pre` wrapper, so the code reaches Turndown as
    // prose unless it is diverted first: the line break and the indentation go, and
    // Markdown-significant characters get escaped.
    await selectAssistantAcrossCodeLines(page, "const", "return");
    await copySelection(page);

    const codeLinesClipboard = await readRichClipboard(page);
    expect(codeLinesClipboard.plainText).toBe('const answer = "yes";\n  return');
    expect(codeLinesClipboard.html).toContain('<pre><code class="language-typescript">');

    // Selecting inside code expresses an intent to copy code, even when the selection
    // contains every character in the block.
    await selectAssistantElement(
      page,
      '[data-paseo-markdown-language="typescript"] [data-paseo-markdown-tag="code"]',
    );
    await copySelection(page);

    const completeCodeClipboard = await readRichClipboard(page);
    expect(completeCodeClipboard.plainText).toBe('const answer = "yes";\n  return answer;');

    // Touching the block before it without selecting any of its text is still a
    // selection inside the code.
    await selectAssistantElementFromEndOf(
      page,
      "not a generated link.",
      '[data-paseo-markdown-language="typescript"] [data-paseo-markdown-tag="code"]',
    );
    await copySelection(page);

    expect((await readRichClipboard(page)).plainText).toBe(
      'const answer = "yes";\n  return answer;',
    );

    // Crossing the block boundary expresses an intent to carry its Markdown structure.
    await selectAssistantAcrossCodeLines(page, "const", "After code.");
    await copySelection(page);

    const crossedCodeClipboard = await readRichClipboard(page);
    expect(crossedCodeClipboard.plainText).toBe(
      '```typescript\nconst answer = "yes";\n  return answer;\n```\n\nAfter code.',
    );

    // Crossing into part of the block keeps the selected code lines as a fenced block.
    await selectAssistantAcrossCodeLines(page, "not a generated link.", "return");
    await copySelection(page);

    expect((await readRichClipboard(page)).plainText).toBe(
      'not a generated link.\n\n```typescript\nconst answer = "yes";\n  return\n```',
    );

    // So does starting partway through the block and leaving it.
    await selectAssistantAcrossCodeLines(page, "answer", "After code.");
    await copySelection(page);

    expect((await readRichClipboard(page)).plainText).toBe(
      '```typescript\nanswer = "yes";\n  return answer;\n```\n\nAfter code.',
    );

    // Selecting a whole line runs off its end into the newline node. A trailing
    // newline auto-executes the line when it is pasted into a terminal.
    await selectAssistantAcrossCodeLines(page, "const", "  ");
    await copySelection(page);

    expect((await readRichClipboard(page)).plainText).toBe('const answer = "yes";');

    // The block's own Copy button had the same hazard: a Markdown fence body ends in
    // a newline, and the button copied it raw.
    const typescriptFence = assistantMessage.locator('[data-paseo-markdown-language="typescript"]');
    // The button is opacity 0 / pointerEvents none until the fence is hovered.
    await typescriptFence.hover();
    await typescriptFence.locator("[data-paseo-markdown-ignore]").click();

    expect(await readPlainClipboard(page)).toBe('const answer = "yes";\n  return answer;');

    // A blank line before the closing fence leaves the body ending in two newlines,
    // so stripping only the terminal one still hands the terminal an executable line.
    const bashFence = assistantMessage.locator('[data-paseo-markdown-language="bash"]');
    await bashFence.hover();
    await bashFence.locator("[data-paseo-markdown-ignore]").click();

    expect(await readPlainClipboard(page)).toBe("echo trailing");
  } finally {
    await agent.cleanup();
  }
});

test("pasting an assistant selection preserves literal underscores and authored links", async ({
  context,
  page,
}) => {
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "assistant-selection-paste-",
    title: "Assistant selection paste",
    initialPrompt: "Render the paste fixture.",
    featureValues: {
      mockAssistantResponse:
        "Keep \\_literal\\_ and `https://example.com/generated` beside [the docs](https://example.com/docs).",
    },
  });

  try {
    await allowRichClipboard(context);
    await agent.client.waitForAgentUpsert(
      agent.agentId,
      (snapshot) => snapshot.status === "idle",
      30_000,
    );
    await openAgentRoute(page, agent);

    const message = assistantMessageBlocks(page);
    await expect(message.locator('a[href="https://example.com/generated"]')).toHaveText(
      "https://example.com/generated",
    );
    await selectAssistantTextRange(page, "Keep _literal_", "the docs.");
    await copySelection(page);

    await page.evaluate(() => {
      const fields = document.createElement("div");
      fields.style.cssText =
        "position: fixed; bottom: 0; left: 0; z-index: 10000; background: white";
      const plainText = document.createElement("textarea");
      plainText.setAttribute("aria-label", "Plain text paste");
      const richText = document.createElement("div");
      richText.contentEditable = "true";
      richText.setAttribute("role", "textbox");
      richText.setAttribute("aria-label", "Rich text paste");
      fields.append(plainText, richText);
      document.body.append(fields);
    });

    const plainText = page.getByRole("textbox", { name: "Plain text paste" });
    await plainText.focus();
    await page.keyboard.press("ControlOrMeta+v");
    await expect(plainText).toHaveValue(
      "Keep _literal_ and `https://example.com/generated` beside [the docs](https://example.com/docs).",
    );

    const richText = page.getByRole("textbox", { name: "Rich text paste" });
    await richText.focus();
    await page.keyboard.press("ControlOrMeta+v");
    await expect(richText).toHaveText(
      "Keep _literal_ and https://example.com/generated beside the docs.",
    );
    await expect(richText.locator("code")).toHaveText("https://example.com/generated");
    await expect(richText.getByRole("link")).toHaveCount(2);
    await expect(
      richText.getByRole("link", { name: "https://example.com/generated" }),
    ).toHaveAttribute("href", "https://example.com/generated");
    await expect(richText.getByRole("link", { name: "the docs" })).toHaveAttribute(
      "href",
      "https://example.com/docs",
    );
  } finally {
    await agent.cleanup();
  }
});

const QUOTE_BODY = [
  "Draft for the team: **ship it** with [the notes](https://example.com/notes).",
  "",
  "> Nested reply.",
  "",
  "```ts",
  "const quoted = 1;",
  "```",
  "",
  "```mermaid",
  "flowchart LR",
  "  Start --> Done",
  "```",
  "",
  "Thanks!",
].join("\n");

const QUOTE_MARKDOWN = [
  "Text before the quote.",
  "",
  ...QUOTE_BODY.split("\n").map((line) => (line ? `> ${line}` : ">")),
  "",
  "> [!NOTE]",
  "> Heads up before you paste.",
  "",
  "Text after the quote.",
].join("\n");

function assistantQuote(page: Page, index: number): Locator {
  return assistantMessageBlocks(page).getByRole("blockquote").nth(index);
}

/** A quote's own control is its first, ahead of any nested quote's. */
function quoteCopyControl(quote: Locator): Locator {
  return quote.getByRole("button", { name: "Copy quote" }).first();
}

async function copyQuote(quote: Locator): Promise<void> {
  await quote.hover();
  await quoteCopyControl(quote).click();
  await expect(quote.getByRole("button", { name: "Copied" })).toBeVisible();
}

async function pasteIntoPlainAndRichFields(page: Page): Promise<{ plain: Locator; rich: Locator }> {
  await page.evaluate(() => {
    const fields = document.createElement("div");
    fields.style.cssText = "position: fixed; bottom: 0; left: 0; z-index: 10000; background: white";
    const plainText = document.createElement("textarea");
    plainText.setAttribute("aria-label", "Plain text paste");
    const richText = document.createElement("div");
    richText.contentEditable = "true";
    richText.setAttribute("role", "textbox");
    richText.setAttribute("aria-label", "Rich text paste");
    fields.append(plainText, richText);
    document.body.append(fields);
  });
  const plain = page.getByRole("textbox", { name: "Plain text paste" });
  await plain.focus();
  await page.keyboard.press("ControlOrMeta+v");
  const rich = page.getByRole("textbox", { name: "Rich text paste" });
  await rich.focus();
  await page.keyboard.press("ControlOrMeta+v");
  return { plain, rich };
}

test("a quote's copy control copies only that quote's body", async ({ context, page }) => {
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "assistant-quote-copy-",
    title: "Assistant quote copy",
    initialPrompt: "Render the quote fixture.",
    featureValues: { mockAssistantResponse: QUOTE_MARKDOWN },
  });

  try {
    await allowRichClipboard(context);
    await agent.client.waitForAgentUpsert(
      agent.agentId,
      (snapshot) => snapshot.status === "idle",
      30_000,
    );
    await openAgentRoute(page, agent);
    const quote = assistantQuote(page, 0);
    const nested = assistantQuote(page, 1);
    await expect(quote).toContainText("Thanks!");

    await test.step("an admonition has no copy control", async () => {
      await expect(assistantMessageBlocks(page)).toContainText("Heads up before you paste.");
      await expect(
        assistantMessageBlocks(page).getByRole("button", { name: "Copy quote" }),
      ).toHaveCount(2);
    });

    await test.step("the control appears on hover or keyboard focus", async () => {
      const control = quoteCopyControl(quote);
      await expect(control).toHaveCSS("opacity", "0");
      await quote.hover();
      await expect(control).toHaveCSS("opacity", "1");
      await page.mouse.move(0, 0);
      await expect(control).toHaveCSS("opacity", "0");
      await control.focus();
      await expect(control).toHaveCSS("opacity", "1");
      await control.blur();
    });

    await test.step("copying the quote takes its body, with a diagram as its fence", async () => {
      await expect(quote.getByRole("img", { name: "Diagram" })).toBeVisible({ timeout: 30_000 });
      await copyQuote(quote);
      const copied = await readRichClipboard(page);
      expect(copied.plainText).toBe(QUOTE_BODY);
      expect(copied.html).toContain("<strong>ship it</strong>");
      expect(copied.html).toContain("<blockquote>");
    });

    await test.step("the copy pastes as Markdown and as rich text", async () => {
      const { plain, rich } = await pasteIntoPlainAndRichFields(page);
      await expect(plain).toHaveValue(QUOTE_BODY);
      await expect(rich.locator("strong")).toHaveText("ship it");
      await expect(rich.getByRole("link", { name: "the notes" })).toHaveAttribute(
        "href",
        "https://example.com/notes",
      );
      await expect(rich).not.toContainText("Text before the quote.");
    });

    await test.step("a nested quote copies only itself", async () => {
      await copyQuote(nested);
      await expect
        .poll(async () => (await readRichClipboard(page)).plainText)
        .toBe("Nested reply.");
    });

    await test.step("a code block in the quote keeps its own copy", async () => {
      const code = quote.getByText("const quoted = 1;", { exact: true });
      await code.hover();
      await quote.getByRole("button", { name: "Copy code" }).first().click();
      await expect.poll(() => readPlainClipboard(page)).toBe("const quoted = 1;");
    });

    await test.step("a phone-sized layout shows the control above the full-width text", async () => {
      await page.mouse.move(0, 0);
      await page.setViewportSize({ width: 390, height: 844 });
      const control = quoteCopyControl(quote);
      await expect(control).toHaveCSS("opacity", "1");
      const controlBox = await control.boundingBox();
      const firstLine = await quote.getByText(/^Draft for the team/).boundingBox();
      expect(controlBox && firstLine).toBeTruthy();
      // The text starts below the control instead of wrapping short of it.
      expect(firstLine!.y).toBeGreaterThanOrEqual(controlBox!.y + controlBox!.height);
      expect(firstLine!.x + firstLine!.width).toBeGreaterThan(controlBox!.x);
    });
  } finally {
    await agent.cleanup();
  }
});

const UNBROKEN_CODE = "abcdefghijklmnopqrstuvwxyz0123456789".repeat(8);

async function readCharactersUnderControl(code: Locator, control: Locator): Promise<string> {
  const controlBox = await control.boundingBox();
  if (!controlBox) throw new Error("The copy control has no box");
  return code.evaluate((element, box) => {
    const covered: string[] = [];
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const text = walker.currentNode.textContent ?? "";
      for (let index = 0; index < text.length; index += 1) {
        const range = document.createRange();
        range.setStart(walker.currentNode, index);
        range.setEnd(walker.currentNode, index + 1);
        const character = range.getBoundingClientRect();
        if (
          character.left < box.x + box.width &&
          character.right > box.x &&
          character.top < box.y + box.height &&
          character.bottom > box.y
        ) {
          covered.push(text[index]);
        }
      }
    }
    return covered.join("");
  }, controlBox);
}

test("a code block's copy control never covers its code", async ({ page }) => {
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "assistant-code-copy-",
    title: "Assistant code copy",
    initialPrompt: "Render the code fixture.",
    featureValues: { mockAssistantResponse: ["```", UNBROKEN_CODE, "```"].join("\n") },
  });

  try {
    await agent.client.waitForAgentUpsert(
      agent.agentId,
      (snapshot) => snapshot.status === "idle",
      30_000,
    );
    await openAgentRoute(page, agent);
    const code = assistantMessageBlocks(page).getByText(UNBROKEN_CODE, { exact: true });
    const control = assistantMessageBlocks(page).getByRole("button", { name: "Copy code" });
    await expect(code).toBeVisible();

    await test.step("hovering a wide layout reveals the control beside code that stays put", async () => {
      await page.mouse.move(0, 0);
      await code.scrollIntoViewIfNeeded();
      await expect(control).toHaveCSS("opacity", "0");
      const codeAtRest = await code.boundingBox();
      await code.hover();
      await expect(control).toHaveCSS("opacity", "1");
      expect(await code.boundingBox()).toEqual(codeAtRest);
      expect(await readCharactersUnderControl(code, control)).toBe("");
    });

    await test.step("a phone-sized layout keeps the code clear of the pinned control", async () => {
      await page.mouse.move(0, 0);
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(control).toHaveCSS("opacity", "1");
      expect(await readCharactersUnderControl(code, control)).toBe("");
    });
  } finally {
    await agent.cleanup();
  }
});

test("copying a selection across an assistant image keeps its Markdown source and alt text", async ({
  context,
  page,
}) => {
  const image =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "assistant-selection-copy-image-",
    title: "Assistant selection copy image",
    initialPrompt: "Render the image fixture.",
    featureValues: {
      mockAssistantResponse: [
        "Before the image.",
        "",
        `![chart](${image})`,
        "",
        "After the image.",
      ].join("\n"),
    },
  });

  try {
    await allowRichClipboard(context);
    await agent.client.waitForAgentUpsert(
      agent.agentId,
      (snapshot) => snapshot.status === "idle",
      30_000,
    );
    await openAgentRoute(page, agent);
    await expect(assistantMessageBlocks(page).locator("img")).toHaveCount(1);

    await selectAssistantTextRange(page, "Before the image.", "After the image.");
    await copySelection(page);

    expect((await readRichClipboard(page)).plainText).toBe(
      `Before the image.\n\n![chart](${image})\n\nAfter the image.`,
    );

    await selectAssistantImage(page);
    await copySelection(page);

    expect((await readRichClipboard(page)).plainText).toBe(`![chart](${image})`);

    await dragFromBelowImageTo(page, "After the");
    await copySelection(page);

    expect((await readRichClipboard(page)).plainText).toBe("After the");
  } finally {
    await agent.cleanup();
  }
});

test.describe("on a touch-capable desktop browser", () => {
  // A touch screen registers the navigation pan's pointer listeners over the whole workspace.
  // The pan accepts touch only, and a mouse drag must still extend the browser's selection.
  test.use({ hasTouch: true });

  test("a mouse drag selects across assistant list, quote, and code blocks", async ({ page }) => {
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "assistant-selection-drag-",
      title: "Assistant selection drag",
      initialPrompt: "Render structured text.",
      featureValues: {
        mockAssistantResponse: [
          "First paragraph.",
          "",
          "- List item.",
          "",
          "> Quote text.",
          "",
          "```ts",
          "const answer = 1;",
          "```",
          "",
          "Third paragraph.",
        ].join("\n"),
      },
    });

    try {
      await agent.client.waitForAgentUpsert(
        agent.agentId,
        (snapshot) => snapshot.status === "idle",
        30_000,
      );
      await openAgentRoute(page, agent);
      const blocks = assistantMessageBlocks(page);
      const first = await blocks.getByText("First paragraph.").boundingBox();
      const third = await blocks.getByText("Third paragraph.").boundingBox();
      if (!first || !third) {
        throw new Error("Expected rendered paragraphs");
      }

      await page.mouse.move(first.x + 1, first.y + first.height / 2);
      await page.mouse.down();
      await page.mouse.move(third.x + third.width - 1, third.y + third.height / 2, { steps: 20 });
      await page.mouse.up();

      const selected = await page.evaluate(() => window.getSelection()?.toString() ?? "");
      expect(selected).toContain("First paragraph.");
      expect(selected).toContain("List item.");
      expect(selected).toContain("Quote text.");
      expect(selected).toContain("const answer = 1;");
      expect(selected).toContain("Third paragraph.");
    } finally {
      await agent.cleanup();
    }
  });
});

test("Shift-drag auto-copies visible prose, links and code without Markdown", async ({
  context,
  page,
}) => {
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "shift-selection-copy-",
    title: "Shift selection copy",
    initialPrompt: "Render the clipboard fixture.",
    featureValues: {
      mockAssistantResponse:
        "Before **bold** [docs](https://example.com) after.\n\n```typescript\nconst answer = 1;\n  return answer;\n```",
    },
  });
  try {
    await allowRichClipboard(context);
    await agent.client.waitForAgentUpsert(
      agent.agentId,
      (snapshot) => snapshot.status === "idle",
      30_000,
    );
    await openAgentRoute(page, agent);
    const message = assistantMessageBlocks(page);
    const url = page.url();
    await shiftDragText(page, message, { start: "Before", end: "after." });
    await expect.poll(() => readPlainClipboard(page)).toBe("Before bold docs after.");
    expect(page.url()).toBe(url);
    await expect
      .poll(() => page.evaluate(() => window.getSelection()?.toString()))
      .toBe("Before bold docs after.");
    await shiftDragText(page, message, {
      start: "const answer = 1;",
      end: "return answer;",
      releaseShiftDuringDrag: true,
    });
    await expect.poll(() => readPlainClipboard(page)).toBe("const answer = 1;\n  return answer;");

    await page.evaluate(() => {
      Object.defineProperty(navigator.clipboard, "writeText", {
        configurable: true,
        value: () => Promise.reject(new DOMException("Denied", "NotAllowedError")),
      });
    });
    await shiftDragText(page, message, { start: "Before", end: "after." });
    await expect(page.getByText("Copy failed", { exact: true })).toBeVisible();
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(
      "Before bold docs after.",
    );
    // Failure must leave a usable selection for a normal keyboard copy.
    await copySelection(page);
    await expect
      .poll(() => readPlainClipboard(page))
      .toBe("Before **bold** [docs](https://example.com) after.");
  } finally {
    await agent.cleanup();
  }
});
