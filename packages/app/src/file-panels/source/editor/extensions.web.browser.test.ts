import { Compartment, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { vim } from "@replit/codemirror-vim";
import { userEvent } from "vitest/browser";
import { afterEach, describe, expect, it } from "vitest";
import { lightTheme } from "@/styles/theme";
import { editorVisualTheme } from "./appearance";
import { editorBaseExtensions, editorTheme } from "./extensions.web";

// The file editor's vim layer over the real CodeMirror, with the editor's own theme: a Visual
// selection is drawn by the editor's own layer, and CodeMirror's, which fills each line break
// to the right edge, stays hidden for exactly as long as that selection lasts. The block cursor
// takes its shade from the theme, and blinks by changing shade.

/** A file that ends with a line break, as most do; its last line is empty. */
const DOC = 'const greeting = "hello";\nconst count = 42;\n';

let view: EditorView | null = null;

afterEach(() => {
  view?.destroy();
  view = null;
});

interface EditorOptions {
  /** Start without vim, as an editor whose user switches vim on later. */
  withoutVim?: boolean;
  /** Wrap long lines, as the editor does for Markdown. */
  wrap?: boolean;
  width?: string;
}

/** Holds `vim()`, as `view.web.tsx` holds it, so that a test can switch vim on. */
const vimCompartment = new Compartment();

/** The editor as `view.web.tsx` assembles it, without the file's find and language. */
async function openEditor(doc = DOC, options: EditorOptions = {}): Promise<EditorView> {
  const parent = document.createElement("div");
  // Not at the corner of the page: what the layers paint must not depend on where the editor is.
  parent.style.margin = "120px 0 0 48px";
  if (options.width) parent.style.width = options.width;
  document.body.append(parent);
  view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: [
        vimCompartment.of(options.withoutVim ? [] : vim()),
        ...(options.wrap ? [EditorView.lineWrapping] : []),
        ...editorBaseExtensions(() => {}),
        ...editorTheme(editorVisualTheme(lightTheme)),
      ],
    }),
  });
  await userEvent.click(view.contentDOM);
  return view;
}

/** Runs CodeMirror's pending measure, which is when the layers paint. */
function flush(editor: EditorView): void {
  editor.coordsAtPos(0);
}

function selectionLayerDisplay(editor: EditorView): string {
  flush(editor);
  const layer = editor.dom.querySelector(".cm-selectionLayer");
  if (!layer) throw new Error("CodeMirror drew no selection layer");
  return getComputedStyle(layer).display;
}

function vimSelectionBands(editor: EditorView): number {
  flush(editor);
  return editor.dom.querySelectorAll(".cm-paseo-vim-selection-band").length;
}

/** Where each Vim selection band ends, from left to right by line. */
function vimSelectionBandRects(editor: EditorView): DOMRect[] {
  flush(editor);
  return [...editor.dom.querySelectorAll(".cm-paseo-vim-selection-band")].map((band) =>
    band.getBoundingClientRect(),
  );
}

function codeMirrorSelectionRects(editor: EditorView): number {
  flush(editor);
  return editor.dom.querySelectorAll(".cm-selectionLayer .cm-selectionBackground").length;
}

/** How far right CodeMirror's own selection reaches, over all of its rectangles. */
function codeMirrorSelectionRightEdge(editor: EditorView): number {
  flush(editor);
  const rects = [...editor.dom.querySelectorAll(".cm-selectionLayer .cm-selectionBackground")].map(
    (rect) => rect.getBoundingClientRect(),
  );
  if (rects.length === 0) throw new Error("CodeMirror drew no selection rectangles");
  return Math.max(...rects.map((rect) => rect.right));
}

/** The right edge of the text of line `number`, where a Vim selection band must stop. */
function textRightEdge(editor: EditorView, number: number): number {
  const coords = editor.coordsAtPos(editor.state.doc.line(number).to);
  if (!coords) throw new Error(`Line ${number} has no coordinates`);
  return coords.right;
}

/** Where line `number` starts. */
function lineStart(editor: EditorView, number: number): number {
  const coords = editor.coordsAtPos(editor.state.doc.line(number).from);
  if (!coords) throw new Error(`Line ${number} has no coordinates`);
  return coords.left;
}

/** The width of a character of the text, from where the second character starts. */
function characterWidth(editor: EditorView): number {
  const second = editor.coordsAtPos(editor.state.doc.line(2).from + 1);
  const first = editor.coordsAtPos(editor.state.doc.line(2).from);
  if (!second || !first) throw new Error("Line 2 has no coordinates");
  return second.left - first.left;
}

/** The block cursor's background where its animation starts, or null without a block cursor. */
function blockCursorColor(editor: EditorView): string | null {
  flush(editor);
  const block = editor.dom.querySelector(".cm-fat-cursor");
  if (!block) return null;
  // The block blinks between two shades; read it before it has moved on.
  for (const animation of block.getAnimations()) {
    animation.pause();
    animation.currentTime = 0;
  }
  return getComputedStyle(block).backgroundColor;
}

/** A theme color as the browser paints it. */
function paintedColor(color: string): string {
  const probe = document.createElement("div");
  probe.style.backgroundColor = color;
  document.body.append(probe);
  const painted = getComputedStyle(probe).backgroundColor;
  probe.remove();
  return painted;
}

function scrollAreaRightEdge(editor: EditorView): number {
  return editor.scrollDOM.getBoundingClientRect().right;
}

async function selectWithShiftArrowDown(): Promise<void> {
  await userEvent.keyboard("{Shift>}{ArrowDown}{/Shift}");
}

describe("file editor vim layer", () => {
  it("hides CodeMirror's selection layer while a Visual selection is drawn the Vim way", async () => {
    const editor = await openEditor();
    expect(editor.dom.classList.contains("cm-paseo-vim-visual")).toBe(false);

    // Line-wise, from the first line to the second.
    await userEvent.keyboard("ggV");
    expect(editor.dom.classList.contains("cm-paseo-vim-visual")).toBe(true);
    expect(vimSelectionBands(editor)).toBe(1);
    // The band ends with the text of the line, far short of the editor's right edge.
    const first = vimSelectionBandRects(editor);
    expect(first).toHaveLength(1);
    expect(Math.abs(first[0].right - textRightEdge(editor, 1))).toBeLessThan(2);
    expect(first[0].right).toBeLessThan(scrollAreaRightEdge(editor) - 100);
    // CodeMirror has measured its own rectangles for the range; the theme keeps its layer hidden.
    expect(codeMirrorSelectionRects(editor)).toBeGreaterThan(0);
    expect(selectionLayerDisplay(editor)).toBe("none");

    await userEvent.keyboard("j");
    expect(vimSelectionBands(editor)).toBe(2);
    const both = vimSelectionBandRects(editor);
    expect(Math.abs(both[0].right - textRightEdge(editor, 1))).toBeLessThan(2);
    expect(Math.abs(both[1].right - textRightEdge(editor, 2))).toBeLessThan(2);
    expect(both[1].right).toBeLessThan(scrollAreaRightEdge(editor) - 100);
    expect(selectionLayerDisplay(editor)).toBe("none");

    await userEvent.keyboard("{Escape}");
    expect(editor.dom.classList.contains("cm-paseo-vim-visual")).toBe(false);
    expect(vimSelectionBands(editor)).toBe(0);
  });

  it("paints the one cell of an empty last line selected line-wise", async () => {
    // The last line of a file that ends with a line break is empty: the selection is one cell.
    const editor = await openEditor();
    await userEvent.keyboard("GV");

    expect(editor.dom.classList.contains("cm-paseo-vim-visual")).toBe(true);
    const bands = vimSelectionBandRects(editor);
    expect(bands).toHaveLength(1);
    expect(Math.abs(bands[0].left - lineStart(editor, editor.state.doc.lines))).toBeLessThan(2);
    expect(Math.abs(bands[0].width - characterWidth(editor))).toBeLessThan(0.5);
    expect(selectionLayerDisplay(editor)).toBe("none");
  });

  it("draws bands as high as their lines, so selected lines join up", async () => {
    const editor = await openEditor();
    await userEvent.keyboard("ggVj");

    const bands = vimSelectionBandRects(editor);
    // Where the editor draws its lines, whatever the editor's place on the page.
    const [firstLine, secondLine] = [...editor.dom.querySelectorAll(".cm-line")].map((line) =>
      line.getBoundingClientRect(),
    );
    expect(Math.abs(bands[0].top - firstLine.top)).toBeLessThan(1.5);
    expect(Math.abs(bands[0].height - firstLine.height)).toBeLessThan(1.5);
    expect(Math.abs(bands[1].top - secondLine.top)).toBeLessThan(1.5);
    expect(Math.abs(bands[1].height - secondLine.height)).toBeLessThan(1.5);
    // No gap between the two selected lines.
    expect(Math.abs(bands[0].bottom - bands[1].top)).toBeLessThan(2);
  });

  it("takes the cursor's shade from the theme outside Insert mode", async () => {
    const editor = await openEditor();
    // The package's class, which the theme's cursor rules go by.
    expect(editor.scrollDOM.classList.contains("cm-vimMode")).toBe(true);
    expect(blockCursorColor(editor)).toBe(paintedColor(lightTheme.colors.cursorBlock));
    // The block changes shade itself; CodeMirror's layer, which would blink it away, stays.
    flush(editor);
    expect(getComputedStyle(editor.dom.querySelector(".cm-fat-cursor")!).animationName).toBe(
      "paseo-vim-cursor-blink",
    );
    expect(getComputedStyle(editor.dom.querySelector(".cm-cursorLayer")!).animationName).toBe(
      "none",
    );

    // In Insert mode the caret is CodeMirror's own.
    await userEvent.keyboard("{Escape}i");
    expect(editor.scrollDOM.classList.contains("cm-vimMode")).toBe(false);
    expect(blockCursorColor(editor)).toBeNull();

    // Replace mode's cursor is a low bar, which takes the solid caret color to stay visible.
    await userEvent.keyboard("{Escape}R");
    expect(editor.scrollDOM.classList.contains("cm-paseo-vim-replace")).toBe(true);
    expect(blockCursorColor(editor)).toBe(paintedColor(editorVisualTheme(lightTheme).cursor));
    await userEvent.keyboard("{Escape}");
    expect(editor.scrollDOM.classList.contains("cm-paseo-vim-replace")).toBe(false);
    expect(blockCursorColor(editor)).toBe(paintedColor(lightTheme.colors.cursorBlock));
  });

  it("follows vim switched on while the editor is open, out of Replace mode", async () => {
    const editor = await openEditor(DOC, { withoutVim: true });
    editor.dispatch({ effects: vimCompartment.reconfigure(vim()) });
    await userEvent.click(editor.contentDOM);

    await userEvent.keyboard("R{Escape}");
    expect(editor.scrollDOM.classList.contains("cm-paseo-vim-replace")).toBe(false);
    expect(blockCursorColor(editor)).toBe(paintedColor(lightTheme.colors.cursorBlock));
  });

  it("tiles a wrapped line with its bands, as one line", async () => {
    // A Markdown paragraph wraps. Its rows are one line to a line-wise selection.
    const editor = await openEditor("const greeting = ".repeat(8) + "\n", {
      wrap: true,
      width: "220px",
    });
    await userEvent.keyboard("ggV");

    const line = editor.dom.querySelector(".cm-line")!.getBoundingClientRect();
    expect(line.height).toBeGreaterThan(3 * editor.defaultLineHeight);
    const bands = vimSelectionBandRects(editor).sort((a, b) => a.top - b.top);
    // The line's first row, the rows between, and its last row: no more than the first and the
    // last.
    expect(bands.length).toBeGreaterThanOrEqual(3);
    expect(Math.abs(bands[0].top - line.top)).toBeLessThan(1.5);
    expect(Math.abs(bands.at(-1)!.bottom - line.bottom)).toBeLessThan(1.5);
    expect(Math.abs(bands[0].height - editor.defaultLineHeight)).toBeLessThan(0.5);
    expect(Math.abs(bands.at(-1)!.height - editor.defaultLineHeight)).toBeLessThan(0.5);
    for (let i = 1; i < bands.length; i++) {
      // Each band starts where the previous one ends: no gap, no seam.
      expect(Math.abs(bands[i].top - bands[i - 1].bottom)).toBeLessThan(0.5);
    }
    // Together they cover the line once.
    const covered = bands.reduce((sum, band) => sum + band.height, 0);
    expect(Math.abs(covered - line.height)).toBeLessThan(1.5);
    expect(selectionLayerDisplay(editor)).toBe("none");
  });

  it("keeps CodeMirror's selection layer for a selection made in Insert mode", async () => {
    const editor = await openEditor();
    await userEvent.keyboard("i");
    await selectWithShiftArrowDown();

    expect(editor.dom.classList.contains("cm-paseo-vim-visual")).toBe(false);
    expect(selectionLayerDisplay(editor)).not.toBe("none");
    expect(vimSelectionBands(editor)).toBe(0);
    // CodeMirror fills the line break of a selection that crosses a line to the editor's right
    // edge: the rectangle Vim's bands replace.
    expect(codeMirrorSelectionRightEdge(editor)).toBeGreaterThanOrEqual(
      scrollAreaRightEdge(editor) - 2,
    );
  });
});
