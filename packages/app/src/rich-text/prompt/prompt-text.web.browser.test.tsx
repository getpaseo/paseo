import { act } from "react";
import { createRoot } from "react-dom/client";
import type { TextStyle } from "react-native";
import { UnistylesRuntime } from "react-native-unistyles";
import { cdp, userEvent } from "vitest/browser";
import { afterEach, describe, expect, it } from "vitest";
import { seedClipboard } from "@/assistant-selection-copy/clipboard.browser-support";
import { AssistantSelectionCopySurface } from "@/assistant-selection-copy/surface";
import { buildPluginTheme } from "@/plugins/themes/palette";
import {
  createPromptLanguage,
  promptMatchRanges,
  PromptText,
  selectedPromptPills,
  type PromptLanguage,
} from "@/rich-text";
import { darkPureBlackTheme, darkTheme, lightTheme, type Theme } from "@/styles/theme";
import { computed, expectedTokenColors } from "../internal/fixtures/prompt-colors";
import { CORPUS_COMMANDS, PROMPT_CORPUS } from "../internal/fixtures/prompt-corpus";
import type { PromptToken } from "../internal/grammar";
import {
  APPEARANCE,
  cleanUpMountedEditors,
  LINE_HEIGHT,
  mountEditor,
  onCleanup,
} from "./prompt-editor.browser-support";
import { paintTestColors } from "../../../test-stubs/react-native-unistyles";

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
      outline: style.outlineStyle,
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
    ...expectedTokenColors(token.kind),
    // 1 px of air above and below, inside the line.
    height: expect.closeTo(LINE_HEIGHT - 2, 1),
    outline: "none",
  }));
}

/** Paints mounted pills in `theme` until the returned function or the test's end. */
function paintWith(theme: Theme): () => void {
  let restore = () => {};
  act(() => {
    restore = paintTestColors(theme.colors);
  });
  const restoreInAct = () => act(restore);
  onCleanup(restoreInAct);
  return restoreInAct;
}

function pluginTheme(appearance: "light" | "dark", accent: string): Theme {
  const ground = appearance === "light" ? "#ffffff" : "#101010";
  const ink = appearance === "light" ? "#1a1a1e" : "#fafafa";
  return buildPluginTheme({
    id: "test",
    name: "Test",
    appearance,
    colors: {
      background: ground,
      foreground: ink,
      raised: ground,
      control: ground,
      border: ink,
      mutedForeground: ink,
      ring: ink,
      accent,
    },
  });
}

const PAINTS = [
  {
    name: "Light",
    theme: lightTheme,
    accent: ["#20744A", "rgba(32, 116, 74, 0.12)"],
    file: ["#1a1a1e", "rgba(0, 0, 0, 0.06)"],
  },
  {
    name: "Default Dark",
    theme: darkTheme,
    accent: ["#7ccba0", "rgba(124, 203, 160, 0.16)"],
    file: ["#fafafa", "rgba(255, 255, 255, 0.08)"],
  },
  {
    name: "Pure Black",
    theme: darkPureBlackTheme,
    accent: ["#7ccba0", "rgba(124, 203, 160, 0.16)"],
    file: ["#fafafa", "rgba(255, 255, 255, 0.08)"],
  },
  {
    name: "a dark plugin theme with a short-hex accent",
    theme: pluginTheme("dark", "#f0a"),
    accent: ["#ff00aa", "rgba(255, 0, 170, 0.16)"],
    file: ["#fafafa", "rgba(255, 255, 255, 0.08)"],
  },
  {
    name: "a light plugin theme with an alpha-hex accent",
    theme: pluginTheme("light", "#8839ef80"),
    accent: ["#8839ef80", "rgba(136, 57, 239, 0.06)"],
    file: ["#1a1a1e", "rgba(0, 0, 0, 0.06)"],
  },
];

describe("pill colors", () => {
  it.each(PAINTS)("follow $name, sent and typed alike", async ({ theme, accent, file }) => {
    const source = '/review @"a.ts"';
    const editor = mountEditor({ initialText: source, prompt: PROMPT });
    const text = mountText(source);
    await expect.poll(() => pillsIn(editor.editor())).toHaveLength(2);
    const colors = (element: HTMLElement) =>
      shownPills(element).map(({ color, fill }) => [color, fill]);
    const registered = UnistylesRuntime.getTheme("light");
    const resting = colors(text.body());

    const restore = paintWith(theme);

    const expected = [accent.map(computed), file.map(computed)];
    await expect.poll(() => colors(editor.editor())).toEqual(expected);
    expect(colors(text.body())).toEqual(expected);

    restore();
    expect(colors(text.body())).toEqual(resting);
    expect(UnistylesRuntime.getTheme("light")).toBe(registered);
  });
});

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

    // The editor's token nodes are in its first document, so a name it should leave as text shows
    // here at once. Their pills render a moment later.
    expect(editor.editor().querySelectorAll("[data-token-source]")).toHaveLength(
      example.editing.length,
    );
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

/** The role and name Chrome computes for each element that matches `selector`. */
async function computedRolesAndNames(selector: string): Promise<string[]> {
  const session = cdp();
  await session.send("DOM.getDocument", { depth: 0 });
  // Unlike a document query, a DevTools search reaches into the frame the test runs in.
  const { searchId, resultCount } = await session.send("DOM.performSearch", { query: selector });
  const { nodeIds } = await session.send("DOM.getSearchResults", {
    searchId,
    fromIndex: 0,
    toIndex: resultCount,
  });
  return Promise.all(
    nodeIds.map(async (nodeId) => {
      const { nodes } = await session.send("Accessibility.getPartialAXTree", {
        nodeId,
        fetchRelatives: false,
      });
      return `${nodes[0].role?.value}:${nodes[0].name?.value ?? ""}`;
    }),
  );
}

describe("PromptText", () => {
  it("names an abbreviated pill by its full path, and offers nothing to focus or press", async () => {
    const body = mountText('Read @"docs/release notes.md" then /review it').body();

    // A pill that shows all it stands for takes no role or name of its own.
    expect(await computedRolesAndNames("[data-token-source]")).toEqual([
      "image:docs/release notes.md",
      "generic:",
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

/** A place in a mounted body, as a selection boundary names it. */
type Point = [node: Node, offset: number];

/**
 * The places in a body, by name: `text(i, n)` is `n` characters into its `i`th run of plain text,
 * `label(i, n)` the same in the label of its `i`th pill, and `before` and `after` are the two sides
 * of that pill among the body's children.
 */
function placesIn(body: HTMLElement) {
  const textRuns = () => Array.from(body.childNodes).filter((node) => node instanceof Text);
  const pill = (index: number) => pillsIn(body)[index];
  const childIndex = (node: Node) => Array.from(body.childNodes).indexOf(node as ChildNode);
  return {
    pill,
    text: (index: number, offset: number): Point => [textRuns()[index], offset],
    label: (index: number, offset: number): Point => [
      pill(index).lastElementChild!.firstChild!,
      offset,
    ],
    icon: (index: number) => pill(index).firstElementChild!,
    before: (index: number): Point => [body, childIndex(pill(index))],
    after: (index: number): Point => [body, childIndex(pill(index)) + 1],
  };
}

type Places = ReturnType<typeof placesIn>;

function rangeBetween(start: Point, end: Point): Range {
  const range = document.createRange();
  range.setStart(...start);
  range.setEnd(...end);
  return range;
}

/** What `range` takes of each pill it reaches, in order. */
function takenOfPills(range: Range): string[] | null {
  const pills = selectedPromptPills(range);
  return pills && Array.from(pills.values());
}

describe("selectedPromptPills", () => {
  const SOURCE = 'Read @"docs/release notes.md" then /review it';
  const FILE = '@"docs/release notes.md"';

  function mounted(source = SOURCE) {
    return placesIn(mountText(source).body());
  }

  it("takes a pill whose icon alone is selected", () => {
    const at = mounted();
    const range = document.createRange();
    range.selectNode(at.icon(0));

    expect(takenOfPills(range)).toEqual([FILE]);
  });

  it("takes the whole source of a pill selected inside its label", () => {
    const at = mounted();

    expect(takenOfPills(rangeBetween(at.label(0, 2), at.label(0, 5)))).toEqual([FILE]);
    expect(takenOfPills(rangeBetween(at.label(1, 1), at.label(1, 2)))).toEqual(["/review"]);
  });

  it("is keyed by the pill elements the range reaches", () => {
    const at = mounted();
    const pills = selectedPromptPills(rangeBetween(at.text(0, 0), at.text(2, 3)));

    expect(Array.from(pills!.keys())).toEqual([at.pill(0), at.pill(1)]);
    expect(Array.from(pills!.values())).toEqual([FILE, "/review"]);
  });

  it("takes a file pill whose icon the selection covers, up to the start of its label", () => {
    const at = mounted();

    expect(takenOfPills(rangeBetween(at.text(0, 0), at.label(0, 0)))).toEqual([FILE]);
  });

  it.each([
    ["ends in the text before it", (at: Places) => [at.text(0, 0), at.text(0, 5)]],
    ["ends just before it", (at: Places) => [at.text(0, 0), at.before(0)]],
    ["ends at its own start", (at: Places) => [at.text(0, 0), [at.pill(0), 0] as Point]],
    ["starts just after it", (at: Places) => [at.after(0), at.text(1, 5)]],
    ["starts in the text after it", (at: Places) => [at.text(1, 0), at.text(1, 5)]],
    ["starts at the end of its label", (at: Places) => [at.label(0, 16), at.text(1, 5)]],
    ["ends at the start of an iconless label", (at: Places) => [at.text(1, 0), at.label(1, 0)]],
  ])("takes nothing of a pill when the selection %s", (_, ends) => {
    const [start, end] = ends(mounted());

    expect(selectedPromptPills(rangeBetween(start, end))).toBeNull();
  });

  it("gives a pill the selection only touches as empty while taking another", () => {
    const at = mounted();

    expect(takenOfPills(rangeBetween(at.label(0, 1), at.label(1, 0)))).toEqual([FILE, ""]);
    expect(takenOfPills(rangeBetween(at.label(0, 16), at.label(1, 1)))).toEqual(["", "/review"]);
  });

  it("returns null for a collapsed range and for text without pills", () => {
    const at = mounted();
    const plain = mountText("no pills here").body();

    expect(selectedPromptPills(rangeBetween(at.label(0, 3), at.label(0, 3)))).toBeNull();
    expect(
      selectedPromptPills(rangeBetween([plain.firstChild!, 0], [plain.firstChild!, 4])),
    ).toBeNull();
  });

  it("tells adjacent pills apart", () => {
    const at = mounted('@"a.ts"@"b.ts"');

    expect(takenOfPills(rangeBetween(at.label(0, 0), at.label(0, 4)))).toEqual(['@"a.ts"']);
    expect(takenOfPills(rangeBetween(at.label(0, 4), at.label(1, 1)))).toEqual(["", '@"b.ts"']);
    expect(takenOfPills(rangeBetween(at.label(0, 3), at.label(1, 1)))).toEqual([
      '@"a.ts"',
      '@"b.ts"',
    ]);
  });
});

/** Each match as the places it starts and ends at. */
function boundaries(ranges: Range[] | null): Array<[Point, Point]> | null {
  return (
    ranges &&
    ranges.map((range) => [
      [range.startContainer, range.startOffset],
      [range.endContainer, range.endOffset],
    ])
  );
}

describe("promptMatchRanges", () => {
  const SOURCE = 'Read @"docs/release notes.md" then /review it';

  function mounted(source = SOURCE) {
    const body = mountText(source).body();
    return { body, at: placesIn(body) };
  }

  it.each(["docs/release", "release notes", '@"docs/release notes\\.md"'])(
    "takes in the whole pill for %s",
    (query) => {
      const { body, at } = mounted();

      expect(boundaries(promptMatchRanges(body, new RegExp(query, "giu")))).toEqual([
        [at.before(0), at.after(0)],
      ]);
    },
  );

  it("tells apart files of the same name by their directories", () => {
    const { body, at } = mounted('@"src/a.ts" @"test/a.ts"');

    expect(boundaries(promptMatchRanges(body, /test\/a\.ts/g))).toEqual([
      [at.before(1), at.after(1)],
    ]);
    expect(promptMatchRanges(body, /a\.ts/g)).toHaveLength(2);
  });

  it("counts every occurrence inside one pill", () => {
    const { body, at } = mounted('@"a/a.ts"');
    const pill: [Point, Point] = [at.before(0), at.after(0)];

    expect(boundaries(promptMatchRanges(body, /a/g))).toEqual([pill, pill]);
  });

  it("matches a quoted path as it was written, escapes and all", () => {
    const { body } = mounted(String.raw`@"a\"b\\c.md"`);

    expect(promptMatchRanges(body, /a\\"b\\\\c/g)).toHaveLength(1);
    expect(promptMatchRanges(body, /a"b/g)).toEqual([]);
  });

  it("starts and ends in plain text, at the characters matched", () => {
    const { body, at } = mounted();

    expect(boundaries(promptMatchRanges(body, /ead/g))).toEqual([[at.text(0, 1), at.text(0, 4)]]);
    expect(boundaries(promptMatchRanges(body, /ead @"docs/g))).toEqual([
      [at.text(0, 1), at.after(0)],
    ]);
    expect(boundaries(promptMatchRanges(body, /md" then/g))).toEqual([
      [at.before(0), at.text(1, 5)],
    ]);
  });

  it("matches across pills, adjacent or apart", () => {
    const adjacent = mounted('@"a.ts"@"b.ts"');
    expect(boundaries(promptMatchRanges(adjacent.body, /ts"@"b/g))).toEqual([
      [adjacent.at.before(0), adjacent.at.after(1)],
    ]);

    const apart = mounted();
    expect(boundaries(promptMatchRanges(apart.body, /md" then \/rev/g))).toEqual([
      [apart.at.before(0), apart.at.after(1)],
    ]);
  });

  it("keeps the case and whitespace rules of the pattern, over UTF-16 offsets", () => {
    const { body, at } = mounted('\u{1F600} Hello\n world @"a.ts"');

    expect(boundaries(promptMatchRanges(body, /hello\s+world/giu))).toEqual([
      [at.text(0, 3), at.text(0, 15)],
    ]);
    expect(promptMatchRanges(body, /hello\s+world/gu)).toEqual([]);
  });

  it("finds text in a prompt that holds no token", () => {
    const { body } = mounted("plain words, plain text");

    expect(promptMatchRanges(body, /plain/g)?.map((range) => range.toString())).toEqual([
      "plain",
      "plain",
    ]);
  });

  it("searches the whole prompt whatever state the pattern is in, and leaves it so", () => {
    const { body } = mounted();
    const global = /docs/g;
    global.lastIndex = 30;

    expect(promptMatchRanges(body, global)).toHaveLength(1);
    expect(global.lastIndex).toBe(30);
    expect(promptMatchRanges(body, /e/)).toHaveLength(promptMatchRanges(body, /e/g)!.length);
  });

  it("makes no range of an empty match", () => {
    const { body } = mounted();

    expect(promptMatchRanges(body, /(?:)/gu)).toEqual([]);
    expect(promptMatchRanges(body, /z*/g)).toEqual([]);
  });

  it("returns null for message text that PromptText did not draw", () => {
    const element = document.body.appendChild(document.createElement("div"));
    element.dataset.messageText = "true";
    element.textContent = SOURCE;
    onCleanup(() => element.remove());

    expect(promptMatchRanges(element, /docs/g)).toBeNull();
  });
});

/** A prompt inside the transcript's copy surface. */
function mountInCopySurface(source: string): HTMLElement {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  onCleanup(() => {
    act(() => root.unmount());
    container.remove();
  });
  act(() => {
    root.render(
      <AssistantSelectionCopySurface>
        <PromptText testID="prompt-text" source={source} prompt={PROMPT} />
      </AssistantSelectionCopySurface>,
    );
  });
  return container.querySelector<HTMLElement>('[data-testid="prompt-text"]')!;
}

describe("a prompt copied from the transcript", () => {
  it("pastes into the composer as the same prompt", async () => {
    const source = 'Read @"docs/release notes.md" then /review it';
    const body = mountInCopySurface(source);
    const composer = mountEditor({ prompt: PROMPT });
    await seedClipboard("nothing copied");

    const range = document.createRange();
    range.selectNodeContents(body);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    await userEvent.copy();
    await userEvent.click(composer.editor());
    await userEvent.paste();

    await expect.poll(() => composer.handle().getSnapshot().text).toBe(source);
  });
});
