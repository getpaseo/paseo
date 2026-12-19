import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { composerLineHeight } from "@/composer/line-height";
import { createPromptTokenizer } from "@/composer/prompt-tokens";
import { renderPromptToken } from "@/composer/token-pill/index.web";
import { PromptEditor } from "@/rich-text";
import { lightTheme } from "@/styles/theme";

// The composer's pills sit in its text without moving it: a line with a pill is as tall as a line
// without, and the pill's label shares the text's baseline.

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const APPEARANCE = {
  fontFamily: "sans-serif",
  fontSize: lightTheme.fontSize.content,
  lineHeight: composerLineHeight(lightTheme),
  textColor: "#111111",
  placeholderColor: "#888888",
  caretColor: "#111111",
  selectionColor: "#bbddff",
};

function ignore(): void {}

let mounted: { root: Root; container: HTMLElement } | null = null;

afterEach(() => {
  act(() => mounted?.root.unmount());
  mounted?.container.remove();
  mounted = null;
});

/** Mounts a composer-styled editor holding `text`, and returns its text box. */
function mountComposerText(text: string): HTMLElement {
  const container = document.createElement("div");
  container.style.width = "480px";
  document.body.append(container);
  const root = createRoot(container);
  mounted = { root, container };
  act(() =>
    root.render(
      <PromptEditor
        initialText={text}
        resetKey="pills"
        accessibilityLabel="Message"
        placeholder=""
        editable
        autoFocus={false}
        minHeight={24}
        maxHeight={400}
        fullscreen={false}
        trailingInset={0}
        reserveEnter
        appearance={APPEARANCE}
        tokenize={TOKENIZE}
        renderToken={renderPromptToken}
        onChangeText={ignore}
        onSelectionChange={ignore}
        onFocus={ignore}
        onBlur={ignore}
      />,
    ),
  );
  const editor = container.querySelector<HTMLElement>("[data-prompt-editor]");
  if (!editor) throw new Error("expected the editor's text box");
  return editor;
}

const TOKENIZE = createPromptTokenizer({
  atStart: [
    { name: "compact", kind: "command" },
    { name: "review", kind: "skill" },
  ],
  inline: [{ name: "review", kind: "skill" }],
});

/** Each line's height, and the top of each run of text in it, relative to the line. */
function measureLines(editor: HTMLElement) {
  return Array.from(editor.children, (line) => {
    const lineTop = line.getBoundingClientRect().top;
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    const glyphTops: number[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent?.trim()) continue;
      const range = document.createRange();
      range.setStart(node, 0);
      range.setEnd(node, 1);
      glyphTops.push(range.getBoundingClientRect().top - lineTop);
    }
    return { height: line.getBoundingClientRect().height, glyphTops };
  });
}

describe("composer pills", () => {
  it("keep a line as tall as a plain line, with their labels on its baseline", async () => {
    const editor = mountComposerText('/compact @"src/app.ts" then /review\nplain text');
    await expect
      .poll(() => editor.querySelectorAll("[data-testid=composer-token-pill]").length)
      .toBe(3);

    const [pillLine, plainLine] = measureLines(editor);
    expect(pillLine.height).toBe(plainLine.height);
    expect(pillLine.glyphTops.length).toBeGreaterThan(3);
    for (const top of pillLine.glyphTops) {
      expect(top).toBeCloseTo(plainLine.glyphTops[0], 1);
    }
  });
});
