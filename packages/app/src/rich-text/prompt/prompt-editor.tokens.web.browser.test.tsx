import { act } from "react";
import { userEvent } from "vitest/browser";
import { afterEach, describe, expect, it } from "vitest";
import { lightTheme } from "@/styles/theme";
import { createPromptLanguage, formatFileMention } from "../internal/prompt-text";
import {
  APPEARANCE,
  LINE_HEIGHT,
  cleanUpMountedEditors,
  commitComposition,
  cancelComposition,
  composeText,
  focusEditor,
  type MountedEditor,
  mountEditor,
  pasteInto,
  UNDO,
  REDO,
  SELECT_ALL,
} from "./prompt-editor.browser-support";

// Pills on the web: tokens in the prompt string show as pills, read back as their exact source
// text, and behave as one character under the keyboard, the clipboard and undo.

afterEach(cleanUpMountedEditors);

const PROMPT = createPromptLanguage({
  atStart: [
    { name: "compact", kind: "command" },
    { name: "review", kind: "skill" },
  ],
  inline: [{ name: "review", kind: "skill" }],
});
const FILES_ONLY = createPromptLanguage({ atStart: [], inline: [] });

const PILL = '[data-testid="composer-token-pill"]';

function mountWithPills(initialText = "", prompt = PROMPT): MountedEditor {
  return mountEditor({ initialText, prompt, onPaste: (paste) => paste.text });
}

function pillElements(mounted: MountedEditor): HTMLElement[] {
  return Array.from(mounted.editor().querySelectorAll<HTMLElement>(PILL));
}

/** Each pill as its kind and label, in document order. */
function pills(mounted: MountedEditor): string[] {
  return pillElements(mounted).map((pill) => `${pill.dataset.tokenKind}:${pill.textContent}`);
}

/** A selected pill is outlined. */
function selectedPills(mounted: MountedEditor): string[] {
  return pillElements(mounted)
    .filter((pill) => getComputedStyle(pill).outlineStyle === "solid")
    .map((pill) => pill.textContent ?? "");
}

/** Pills render a moment after the text that makes them. */
async function expectPills(mounted: MountedEditor, expected: string[]) {
  await expect.poll(() => pills(mounted)).toEqual(expected);
}

async function expectSelectedPills(mounted: MountedEditor, expected: string[]) {
  await expect.poll(() => selectedPills(mounted)).toEqual(expected);
}

async function expectText(mounted: MountedEditor, text: string) {
  await expect.poll(() => mounted.handle().getText()).toBe(text);
}

function caret(mounted: MountedEditor) {
  return mounted.handle().getSnapshot().selection;
}

function at(offset: number) {
  return { start: offset, end: offset };
}

/**
 * What a browser sends for an undo. The shortcut itself would reach the browser's own undo of the
 * cancelled composition, which is not the history under test.
 */
function undoAsBrowser(editor: HTMLElement) {
  act(() => {
    editor.dispatchEvent(
      new InputEvent("beforeinput", { inputType: "historyUndo", bubbles: true, cancelable: true }),
    );
  });
}

function clipboardEvent(element: HTMLElement, type: "copy" | "cut") {
  const event = new ClipboardEvent(type, {
    clipboardData: new DataTransfer(),
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    element.dispatchEvent(event);
  });
  return event;
}

describe("PromptEditor pills", () => {
  it("keeps file pills and Markdown selection offsets inside rendered headings and lists", async () => {
    const text = '# Read @"docs/read me.md"\n\n- **你好**';
    const mounted = mountEditor({
      initialText: text,
      prompt: PROMPT,
      renderMarkdown: true,
    });
    await expectPills(mounted, ["file:read me.md"]);
    expect(mounted.editor().querySelector(`h1 ${PILL}`)?.textContent).toBe("read me.md");
    expect(mounted.editor().querySelector("li strong")?.textContent).toBe("你好");
    expect(mounted.handle().getText()).toBe(text);
    const start = text.indexOf("你好");
    await focusEditor(mounted);
    mounted.handle().setSelection({ start, end: start + 2 });
    expect(window.getSelection()?.toString()).toBe("你好");
    await composeText("世界");
    await commitComposition("世界");
    await expectText(mounted, text.replace("你好", "世界"));
    await expectPills(mounted, ["file:read me.md"]);
  });

  it("leaves file references literal inside a rendered code block", async () => {
    const text = '```\n@"README.md"\n```';
    const mounted = mountEditor({
      initialText: text,
      prompt: PROMPT,
      renderMarkdown: true,
    });
    await expectText(mounted, text);
    expect(mounted.editor().querySelector("pre")?.textContent).toBe('@"README.md"');
    expect(pills(mounted)).toEqual([]);
  });

  it("preserves the formatting of a file pill at a mark boundary", async () => {
    const text = 'read **@"a.ts"** and [@"b.ts"](https://example.com)';
    const mounted = mountEditor({
      initialText: text,
      prompt: PROMPT,
      renderMarkdown: true,
    });
    await expectPills(mounted, ["file:a.ts", "file:b.ts"]);
    expect(mounted.editor().querySelector(`strong ${PILL}`)?.textContent).toBe("a.ts");
    expect(mounted.editor().querySelector(`a ${PILL}`)?.textContent).toBe("b.ts");
    expect(mounted.handle().getText()).toBe(text);
  });

  it("preserves quote and backslash escapes in file pills inside rendered Markdown", async () => {
    const path = 'say "hi"\\file.txt';
    const mention = formatFileMention(path);
    const source = `**Read ${mention}**`;
    const mounted = mountEditor({
      initialText: source,
      prompt: PROMPT,
      renderMarkdown: true,
    });
    await expectPills(mounted, [`file:${path}`]);
    expect(mounted.handle().getText()).toBe(source);
    mounted.render({ documentKey: "reload", initialText: source });
    await expectPills(mounted, [`file:${path}`]);
    expect(mounted.handle().getText()).toBe(source);
  });

  it("preserves adjacent file pills and literal private-use characters in rendered Markdown", async () => {
    const source = '\ue000 **@"a.ts"@"b.ts"**';
    const mounted = mountEditor({
      initialText: source,
      prompt: PROMPT,
      renderMarkdown: true,
    });
    await expectPills(mounted, ["file:a.ts", "file:b.ts"]);
    expect(mounted.handle().getText()).toBe(source);
  });
  it("shows the tokens of a restored draft as pills and reads it back unchanged", async () => {
    const draft = '/compact keep @"src/app.ts"\n/review @"docs/read me.md" mail me@"x.y"';
    const mounted = mountWithPills(draft);

    await expectPills(mounted, [
      "command:/compact",
      "file:app.ts",
      "skill:/review",
      "file:read me.md",
    ]);
    expect(mounted.handle().getText()).toBe(draft);
  });

  it("keeps paths with spaces, quotes and backslashes exactly", async () => {
    const paths = ["my notes/a b.md", 'say "hi".txt', "win\\dir\\file.ts"];
    const draft = paths.map(formatFileMention).join(" ");
    const mounted = mountWithPills(draft);

    await expectPills(mounted, ["file:a b.md", 'file:say "hi".txt', "file:win\\dir\\file.ts"]);
    expect(mounted.handle().getText()).toBe(draft);
    const titles = Array.from(
      mounted.editor().querySelectorAll<HTMLElement>(PILL),
      (pill) => pill.title,
    );
    expect(titles).toEqual(paths);
  });

  it("leaves unknown names, commands after the start and emails as text", async () => {
    const mounted = mountWithPills('/unknown x then /compact and a@"b.ts"');

    await expectPills(mounted, []);
  });

  it("makes a pill from typing that completes a token", async () => {
    const mounted = mountWithPills();
    await focusEditor(mounted);

    await userEvent.keyboard('/review @"a.ts');
    await expectPills(mounted, ["skill:/review"]);
    await userEvent.keyboard('"');

    await expectPills(mounted, ["skill:/review", "file:a.ts"]);
    await expectText(mounted, '/review @"a.ts"');
    expect(mounted.recorded.changes.at(-1)).toBe('/review @"a.ts"');
    expect(caret(mounted)).toEqual(at(15));
  });

  it("puts pills at the start and end of lines and next to each other", async () => {
    const mounted = mountWithPills('@"a.ts" @"b.ts"\nx @"c.ts"');
    await focusEditor(mounted);

    await expectPills(mounted, ["file:a.ts", "file:b.ts", "file:c.ts"]);
    mounted.handle().setSelection(at(0));
    await userEvent.keyboard("{ArrowRight}");
    expect(caret(mounted)).toEqual(at(7));
    mounted.handle().setSelection(at(25));
    await userEvent.keyboard("{ArrowLeft}");
    expect(caret(mounted)).toEqual(at(18));
  });
});

describe("PromptEditor pills under the keyboard", () => {
  it("removes one pill per Backspace and per Delete", async () => {
    const mounted = mountWithPills('@"a.ts" @"b.ts" @"c.ts"');
    await focusEditor(mounted);

    mounted.handle().setSelection(at(15));
    await userEvent.keyboard("{Backspace}");
    await expectText(mounted, '@"a.ts"  @"c.ts"');
    expect(caret(mounted)).toEqual(at(8));

    await userEvent.keyboard("{Delete}{Delete}");
    await expectText(mounted, '@"a.ts" ');
    await expectPills(mounted, ["file:a.ts"]);

    await userEvent.keyboard("{Backspace}{Backspace}");
    await expectText(mounted, "");
    expect(mounted.recorded.changes.at(-1)).toBe("");
  });

  it("steps over a pill in one arrow press each way", async () => {
    const mounted = mountWithPills('see @"a.ts" now');
    await focusEditor(mounted);
    mounted.handle().setSelection(at(4));

    await userEvent.keyboard("{ArrowRight}");
    expect(caret(mounted)).toEqual(at(11));
    await userEvent.keyboard("{ArrowLeft}");
    expect(caret(mounted)).toEqual(at(4));
  });

  it("steps over a pill in one arrow press in right-to-left text", async () => {
    const mounted = mountWithPills('שלום @"a.ts" עולם');
    await focusEditor(mounted);
    mounted.handle().setSelection(at(5));

    // In right-to-left text the left arrow moves forward through the text.
    await userEvent.keyboard("{ArrowLeft}");
    expect(caret(mounted)).toEqual(at(12));
    await userEvent.keyboard("{ArrowRight}");
    expect(caret(mounted)).toEqual(at(5));
  });

  it("selects across pills with Shift and the arrows, and shows them selected", async () => {
    const mounted = mountWithPills('a @"b.ts" @"c.ts" d');
    await focusEditor(mounted);
    mounted.handle().setSelection(at(2));

    await userEvent.keyboard("{Shift>}{ArrowRight}{ArrowRight}{ArrowRight}{/Shift}");

    expect(caret(mounted)).toEqual({ start: 2, end: 17 });
    await expectSelectedPills(mounted, ["b.ts", "c.ts"]);
    await userEvent.keyboard("{ArrowRight}");
    await expectSelectedPills(mounted, []);
  });

  it("selects every pill with Select All", async () => {
    const text = '/compact @"b.ts" x';
    const mounted = mountWithPills(text);
    await focusEditor(mounted);

    await userEvent.keyboard(SELECT_ALL);

    expect(caret(mounted)).toEqual({ start: 0, end: text.length });
    await expectSelectedPills(mounted, ["/compact", "b.ts"]);
  });

  it("replaces a selection holding pills with typed text", async () => {
    const mounted = mountWithPills('keep @"a.ts" @"b.ts" end');
    await focusEditor(mounted);
    mounted.handle().setSelection({ start: 5, end: 20 });

    await userEvent.keyboard("X");

    await expectText(mounted, "keep X end");
    await expectPills(mounted, []);
    expect(caret(mounted)).toEqual(at(6));
  });

  it("replaces a selection holding pills with composed text", async () => {
    const mounted = mountWithPills('keep @"a.ts" @"b.ts" end');
    await focusEditor(mounted);
    mounted.handle().setSelection({ start: 5, end: 20 });

    await composeText("世");
    await commitComposition("世界");

    await expectText(mounted, "keep 世界 end");
    await expectPills(mounted, []);
    expect(mounted.recorded.changes.at(-1)).toBe("keep 世界 end");
  });

  it("undoes a composition that replaced a selection holding pills in one step", async () => {
    const draft = 'keep @"a.ts" @"b.ts" end';
    const mounted = mountWithPills(draft);
    await focusEditor(mounted);
    mounted.handle().setSelection({ start: 5, end: 20 });

    await composeText("世");
    await commitComposition("世界");
    // The composition settles into history before the caller hears of its result.
    await expect.poll(() => mounted.recorded.changes.at(-1)).toBe("keep 世界 end");
    expect(mounted.recorded.changes).not.toContain(draft);
    undoAsBrowser(mounted.editor());

    await expectText(mounted, draft);
    await expectPills(mounted, ["file:a.ts", "file:b.ts"]);
  });

  it("keeps an edit the caller made during a composition over pills undoable", async () => {
    const draft = 'keep @"a.ts" @"b.ts" end';
    const mounted = mountWithPills(draft);
    await focusEditor(mounted);
    mounted.handle().setSelection({ start: 5, end: 20 });

    await composeText("世");
    mounted.handle().replaceText("fresh");
    await commitComposition("世界");
    await expectText(mounted, "fresh");
    undoAsBrowser(mounted.editor());

    await expectText(mounted, "keep 世界 end");
  });

  it("keeps a selection holding pills when its composition is cancelled", async () => {
    const mounted = mountWithPills('keep @"a.ts" @"b.ts" end');
    await focusEditor(mounted);
    mounted.handle().setSelection({ start: 5, end: 20 });

    await composeText("世");
    await cancelComposition();

    await expectText(mounted, 'keep @"a.ts" @"b.ts" end');
    await expectPills(mounted, ["file:a.ts", "file:b.ts"]);
    expect(caret(mounted)).toEqual({ start: 5, end: 20 });
  });

  it("keeps a cancelled composition's selection when the text around it would join into a token", async () => {
    const draft = '/revie @"a.ts" w x';
    const mounted = mountWithPills(draft);
    await focusEditor(mounted);
    mounted.handle().setSelection({ start: 6, end: 15 });

    await composeText("世");
    await cancelComposition();

    await expectText(mounted, draft);
    await expectPills(mounted, ["file:a.ts"]);
    expect(caret(mounted)).toEqual({ start: 6, end: 15 });
  });

  it("keeps the direction of a cancelled composition's selection", async () => {
    const mounted = mountWithPills('keep @"a.ts" end');
    await focusEditor(mounted);
    mounted.handle().setSelection(at(12));
    await userEvent.keyboard("{Shift>}{ArrowLeft}{/Shift}");
    expect(caret(mounted)).toEqual({ start: 5, end: 12 });

    await composeText("世");
    await cancelComposition();
    await expectPills(mounted, ["file:a.ts"]);
    await userEvent.keyboard("{Shift>}{ArrowLeft}{/Shift}");

    expect(caret(mounted)).toEqual({ start: 4, end: 12 });
  });

  it("undoes the last edit before a cancelled composition, not the composition", async () => {
    const draft = 'keep @"a.ts" @"b.ts" end';
    const mounted = mountWithPills(draft);
    await focusEditor(mounted);
    mounted.handle().setSelection(at(draft.length));
    await userEvent.keyboard("!");
    await expectText(mounted, `${draft}!`);
    mounted.handle().setSelection({ start: 5, end: 20 });

    await composeText("世");
    await cancelComposition();
    await expectText(mounted, `${draft}!`);
    undoAsBrowser(mounted.editor());

    await expectText(mounted, draft);
    await expectPills(mounted, ["file:a.ts", "file:b.ts"]);
  });

  it("makes a pill of a token completed by an IME once the composition commits", async () => {
    const mounted = mountWithPills('@"日本');
    await focusEditor(mounted);

    await composeText("”");
    await commitComposition('"');

    await expectText(mounted, '@"日本"');
    await expectPills(mounted, ["file:日本"]);
  });
});

describe("PromptEditor pills and the caller's offsets", () => {
  it("counts each pill as its source text in selections", async () => {
    const mounted = mountWithPills('a @"b.ts" c');
    await focusEditor(mounted);

    mounted.handle().setSelection(at(9));
    await userEvent.keyboard("!");

    await expectText(mounted, 'a @"b.ts"! c');
    expect(caret(mounted)).toEqual(at(10));
  });

  it("moves a selection edge inside a pill to the nearer edge", async () => {
    const mounted = mountWithPills('a @"long-name.ts" c');
    await focusEditor(mounted);

    mounted.handle().setSelection(at(4));
    expect(caret(mounted)).toEqual(at(2));
    mounted.handle().setSelection(at(15));
    expect(caret(mounted)).toEqual(at(17));
  });

  it("rewrites a pill the caller changes part of", async () => {
    const mounted = mountWithPills('see @"src/a.ts" now');

    mounted.handle().replaceText('see @"src/b.ts" now');

    expect(mounted.handle().getText()).toBe('see @"src/b.ts" now');
    await expectPills(mounted, ["file:b.ts"]);
  });
});

describe("PromptEditor pills on the clipboard", () => {
  it("copies a pill as its source text", async () => {
    const mounted = mountWithPills('see @"my file.ts" now');
    await focusEditor(mounted);
    mounted.handle().setSelection({ start: 4, end: 17 });

    const event = clipboardEvent(mounted.editor(), "copy");

    expect(event.clipboardData?.getData("text/plain")).toBe('@"my file.ts"');
  });

  it("cuts pills as their source text", async () => {
    const mounted = mountWithPills('/compact @"a.ts" x');
    await focusEditor(mounted);
    await userEvent.keyboard(SELECT_ALL);

    const event = clipboardEvent(mounted.editor(), "cut");

    expect(event.clipboardData?.getData("text/plain")).toBe('/compact @"a.ts" x');
    await expectText(mounted, "");
  });

  it("makes pills of pasted tokens in the paste's undo step", async () => {
    const mounted = mountWithPills();
    await focusEditor(mounted);
    await userEvent.keyboard("look ");

    pasteInto(mounted.editor(), { text: '@"a.ts" and @"b c.ts"' });

    await expectText(mounted, 'look @"a.ts" and @"b c.ts"');
    await expectPills(mounted, ["file:a.ts", "file:b c.ts"]);
    await userEvent.keyboard(UNDO);
    await expectText(mounted, "look ");
    await expectPills(mounted, []);
  });
});

describe("PromptEditor pills and undo", () => {
  it("undoes a picked file back to the typed trigger and redoes the pill", async () => {
    const mounted = mountWithPills();
    await focusEditor(mounted);
    await userEvent.keyboard("open @ap");

    mounted.handle().replaceText('open @"src/app.ts" ', at(19));
    await expectPills(mounted, ["file:app.ts"]);

    await userEvent.keyboard(UNDO);
    await expectText(mounted, "open @ap");
    await expectPills(mounted, []);

    await userEvent.keyboard(REDO);
    await expectText(mounted, 'open @"src/app.ts" ');
    await expectPills(mounted, ["file:app.ts"]);
    expect(caret(mounted)).toEqual(at(19));
  });

  it("turns names into pills and back for a new prompt language, without an undo step", async () => {
    const mounted = mountWithPills("", FILES_ONLY);
    await focusEditor(mounted);
    await userEvent.keyboard("/review this");
    await expectPills(mounted, []);

    mounted.render({ prompt: PROMPT });
    await expectPills(mounted, ["skill:/review"]);
    mounted.render({ prompt: FILES_ONLY });
    await expectPills(mounted, []);
    mounted.render({ prompt: PROMPT });
    expect(mounted.handle().getText()).toBe("/review this");

    await userEvent.keyboard(UNDO);
    await expectText(mounted, "");
    expect(mounted.recorded.changes.at(-1)).toBe("");
  });
});

/** `color` as the browser reports a computed color. */
function computed(color: string): string {
  const probe = document.body.appendChild(document.createElement("span"));
  probe.style.color = color;
  const result = getComputedStyle(probe).color;
  probe.remove();
  return result;
}

describe("PromptEditor pill appearance", () => {
  // 1 px of air above and below, inside the line.
  const height = LINE_HEIGHT - 2;

  it("draws a file with its icon, and a command or skill in the accent color without one", async () => {
    const mounted = mountWithPills('/compact @"docs/a.ts" /review ');
    await expectPills(mounted, ["command:/compact", "file:a.ts", "skill:/review"]);

    const appearance = pillElements(mounted).map((pill) => {
      const style = getComputedStyle(pill);
      return {
        title: pill.title,
        icon: pill.querySelector("svg") !== null,
        color: style.color,
        fill: style.backgroundColor,
        height: pill.getBoundingClientRect().height,
        outline: style.outlineStyle,
      };
    });

    const fill = computed("#f4f4f5");
    const accent = computed(lightTheme.colors.accentBright);
    const rest = { fill, height: expect.closeTo(height, 1), outline: "none" };
    expect(appearance).toEqual([
      { ...rest, title: "/compact", icon: false, color: accent },
      { ...rest, title: "docs/a.ts", icon: true, color: computed("#111111") },
      { ...rest, title: "/review", icon: false, color: accent },
    ]);
  });

  it("fits a pill inside the caller's line height, however small", async () => {
    const appearance = { ...APPEARANCE, fontSize: 10, lineHeight: 14 };
    const plain = mountEditor({ initialText: "a\nb\nc", prompt: PROMPT, appearance });
    const mounted = mountEditor({
      initialText: '@"docs/a.ts" \nb\nc',
      prompt: PROMPT,
      appearance,
    });
    await expectPills(mounted, ["file:a.ts"]);

    expect(pillElements(mounted)[0].getBoundingClientRect().height).toBe(12);
    expect(mounted.editor().getBoundingClientRect().height).toBe(
      plain.editor().getBoundingClientRect().height,
    );
  });

  it("outlines a selected pill without changing its size", async () => {
    const mounted = mountWithPills('@"docs/a.ts" ');
    await expectPills(mounted, ["file:a.ts"]);
    const resting = pillElements(mounted)[0].getBoundingClientRect();

    await focusEditor(mounted);
    await userEvent.keyboard(SELECT_ALL);
    await expectSelectedPills(mounted, ["a.ts"]);

    const [pill] = pillElements(mounted);
    const style = getComputedStyle(pill);
    expect(style.outlineWidth).toBe("1px");
    expect(style.outlineOffset).toBe("-1px");
    expect(style.outlineColor).toBe(computed(lightTheme.colors.borderFocus));
    expect(pill.getBoundingClientRect().width).toBe(resting.width);
    expect(pill.getBoundingClientRect().height).toBe(resting.height);
  });
});
