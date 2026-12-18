import { act, useCallback, useState, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { cdp, userEvent } from "vitest/browser";
import { afterEach, describe, expect, it } from "vitest";
import {
  MarkdownEditor,
  type MarkdownBlockCorner,
  type MarkdownCodeSpan,
  type MarkdownEditorAppearance,
  type MarkdownImage,
  type MarkdownLineSeparator,
  type MarkdownEditorProps,
  type MarkdownReadOnlyReason,
  type MarkdownTextAppearance,
} from "@/rich-text";
import { MAX_EDITABLE_MARKDOWN_LENGTH } from "./eligibility";
import { MARKDOWN_LINK_DESTINATION_ATTRIBUTE } from "./types";

// The web Markdown editor, mounted with a caller that keeps the text, as the file panel does.

function setActEnvironment(isActEnvironment: boolean): void {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: isActEnvironment });
}

setActEnvironment(true);

const TEXT = { fontSize: 14, lineHeight: 20, color: "rgb(20, 20, 20)" };

function headingText(fontSize: number): MarkdownTextAppearance {
  return { fontSize, lineHeight: fontSize + 8, color: TEXT.color };
}

const APPEARANCE: MarkdownEditorAppearance = {
  fontFamily: "sans-serif",
  monoFontFamily: "monospace",
  body: TEXT,
  headings: [32, 28, 24, 22, 20, 20].map(headingText),
  blockGap: 12,
  linkColor: "rgb(0, 0, 200)",
  strikethroughColor: "rgb(150, 150, 150)",
  caretColor: "rgb(20, 20, 20)",
  selectionColor: "rgb(180, 210, 255)",
  blockCopyRoom: { top: 0, end: 28 },
  inlineCode: {
    fontScale: 0.9,
    color: "rgb(20, 20, 20)",
    backgroundColor: "rgb(240, 240, 240)",
    borderColor: "transparent",
  },
  codeBlock: { ...TEXT, backgroundColor: "rgb(240, 240, 240)", borderRadius: 8, padding: 12 },
  blockquote: {
    ...TEXT,
    backgroundColor: "rgb(245, 245, 245)",
    borderColor: "rgb(200, 200, 200)",
    borderWidth: 3,
    padding: 12,
    gap: 8,
  },
  list: { indent: 20, itemSpacing: 4 },
  taskList: {
    checkboxSize: 13,
    checkboxRadius: 3,
    checkedColor: "rgb(0, 0, 200)",
    checkedTextColor: "rgb(150, 150, 150)",
  },
  table: {
    borderColor: "rgb(200, 200, 200)",
    borderWidth: 1,
    borderRadius: 6,
    cellPaddingVertical: 8,
    cellPaddingHorizontal: 12,
    headerBackgroundColor: "rgb(235, 235, 235)",
    headerColor: "rgb(20, 20, 20)",
    evenRowBackgroundColor: "rgb(250, 250, 250)",
    oddRowBackgroundColor: "rgb(245, 245, 245)",
  },
  thematicBreak: { color: "rgb(200, 200, 200)", height: 1 },
};

const CODE_COLOR = "rgb(200, 0, 0)";

const PLACEHOLDER = <div data-placeholder="" />;
const FALLBACK = <div data-fallback="" />;

function renderImage(image: MarkdownImage): ReactElement {
  return <img data-image={image.src} data-inline={String(image.inline)} alt={image.alt} />;
}

/** Colors the first five characters of every code block. */
function highlightCode(code: string): MarkdownCodeSpan[] {
  return [{ from: 0, to: Math.min(code.length, 5), color: CODE_COLOR }];
}

// Placed as the app places its control: against the block, over its corner.
const CORNER_STYLE = { position: "absolute", top: 0, right: 0 } as const;

/** Records what the block shows when pressed, as a copy control reads it. */
function CornerControl({
  corner,
  copies,
}: {
  corner: MarkdownBlockCorner;
  copies: string[];
}): ReactElement {
  const copy = useCallback(() => {
    copies.push(corner.content()?.textContent ?? "");
  }, [copies, corner]);
  return (
    <button
      type="button"
      style={CORNER_STYLE}
      data-corner={corner.kind}
      data-hovered={String(corner.hovered)}
      onClick={copy}
    >
      Copy
    </button>
  );
}

interface Caller {
  /** The text the caller holds. */
  text(): string;
  changes: string[];
  saves: number;
  reasons: (MarkdownReadOnlyReason | null)[];
  links: string[];
  /** Links whose menu the caller was asked for. */
  menus: string[];
  /** What the caller's corner controls read from their blocks. */
  copies: string[];
  /** The caller's text changes from outside the editor, as a reload from disk does. */
  replace(value: string): void;
  editor(): HTMLElement;
}

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function openEditor(
  initial: string,
  { lineSeparator = "\n" }: { lineSeparator?: MarkdownLineSeparator } = {},
): Promise<Caller> {
  let text = initial;
  let setValue: (value: string) => void = () => {};
  const caller: Caller = {
    text: () => text,
    changes: [],
    saves: 0,
    reasons: [],
    links: [],
    menus: [],
    copies: [],
    replace: (value) => act(() => setValue(value)),
    editor: () => {
      const editor = container.querySelector<HTMLElement>('[data-testid="markdown"]');
      if (!editor) throw new Error("The editor is not shown");
      return editor;
    },
  };

  const callbacks: Pick<
    MarkdownEditorProps,
    | "onChange"
    | "onSave"
    | "onReadOnlyChange"
    | "linkAttributes"
    | "onOpenLink"
    | "onLinkContextMenu"
    | "renderBlockCorner"
  > = {
    onChange: (next) => {
      caller.changes.push(next);
      setValue(next);
    },
    onSave: () => {
      caller.saves += 1;
    },
    onReadOnlyChange: (reason) => caller.reasons.push(reason),
    // The caller lets the browser follow web links only.
    linkAttributes: (destination) => {
      const attributes: Record<string, string> = {};
      if (destination.startsWith("https:")) attributes.href = destination;
      return attributes;
    },
    onOpenLink: (href) => caller.links.push(href),
    // The caller has a menu for file links only.
    onLinkContextMenu: (href) => {
      caller.menus.push(href);
      return href.startsWith("file:");
    },
    renderBlockCorner: (corner) => <CornerControl corner={corner} copies={caller.copies} />,
  };

  function Panel(): ReactElement {
    const [value, setState] = useState(initial);
    setValue = (next) => {
      text = next;
      setState(next);
    };
    return (
      <MarkdownEditor
        value={value}
        lineSeparator={lineSeparator}
        {...callbacks}
        placeholder={PLACEHOLDER}
        fallback={FALLBACK}
        renderImage={renderImage}
        highlightCode={highlightCode}
        appearance={APPEARANCE}
        testID="markdown"
      />
    );
  }

  const container = document.body.appendChild(document.createElement("div"));
  container.style.width = "600px";
  const root = createRoot(container);
  cleanups.push(() => {
    act(() => root.unmount());
    container.remove();
  });
  // The editor suspends while the engine's code loads. `act()` holds back React's retry until the
  // test settles, so the mount runs on React's own scheduler, as the app does.
  setActEnvironment(false);
  root.render(<Panel />);
  await expect
    .poll(() => container.querySelector("[data-testid=markdown], [data-fallback]"), {
      timeout: 10_000,
    })
    .not.toBeNull();
  setActEnvironment(true);
  return caller;
}

function blockWithText(caller: Caller, text: string): HTMLElement {
  const block = Array.from(caller.editor().querySelectorAll<HTMLElement>("p, h1, h2, li, td")).find(
    (element) => element.textContent === text,
  );
  if (!block) throw new Error(`No block shows ${text}`);
  return block;
}

interface DrawnLink {
  href: string | null;
  destination: string | null;
}

function linksIn(container: Element): DrawnLink[] {
  return Array.from(container.querySelectorAll("a"), (link) => ({
    href: link.getAttribute("href"),
    destination: link.getAttribute(MARKDOWN_LINK_DESTINATION_ATTRIBUTE),
  }));
}

/** Puts the caret at the end of the block that shows `text`. */
async function caretAtEndOf(caller: Caller, text: string) {
  await userEvent.click(blockWithText(caller, text));
  await userEvent.keyboard("{End}");
}

describe("MarkdownEditor on the web", () => {
  it("opens an eligible value editable and tells the caller", async () => {
    const caller = await openEditor("# Notes\n\nSome *text*.\n");
    expect(caller.editor().querySelector("h1")?.textContent).toBe("Notes");
    expect(caller.reasons).toEqual([null]);
    expect(caller.changes).toEqual([]);
  });

  it("shows the fallback and the reason for a value it cannot edit safely", async () => {
    const caller = await openEditor("<div>Logo</div>\n\nText\n");
    expect(document.querySelector("[data-fallback]")).not.toBeNull();
    expect(caller.reasons).toEqual(["html"]);
  });

  it("writes a typed word into its own block and keeps the rest byte for byte", async () => {
    const caller = await openEditor(
      "Title\n=====\n\n* one\n* two\n\n_Keep_ __this__.\n\nEdit me\n",
    );
    await caretAtEndOf(caller, "Edit me");
    await userEvent.keyboard(" now");
    expect(caller.text()).toBe("Title\n=====\n\n* one\n* two\n\n_Keep_ __this__.\n\nEdit me now\n");
    expect(caller.changes).toHaveLength(4);
  });

  it("writes with the caller's line separator", async () => {
    const caller = await openEditor("One\r\n\r\nTwo\r\n", { lineSeparator: "\r\n" });
    await caretAtEndOf(caller, "Two");
    await userEvent.keyboard("!");
    expect(caller.text()).toBe("One\r\n\r\nTwo!\r\n");
  });

  it("keeps typed block syntax as text", async () => {
    const caller = await openEditor("Text\n");
    await caretAtEndOf(caller, "Text");
    await userEvent.keyboard("{Enter}# not a heading");
    expect(caller.text()).toBe("Text\n\n\\# not a heading\n");
    expect(caller.editor().querySelector("h1")).toBeNull();
  });

  it("saves on Ctrl+S without changing the text", async () => {
    const caller = await openEditor("Text\n");
    await caretAtEndOf(caller, "Text");
    await userEvent.keyboard("{Control>}s{/Control}");
    expect(caller.saves).toBe(1);
    expect(caller.changes).toEqual([]);
  });

  it("shows an outside value without reporting it, and undo stops at it", async () => {
    const caller = await openEditor("Before\n");
    await caretAtEndOf(caller, "Before");
    await userEvent.keyboard("!");
    caller.replace("Reloaded\n");
    expect(caller.editor().textContent).toBe("Reloaded");

    await caretAtEndOf(caller, "Reloaded");
    await userEvent.keyboard("{Control>}z{/Control}");
    expect(caller.editor().textContent).toBe("Reloaded");
    expect(caller.changes).toEqual(["Before!\n"]);

    await userEvent.keyboard("?");
    expect(caller.text()).toBe("Reloaded?\n");
  });

  it("writes a block's own spelling again when undo brings it back", async () => {
    const caller = await openEditor("_word_ here\n");
    await caretAtEndOf(caller, "word here");
    await userEvent.keyboard("{Control>}a{/Control}{Backspace}");
    await userEvent.keyboard("{Control>}z{/Control}");
    expect(caller.changes.at(-1)).toBe("_word_ here\n");
  });

  it("waits for an open composition before showing an outside value", async () => {
    const caller = await openEditor("Text\n");
    await caretAtEndOf(caller, "Text");
    await cdp().send("Input.imeSetComposition", { text: "か", selectionStart: 1, selectionEnd: 1 });
    caller.replace("Reloaded\n");
    expect(caller.editor().textContent).toContain("か");

    await cdp().send("Input.insertText", { text: "か" });
    await expect.poll(() => caller.editor().textContent).toBe("Reloaded");
    expect(caller.text()).toBe("Reloaded\n");
  });

  it("places the caret on a click in a link and opens it on Ctrl+click", async () => {
    const caller = await openEditor("See [the docs](https://example.com/docs).\n");
    const link = caller.editor().querySelector("a");
    if (!link) throw new Error("No link shown");
    await userEvent.click(link);
    expect(caller.links).toEqual([]);

    await userEvent.click(link, { modifiers: ["Control"] });
    expect(caller.links).toEqual(["https://example.com/docs"]);
  });

  it("opens links to the app's own schemes on Ctrl+click", async () => {
    const caller = await openEditor(
      "[Agent](paseo://agent/abc) and [notes](file:///repo/notes.md).\n",
    );
    for (const link of Array.from(caller.editor().querySelectorAll("a"))) {
      await userEvent.click(link, { modifiers: ["Control"] });
    }
    expect(caller.links).toEqual(["paseo://agent/abc", "file:///repo/notes.md"]);
  });

  it("draws each link with the attributes the caller gives, and names its destination", async () => {
    const caller = await openEditor(
      "[a](paseo://agent/abc) [b](./docs/guide.md) [c](https://example.com) [d](javascript:alert(1))\n",
    );
    expect(linksIn(caller.editor())).toEqual([
      { href: null, destination: "paseo://agent/abc" },
      { href: null, destination: "./docs/guide.md" },
      { href: "https://example.com", destination: "https://example.com" },
      { href: null, destination: "javascript:alert(1)" },
    ]);
  });

  it("copies links as the caller draws them, and pastes them back as the file names them", async () => {
    const caller = await openEditor(
      "[a](paseo://agent/abc) [c](https://example.com) [d](javascript:x)\n",
    );
    await caretAtEndOf(caller, "a c d");
    await userEvent.keyboard("{Control>}a{/Control}");
    const clipboard = new DataTransfer();
    caller
      .editor()
      .dispatchEvent(new ClipboardEvent("copy", { clipboardData: clipboard, bubbles: true }));
    const copied = document.createElement("div");
    copied.innerHTML = clipboard.getData("text/html");
    expect(linksIn(copied)).toEqual([
      { href: null, destination: "paseo://agent/abc" },
      { href: "https://example.com", destination: "https://example.com" },
      { href: null, destination: "javascript:x" },
    ]);

    await caretAtEndOf(caller, "a c d");
    caller
      .editor()
      .dispatchEvent(new ClipboardEvent("paste", { clipboardData: clipboard, bubbles: true }));
    expect(caller.text()).toBe(
      "[a](paseo://agent/abc) [c](https://example.com) [d](javascript:x)\n\n" +
        "[a](paseo://agent/abc) [c](https://example.com) [d](javascript:x)\n",
    );
  });

  it("keeps the browser from following a link with no destination", async () => {
    const caller = await openEditor("See [here]() now.\n");
    const link = caller.editor().querySelector("a");
    if (!link) throw new Error("No link shown");
    const prevented: boolean[] = [];
    caller.editor().addEventListener("click", (event) => prevented.push(event.defaultPrevented));
    await userEvent.click(link);
    await userEvent.click(link, { modifiers: ["Control"] });
    expect(prevented).toEqual([true, true]);
    expect(caller.links).toEqual([]);
  });

  it("asks the caller for a link's menu on a right-click", async () => {
    const caller = await openEditor(
      "[notes](file:///repo/notes.md) and [web](https://example.com).\n",
    );
    const [file, web] = Array.from(caller.editor().querySelectorAll("a"));
    const prevented: boolean[] = [];
    caller
      .editor()
      .addEventListener("contextmenu", (event) => prevented.push(event.defaultPrevented));
    await userEvent.click(file, { button: "right" });
    await userEvent.click(web, { button: "right" });
    expect(caller.menus).toEqual(["file:///repo/notes.md", "https://example.com"]);
    // Where the caller has no menu, the browser's own menu stays.
    expect(prevented).toEqual([true, false]);
  });

  it("puts the caller's corner on code blocks and quotes, outside the text", async () => {
    const caller = await openEditor("```\nconst a = 1;\n```\n\n> Quoted\n");
    const corners = Array.from(caller.editor().querySelectorAll<HTMLElement>("[data-corner]"));
    expect(corners.map((corner) => corner.dataset.corner)).toEqual(["code", "quote"]);

    await userEvent.hover(caller.editor().querySelector("pre") ?? caller.editor());
    expect(corners.map((corner) => corner.dataset.hovered)).toEqual(["true", "false"]);

    for (const corner of corners) await userEvent.click(corner);
    expect(caller.copies).toEqual(["const a = 1;", "Quoted"]);

    await caretAtEndOf(caller, "Quoted");
    await userEvent.keyboard("!");
    expect(caller.text()).toBe("```\nconst a = 1;\n```\n\n> Quoted!\n");
  });

  it("colors code with the caller's highlighter", async () => {
    const caller = await openEditor("```ts\nconst value = 1;\n```\n");
    const colored = Array.from(caller.editor().querySelectorAll<HTMLElement>("pre span[style]"));
    expect(colored.map((span) => [span.textContent, span.style.color])).toEqual([
      ["const", CODE_COLOR],
    ]);
  });

  it("draws images through the caller, inline in text and as a block alone on a line", async () => {
    const caller = await openEditor(
      "Look: ![Logo](./logo.png) here.\n\n![Wide](./wide.png)\n\nIntro\n![Below](./below.png)\n",
    );
    const images = Array.from(caller.editor().querySelectorAll<HTMLElement>("[data-image]"));
    expect(
      images.map((image) => [image.dataset.image, image.dataset.inline, !!image.closest("p")]),
    ).toEqual([
      ["./logo.png", "true", true],
      ["./wide.png", "false", true],
      ["./below.png", "false", true],
    ]);
  });

  it("writes a checked task", async () => {
    const caller = await openEditor("- [ ] todo\n- [ ] later\n");
    const checkbox = caller.editor().querySelector<HTMLInputElement>("input[type=checkbox]");
    if (!checkbox) throw new Error("No checkbox shown");
    await userEvent.click(checkbox);
    expect(caller.text()).toBe("- [x] todo\n- [ ] later\n");
  });

  it("opens a body at the size limit", async () => {
    const section =
      "## Section\n\nA paragraph with **bold**, `code` and [a link](https://example.com).\n\n- one\n- two\n\n";
    const body = section.repeat(Math.floor(MAX_EDITABLE_MARKDOWN_LENGTH / section.length));
    const caller = await openEditor(body);
    expect(caller.reasons).toEqual([null]);
  });
});
