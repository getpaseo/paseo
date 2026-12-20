import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import {
  bracketMatching,
  defaultHighlightStyle,
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language";
import { EditorSelection, type SelectionRange } from "@codemirror/state";
import {
  Direction,
  EditorView,
  RectangleMarker,
  ViewPlugin,
  drawSelection,
  highlightActiveLine,
  keymap,
  layer,
  lineNumbers,
} from "@codemirror/view";
import { getCM } from "@replit/codemirror-vim";
import type { HighlightStyle } from "@getpaseo/highlight/themes";
import { createCodeMirrorHighlightStyle } from "./highlight-style";

export interface EditorVisualTheme {
  colorScheme: "light" | "dark";
  background: string;
  foreground: string;
  cursor: string;
  /** Vim mode's block cursor in its two shades: the one it rests on, and the one it blinks to. */
  cursorBlock: string;
  cursorBlockDim: string;
  foregroundMuted: string;
  border: string;
  selection: string;
  monoFont: string;
  codeFontSize: number;
  syntax: Record<HighlightStyle, string>;
}

/** On the editor while a characterwise or linewise Visual selection is on. */
const VISUAL_CLASS = "cm-paseo-vim-visual";
/** On the editor's scroller while vim is in Replace mode. */
const REPLACE_CLASS = "cm-paseo-vim-replace";
const SELECTION_BAND_CLASS = "cm-paseo-vim-selection-band";

/** The origin of layer markers, as CodeMirror places them: the scroller's corner, in its scale. */
function layerBase(view: EditorView) {
  const rect = view.scrollDOM.getBoundingClientRect();
  const left =
    (view.textDirection === Direction.LTR
      ? rect.left
      : rect.right - view.scrollDOM.clientWidth * view.scaleX) -
    view.scrollDOM.scrollLeft * view.scaleX;
  return { left, top: rect.top - view.scrollDOM.scrollTop * view.scaleY };
}

/**
 * The Visual selection over the selected text and nothing beyond it: no cell for a selected
 * line break, and never the rest of the row, which CodeMirror fills. A linewise selection is
 * the text of its lines; an empty line is the one cell its cursor rests on. Blockwise
 * selections and the selections of other modes stay with CodeMirror's layer, which the theme
 * shows except while this class is on.
 */
function vimSelectionMarkers(view: EditorView): readonly RectangleMarker[] {
  const vim = getCM(view)?.state.vim;
  if (!vim?.visualMode || vim.visualBlock) return [];
  const markers: RectangleMarker[] = [];
  for (const range of view.state.selection.ranges) {
    markers.push(...rangeMarkers(view, range, vim.visualLine));
  }
  return markers;
}

function rangeMarkers(
  view: EditorView,
  range: SelectionRange,
  linewise: boolean,
): RectangleMarker[] {
  const { doc } = view.state;
  const base = layerBase(view);
  const documentTop = view.documentTop;
  const markers: RectangleMarker[] = [];
  // A band is as high as a line of text, so that selected lines join up as they did in
  // CodeMirror's selection. Its sides are the text's. CodeMirror measures the pieces of a line
  // in the same pixels as layer markers.
  const lineHeight = view.defaultLineHeight;
  const band = (left: number, top: number, height: number, width: number) => {
    markers.push(new RectangleMarker(SELECTION_BAND_CLASS, left, top, width, height));
  };
  // One cell, the width of the block cursor, where an empty line is selected: the line's one
  // row. Only a line in the viewport can be measured.
  const cell = (pos: number) => {
    if (pos < view.viewport.from || pos > view.viewport.to) return;
    const coords = view.coordsAtPos(pos);
    if (coords)
      band(
        coords.left - base.left,
        view.lineBlockAt(pos).top + documentTop - base.top,
        lineHeight,
        view.defaultCharacterWidth,
      );
  };
  // A line-wise selection of one empty line, the last line of most files, is that one cell.
  // Character-wise, an empty line shows the cursor alone, as in Vim.
  if (range.empty) {
    if (linewise) cell(range.from);
    return markers;
  }
  // Only the lines in the viewport are measured, as CodeMirror does. A piece covers the text of
  // its row, the rows between two rows, or, between two neighbouring rows, the half of the gap
  // above and the half below; so each edge moves to the row grid of its line.
  const first = Math.max(doc.lineAt(range.from).number, doc.lineAt(view.viewport.from).number);
  const last = Math.min(
    doc.lineAt(Math.max(range.from, range.to - 1)).number,
    doc.lineAt(view.viewport.to - 1).number,
  );
  for (let number = first; number <= last; number++) {
    const line = doc.line(number);
    if (line.from === line.to) cell(line.from);
    else if (line.to > range.from && line.from < range.to) {
      const start = Math.max(range.from, line.from);
      const end = Math.min(range.to, line.to);
      const grid = view.lineBlockAt(line.from).top + documentTop - base.top;
      const row = (y: number) => grid + Math.round((y - grid) / lineHeight) * lineHeight;
      for (const piece of RectangleMarker.forRange(
        view,
        SELECTION_BAND_CLASS,
        EditorSelection.range(start, end),
      )) {
        if (piece.left === null || piece.width === null) continue;
        const top = row(piece.top);
        const bottom = row(piece.top + piece.height);
        if (bottom > top) band(piece.left, top, bottom - top, piece.width);
      }
    }
  }
  // A selection whose head rests on an empty line covers that line's one cell.
  const headLine = doc.lineAt(range.to);
  if (headLine.number > last && headLine.from === range.to && headLine.from === headLine.to) {
    cell(range.to);
  }
  return markers;
}

const vimSelectionLayer = layer({
  above: false,
  class: "cm-paseo-vim-selection",
  update: (update) => update.selectionSet || update.docChanged || update.viewportChanged,
  markers: vimSelectionMarkers,
});

/** Marks the editor while a Visual selection is drawn by `vimSelectionLayer`. */
const vimVisualClass = EditorView.updateListener.of((update) => {
  const vim = getCM(update.view)?.state.vim;
  update.view.dom.classList.toggle(VISUAL_CLASS, Boolean(vim?.visualMode && !vim.visualBlock));
});

/**
 * Marks the editor's scroller while vim is in Replace mode, whose cursor the package draws as a
 * low bar. The engine enters and leaves the mode without an editor update, so this follows the
 * package's own mode-change event. Vim can be switched on and off while the editor is open, and
 * its adapter comes and goes with it.
 */
const vimReplaceClass = ViewPlugin.define((view) => {
  let cm: ReturnType<typeof getCM> = null;
  const set = () =>
    view.scrollDOM.classList.toggle(REPLACE_CLASS, Boolean(getCM(view)?.state.overwrite));
  const follow = () => {
    const next = getCM(view);
    if (next === cm) return;
    cm?.off("vim-mode-change", set);
    cm = next;
    cm?.on("vim-mode-change", set);
    set();
  };
  follow();
  return {
    update: follow,
    destroy: () => {
      cm?.off("vim-mode-change", set);
      view.scrollDOM.classList.remove(REPLACE_CLASS);
    },
  };
});

export function editorBaseExtensions(onSave: () => void) {
  return [
    lineNumbers(),
    history(),
    drawSelection(),
    vimSelectionLayer,
    vimVisualClass,
    vimReplaceClass,
    indentOnInput(),
    bracketMatching(),
    highlightActiveLine(),
    syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
    keymap.of([
      { key: "Mod-s", preventDefault: true, run: () => (onSave(), true) },
      indentWithTab,
      ...defaultKeymap,
      ...historyKeymap,
    ]),
  ];
}

export function editorTheme(theme: EditorVisualTheme) {
  return [
    EditorView.theme(
      {
        "&": {
          height: "100%",
          backgroundColor: theme.background,
          color: theme.foreground,
          fontFamily: theme.monoFont,
          fontSize: `${theme.codeFontSize}px`,
        },
        ".cm-scroller": {
          overflow: "auto",
          fontFamily: theme.monoFont,
          lineHeight: "1.45",
        },
        ".cm-panels": { backgroundColor: theme.background, color: theme.foreground },
        ".cm-panels-top": { borderBottom: "none" },
        ".cm-searchMatch": { backgroundColor: theme.selection },
        ".cm-searchMatch-selected": {
          backgroundColor: theme.selection,
          outline: `1px solid ${theme.cursor}`,
        },
        ".cm-content": { caretColor: theme.foreground, padding: "16px 0" },
        ".cm-cursor, .cm-dropCursor": { borderLeftColor: theme.cursor },
        ".cm-gutters": {
          backgroundColor: theme.background,
          color: theme.foregroundMuted,
          borderRight: `1px solid ${theme.border}`,
        },
        ".cm-activeLine": { backgroundColor: "transparent" },
        ".cm-activeLineGutter": { backgroundColor: "transparent", color: theme.foreground },
        "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
          backgroundColor: theme.selection,
        },
        ".cm-selectionBackground, ::selection": {
          backgroundColor: theme.selection,
        },
        // A Visual selection is drawn the way Vim does; CodeMirror fills line breaks to the
        // right edge. Other selections keep CodeMirror's layer.
        "&.cm-paseo-vim-visual .cm-selectionLayer": { display: "none" },
        ".cm-paseo-vim-selection-band": { backgroundColor: theme.selection },
        // Vim mode's cursor is the package's block, which it draws while its `cm-vimMode` class
        // is on the scroller. The block takes a translucent shade of the theme's foreground, and
        // blinks between two of them by changing shade: CodeMirror blinks its whole cursor layer
        // off, which would leave nothing. The package restarts that blink with an inline style,
        // which only an important rule outranks.
        "& > .cm-scroller": { "--paseo-vim-cursor-dim": theme.cursorBlockDim },
        "& > .cm-scroller.cm-vimMode > .cm-cursorLayer": { animation: "none !important" },
        "& > .cm-scroller.cm-vimMode .cm-fat-cursor": {
          backgroundColor: theme.cursorBlock,
          // The package draws its own copy of the character under the cursor; the real one shows
          // through the block, and the two together look doubled.
          color: "transparent !important",
        },
        // Replace mode's cursor is a low bar, which a translucent shade leaves too faint. It
        // blinks off, as the caret does.
        "& > .cm-scroller.cm-paseo-vim-replace .cm-fat-cursor": {
          backgroundColor: theme.cursor,
          "--paseo-vim-cursor-dim": "transparent",
        },
        // The block blinks only where motion is allowed, so under reduced motion it rests on its
        // shade. The dim shade comes through a custom property, because the keyframes are one
        // rule for every theme. A rule inside an at-rule gets the theme's scope class for an
        // ancestor and keeps no `&`; the scope class is on the editor itself, so the rule names
        // the scroller inside it.
        "@media (prefers-reduced-motion: no-preference)": {
          ".cm-scroller.cm-vimMode .cm-fat-cursor": {
            animation: "paseo-vim-cursor-blink 1.2s steps(1) infinite",
          },
        },
        "@keyframes paseo-vim-cursor-blink": {
          "50%": { backgroundColor: "var(--paseo-vim-cursor-dim)" },
        },
        // Without focus the cursor is an outline, as the package draws it.
        "&:not(.cm-focused) > .cm-scroller .cm-fat-cursor": {
          background: "none",
          outline: `1px solid ${theme.cursorBlock}`,
          animation: "none",
        },
        "&.cm-focused": { outline: "none" },
      },
      { dark: theme.colorScheme === "dark" },
    ),
    syntaxHighlighting(createCodeMirrorHighlightStyle(theme.syntax)),
  ];
}
