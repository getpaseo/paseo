import { act } from "react";
import { createRoot } from "react-dom/client";
import type { TextStyle } from "react-native";
import { cdp, userEvent } from "vitest/browser";
import { afterEach, describe, expect, it } from "vitest";
import { lightTheme } from "@/styles/theme";
import { createPromptLanguage, PromptText, type PromptLanguage } from "@/rich-text";
import { CORPUS_COMMANDS, PROMPT_CORPUS } from "../internal/fixtures/prompt-corpus";
import type { PromptToken } from "../internal/grammar";
import {
  APPEARANCE,
  cleanUpMountedEditors,
  LINE_HEIGHT,
  mountEditor,
  onCleanup,
} from "./prompt-editor.browser-support";

// A sent prompt and the prompt being typed are two views of one string. Both are held here to the
// same hand-written expectations, so neither can drift from the other.

afterEach(cleanUpMountedEditors);

const PILL = '[data-testid="prompt-token-pill"]';
const PROMPT = createPromptLanguage(CORPUS_COMMANDS);

const TEXT_STYLE: TextStyle = {
  color: APPEARANCE.textColor,
  fontFamily: APPEARANCE.fontFamily,
  fontSize: APPEARANCE.fontSize,
  lineHeight: LINE_HEIGHT,
};

function mountText(source: string, prompt: PromptLanguage = PROMPT, width = 400) {
  const container = document.body.appendChild(document.createElement("div"));
  // As in a bubble: a flex column, which lays the inline text element out as a block.
  Object.assign(container.style, { display: "flex", flexDirection: "column", width: `${width}px` });
  const root = createRoot(container);
  const render = (next: { source: string; prompt: PromptLanguage }) => {
    act(() => {
      root.render(<PromptText testID="prompt-text" style={TEXT_STYLE} {...next} />);
    });
  };
  onCleanup(() => {
    act(() => root.unmount());
    container.remove();
  });
  render({ source, prompt });
  const body = () => {
    const element = container.querySelector<HTMLElement>('[data-testid="prompt-text"]');
    if (!element) throw new Error("PromptText did not render");
    return element;
  };
  return { body, render };
}

function pillsIn(element: HTMLElement): HTMLElement[] {
  return Array.from(element.querySelectorAll<HTMLElement>(PILL));
}

function pillTitles(element: HTMLElement): string[] {
  return pillsIn(element).map((pill) => pill.title);
}

/** `color` as the browser reports a computed color. */
function computed(color: string): string {
  const probe = document.body.appendChild(document.createElement("span"));
  probe.style.color = color;
  const result = getComputedStyle(probe).color;
  probe.remove();
  return result;
}

/** What a user sees and can reach of each pill. */
function shownPills(element: HTMLElement) {
  return pillsIn(element).map((pill) => {
    const style = getComputedStyle(pill);
    return {
      kind: pill.dataset.tokenKind,
      label: pill.textContent,
      title: pill.title,
      source: pill.closest<HTMLElement>("[data-token-source]")?.dataset.tokenSource,
      icon: pill.querySelector("[aria-hidden] svg") !== null,
      color: style.color,
      fill: style.backgroundColor,
      height: pill.getBoundingClientRect().height,
    };
  });
}

function expectedPills(source: string, tokens: readonly PromptToken[]) {
  return tokens.map((token) => ({
    kind: token.kind,
    label: token.label,
    title: token.title,
    source: source.slice(token.start, token.end),
    icon: token.kind === "file",
    color: computed(token.kind === "file" ? "#111111" : lightTheme.colors.accentBright),
    fill: computed("#f4f4f5"),
    // 1 px of air above and below, inside the line.
    height: expect.closeTo(LINE_HEIGHT - 2, 1),
  }));
}

/**
 * The source a rendered body stands for, read from its DOM: the text of each text node, and the
 * run each pill element carries. Copy and find depend on this to map the DOM back to the prompt.
 */
function sourceRuns(body: HTMLElement): Array<{ start: number; source: string; pill: boolean }> {
  let start = 0;
  return Array.from(body.childNodes, (node) => {
    const pill = node instanceof HTMLElement;
    const source = pill ? (node.dataset.tokenSource ?? "") : (node.textContent ?? "");
    const run = { start, source, pill };
    start += source.length;
    return run;
  });
}

describe("PromptText and PromptEditor", () => {
  it.each(PROMPT_CORPUS)("show the same pills: $name", async (example) => {
    const prompt = createPromptLanguage(example.commands ?? CORPUS_COMMANDS);
    const sent = example.sent ?? example.editing;
    const editor = mountEditor({ initialText: example.source, prompt });
    const text = mountText(example.source, prompt);

    await expect
      .poll(() => shownPills(editor.editor()))
      .toEqual(expectedPills(example.source, example.editing));
    expect(shownPills(text.body())).toEqual(expectedPills(example.source, sent));

    const runs = sourceRuns(text.body());
    expect(runs.map((run) => run.source).join("")).toBe(example.source);
    expect(runs.filter((run) => run.pill).map((run) => run.start)).toEqual(
      sent.map((token) => token.start),
    );
  });

  it("differ only where the end of a sent message completes a name", async () => {
    const source = '@"a.ts" /compact';
    const editor = mountEditor({ initialText: '@"a.ts" go /review', prompt: PROMPT });
    const bare = mountEditor({ initialText: "/compact", prompt: PROMPT });

    await expect.poll(() => pillTitles(editor.editor())).toEqual(["a.ts"]);
    expect(pillsIn(bare.editor())).toEqual([]);
    expect(pillTitles(mountText("/compact").body())).toEqual(["/compact"]);
    expect(pillTitles(mountText(source).body())).toEqual(["a.ts"]);
  });

  it("put each pill in the same place as lines wrap", async () => {
    // Where a line breaks at a space, the editor wraps the space and a message lets it hang, so
    // these lines break before a pill that follows no space of its own on the new line.
    const source =
      'Read @"docs/release notes.md" then\n/review it and @"docs/another long file name.ts"@"b.ts"';
    const editor = mountEditor({ initialText: source, prompt: PROMPT }, { width: "220px" });
    const text = mountText(source, PROMPT, 220);

    const boxes = (element: HTMLElement) => {
      const origin = element.getBoundingClientRect();
      return pillsIn(element).map((pill) => {
        const box = pill.getBoundingClientRect();
        return {
          top: Math.round(box.top - origin.top),
          left: Math.round(box.left - origin.left),
          width: Math.round(box.width),
        };
      });
    };

    await expect.poll(() => pillsIn(editor.editor())).toHaveLength(4);
    expect(boxes(text.body())).toEqual(boxes(editor.editor()));
    expect(new Set(boxes(text.body()).map((box) => box.top)).size).toBeGreaterThan(2);
  });

  it("sit on the text baseline without making their line taller", () => {
    const body = mountText('Read @"a.ts" now').body();
    const plain = mountText("Read a.ts now").body();

    const topOfText = (node: Node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return range.getBoundingClientRect().top;
    };
    const label = pillsIn(body)[0].lastElementChild!;

    // Two runs in one font have the same top exactly when they share a baseline.
    expect(topOfText(label)).toBeCloseTo(topOfText(body.firstChild!), 0);
    expect(body.getBoundingClientRect().height).toBe(plain.getBoundingClientRect().height);
  });

  it("cut a long file name off with an ellipsis inside the line", async () => {
    const source = '@"docs/an-extremely-long-file-name-that-cannot-fit-in-a-narrow-bubble.ts"';
    const editor = mountEditor({ initialText: source, prompt: PROMPT }, { width: "160px" });
    const text = mountText(source, PROMPT, 160);
    await expect.poll(() => pillsIn(editor.editor())).toHaveLength(1);

    // The editor's first line is its first paragraph; the editor itself has a minimum height.
    for (const element of [editor.editor().firstElementChild as HTMLElement, text.body()]) {
      const [pill] = pillsIn(element);
      const label = pill.lastElementChild as HTMLElement;
      expect(pill.getBoundingClientRect().width).toBeLessThanOrEqual(160);
      expect(label.scrollWidth).toBeGreaterThan(label.clientWidth);
      expect(getComputedStyle(label).textOverflow).toBe("ellipsis");
      expect(element.getBoundingClientRect().height).toBe(LINE_HEIGHT);
    }
  });
});

interface AccessibleNode {
  nodeId: string;
  childIds?: string[];
  ignored: boolean;
  role?: { value: string };
  name?: { value: string };
}

/** The two DevTools calls that read the accessibility tree of the frame the test runs in. */
interface DevToolsSession {
  send(method: "Page.getFrameTree"): Promise<{
    frameTree: { childFrames: Array<{ frame: { id: string } }> };
  }>;
  send(
    method: "Accessibility.getFullAXTree",
    params: { frameId: string },
  ): Promise<{ nodes: AccessibleNode[] }>;
}

/** What assistive technology reads of the test page, in reading order: each role and name. */
async function accessibilityReading(): Promise<string[]> {
  const session = cdp() as unknown as DevToolsSession;
  const { frameTree } = await session.send("Page.getFrameTree");
  const { nodes } = await session.send("Accessibility.getFullAXTree", {
    frameId: frameTree.childFrames[0].frame.id,
  });
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const read: string[] = [];
  const visit = (node: AccessibleNode) => {
    const role = node.role?.value;
    const name = node.name?.value;
    if (!node.ignored && name && role !== "RootWebArea") read.push(`${role}:${name}`);
    // What an image holds is presentational: its name stands for all of it.
    if (role === "image") return;
    for (const id of node.childIds ?? []) {
      const child = byId.get(id);
      if (child && child.role?.value !== "InlineTextBox") visit(child);
    }
  };
  visit(nodes[0]);
  return read;
}

describe("PromptText", () => {
  it("reads an abbreviated path in full, and offers nothing to focus or press", async () => {
    const body = mountText('Read @"docs/release notes.md" then /review it').body();

    // A pill that shows all it stands for is read as the text it is.
    expect(await accessibilityReading()).toEqual([
      "StaticText:Read ",
      "image:docs/release notes.md",
      "StaticText: then ",
      "StaticText:/review",
      "StaticText: it",
    ]);
    expect(pillTitles(body)).toEqual(["docs/release notes.md", "/review"]);
    expect(
      body.querySelectorAll("a, button, input, textarea, [tabindex], [contenteditable]"),
    ).toHaveLength(0);
  });

  it("lets a drag select straight across its pills", async () => {
    const source = 'Read @"docs/release notes.md" then /review it';
    const body = mountText(source).body();
    const { width } = body.getBoundingClientRect();

    await userEvent.dragAndDrop(body, body, {
      sourcePosition: { x: 1, y: LINE_HEIGHT / 2 },
      targetPosition: { x: width - 1, y: LINE_HEIGHT / 2 },
    });

    // The pill's label is laid out as a flex item, which the browser reads as its own line.
    const selected = window.getSelection()?.toString().replaceAll("\n", "");
    expect(selected).toBe("Read release notes.md then /review it");
  });

  it("is one plain text node when the prompt holds no token", () => {
    const source = "git diff --stat src/a_b.ts\r\n**bold** <b>x</b> 😀";

    const body = mountText(source).body();

    expect(body.childNodes).toHaveLength(1);
    expect(body.firstChild).toBeInstanceOf(Text);
    expect(body.textContent).toBe(source);
  });

  it("marks its body as selectable message text in the caller's style", () => {
    const body = mountText("hello").body();
    const style = getComputedStyle(body);

    expect(body.dataset.messageText).toBe("true");
    expect(style.userSelect).toBe("text");
    expect(style.lineHeight).toBe(`${LINE_HEIGHT}px`);
    expect(style.color).toBe(computed("#111111"));
  });

  it("reads the prompt again when the source or the language changes", () => {
    const filesOnly = createPromptLanguage({ atStart: [], inline: [] });
    const text = mountText("/review this", filesOnly);
    const titles = () => pillTitles(text.body());
    expect(titles()).toEqual([]);

    text.render({ source: "/review this", prompt: PROMPT });
    expect(titles()).toEqual(["/review"]);

    text.render({ source: 'open @"b.ts"', prompt: PROMPT });
    expect(titles()).toEqual(["b.ts"]);
    expect(text.body().textContent).toBe("open b.ts");
  });

  it("builds no editor for a dense paste, only a few elements for each pill", () => {
    const lines = 400;
    const source = Array.from(
      { length: lines },
      (_, line) => `@"src/module-${line}/file-${line}.ts" /review step ${line}`,
    ).join("\n");

    const body = mountText(source).body();

    expect(pillsIn(body)).toHaveLength(lines * 2);
    expect(document.querySelectorAll(".ProseMirror, [contenteditable]")).toHaveLength(0);
    // Each pill is its own span, a label and at most an icon and its drawing.
    const elements = body.querySelectorAll("*:not(svg *)").length;
    expect(elements).toBeLessThanOrEqual(lines * 2 * 4);
  });
});
