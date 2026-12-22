import type { Editor, EditorOptions } from "@tiptap/core";
import { splitBlock } from "@tiptap/pm/commands";
import type { Node } from "@tiptap/pm/model";
import {
  EditorState,
  Plugin,
  PluginKey,
  type Selection,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import { redoDepth, redo as redoHistory, undoDepth, undo as undoHistory } from "@tiptap/pm/history";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import { Extension } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { isImeComposingKeyboardEvent } from "@/utils/keyboard-ime";
import { findTextChange, normalizeLineBreaks, normalizeSelection } from "../prompt/text-change";
import type {
  PromptEditorHandle,
  PromptModalEditing,
  PromptEditorProps,
  PromptKeyEvent,
  PromptPaste,
  PromptSelection,
  PromptSnapshot,
  PromptToken,
} from "../prompt/types";
import { EditGrouping, markEdit } from "./edit-grouping.web";
import {
  documentChange,
  endOf,
  isEmptyPrompt,
  promptDocument,
  promptDocumentJSON,
  promptSelection,
  promptSlice,
  promptText,
  selectionAt,
  sliceText,
  textBetween,
} from "./prompt-document.web";
import { retokenize, TokenBehavior, TokenNode, type TokenHost } from "./prompt-tokens.web";
import {
  BLOCK_CURSOR_CLASS,
  BLOCK_CURSOR_EMPTY_CLASS,
  BLOCK_CURSOR_ON_CLASS,
  BLOCK_CURSOR_PILL_CLASS,
  installPromptEditorStyles,
  PROMPT_EDITOR_CLASS,
  promptEditorStyle,
  VISUAL_CLASS,
  VISUAL_LAYER_CLASS,
  VISUAL_ON_CLASS,
  VISUAL_PILL_CLASS,
} from "./prompt-editor-styles.web";

// One mounted prompt editor: the engine instance, what the caller has been told, and the work held
// back while an IME composition is open.

// Marks a change the caller asked for through the handle. It is never reported back.
const PROGRAMMATIC_META = "paseoProgrammatic";

// Paragraphs of text and tokens, and undo history. Everything else the kit offers stays off.
const PROMPT_KIT = StarterKit.configure({
  blockquote: false,
  bold: false,
  bulletList: false,
  code: false,
  codeBlock: false,
  dropcursor: false,
  gapcursor: false,
  hardBreak: false,
  heading: false,
  horizontalRule: false,
  italic: false,
  link: false,
  listItem: false,
  listKeymap: false,
  orderedList: false,
  strike: false,
  trailingNode: false,
  underline: false,
});

function promptExtensions(host: TokenHost) {
  return [
    PROMPT_KIT,
    EditGrouping,
    TokenNode.configure({ host }),
    TokenBehavior.configure({ host }),
    ModalEditing,
  ];
}

interface ModalEditingState {
  editing: PromptModalEditing;
  /** Counts selection changes, so the cursor's blink restarts as the cursor moves. */
  blink: number;
}

const modalEditingKey = new PluginKey<ModalEditingState>("paseoPromptModalEditing");

/** A block one cell wide, for a cursor on an empty line, where there is no character to cover. */
function emptyBlockCursor(): HTMLElement {
  const block = document.createElement("span");
  block.className = `${BLOCK_CURSOR_CLASS} ${BLOCK_CURSOR_EMPTY_CLASS}`;
  return block;
}

function blockCursorClass(blink: number): string {
  return `${BLOCK_CURSOR_CLASS} ${blink % 2 === 0 ? "blink-a" : "blink-b"}`;
}

/**
 * The cursor as a block on the character after the caret. In Visual mode it sits on the head of
 * the selection, as it does in the file editor's vim mode; the selection itself is painted by
 * the layer below, not by decorations, because text decorations stop at the last glyph.
 */
function modalDecorations(state: EditorState, { editing, blink }: ModalEditingState) {
  const selection = editing.selection;
  const decorations: Decoration[] = [];
  if (selection) {
    // A selected pill takes the shading on its chip, which would otherwise hide the band.
    const { from, to } = selectionAt(state.doc, selection);
    state.doc.nodesBetween(from, to, (node, pos) => {
      if (node.type.name === TokenNode.name && pos >= from && pos + node.nodeSize <= to) {
        decorations.push(Decoration.node(pos, pos + node.nodeSize, { class: VISUAL_PILL_CLASS }));
      }
      return true;
    });
  }
  if (editing.cursor === "block") {
    // In Visual mode the cursor rests on a character of the selection; otherwise on the caret.
    const pos = selection
      ? selectionAt(state.doc, { start: selection.head, end: selection.head }).from
      : state.selection.head;
    const node = state.doc.nodeAt(pos);
    if (node && node.type.name === TokenNode.name) {
      // The cursor rests on a pill: the whole chip is the block.
      decorations.push(
        Decoration.node(pos, pos + node.nodeSize, {
          class: `${blockCursorClass(blink)} ${BLOCK_CURSOR_PILL_CLASS}`,
        }),
      );
      return DecorationSet.create(state.doc, decorations);
    }
    const after = state.doc.resolve(pos).nodeAfter;
    if (after?.isText && after.text) {
      // A character outside the BMP takes two UTF-16 units.
      const width = /^[\uD800-\uDBFF]/.test(after.text) && after.text.length > 1 ? 2 : 1;
      decorations.push(Decoration.inline(pos, pos + width, { class: blockCursorClass(blink) }));
    } else {
      decorations.push(
        Decoration.widget(pos, emptyBlockCursor, { side: -1, key: `cursor-${pos}` }),
      );
    }
  }
  return decorations.length > 0 ? DecorationSet.create(state.doc, decorations) : null;
}

/** One highlighted band: one visual line of the selection. */
interface Band {
  top: number;
  left: number;
  right: number;
  bottom: number;
}

/**
 * Paints the Visual selection as Vim does (see `selectionBands`): over
 * the selected text and nothing beyond it, a linewise selection included.
 */
function paintSelection(
  view: EditorView,
  layer: HTMLElement,
  selection: PromptModalEditing["selection"],
): void {
  const host = view.dom.parentElement;
  if (!host) return;
  const editor = view.dom.getBoundingClientRect();
  const origin = host.getBoundingClientRect();
  // The layer covers the editor's box and clips to it, since the editor scrolls its own content.
  Object.assign(layer.style, {
    left: `${editor.left - origin.left}px`,
    top: `${editor.top - origin.top}px`,
    width: `${editor.width}px`,
    height: `${editor.height}px`,
  });
  layer.replaceChildren();
  if (!selection) return;
  const { doc } = view.state;
  const range = selectionAt(doc, selection);
  for (const band of selectionBands(view, range.from, range.to)) {
    const rect = document.createElement("div");
    rect.className = VISUAL_CLASS;
    Object.assign(rect.style, {
      left: `${band.left - editor.left}px`,
      top: `${band.top - editor.top}px`,
      width: `${band.right - band.left}px`,
      height: `${band.bottom - band.top}px`,
    });
    layer.append(rect);
  }
}

/** The width of the cell an empty selected line counts as, relative to the font size. */
const EMPTY_LINE_CELL_EM = 0.6;

/**
 * The bands of the selection `[from, to)`: one band per visual line over the selected text, and
 * nothing beyond it: no cell for a selected line break, and never the rest of the row. A
 * linewise selection is the text of its lines; an empty line is the one cell its cursor rests on.
 */
function selectionBands(view: EditorView, from: number, to: number): Band[] {
  const bands: Band[] = [];
  const { doc } = view.state;
  const rest = (pos: number): Band | null => {
    const point = view.coordsAtPos(pos);
    if (!point) return null;
    const cell = parseFloat(getComputedStyle(view.dom).fontSize) * EMPTY_LINE_CELL_EM;
    return { top: point.top, left: point.left, right: point.left + cell, bottom: point.bottom };
  };
  if (from === to) {
    // A linewise selection of an empty line: the one cell its cursor rests on.
    const block = doc.resolve(from).parent;
    if (block.isTextblock && block.content.size === 0) {
      const band = rest(from);
      if (band) bands.push(band);
    }
    return bands;
  }
  doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isTextblock) return true;
    const contentStart = pos + 1;
    const contentEnd = pos + node.nodeSize - 1;
    const start = Math.max(from, contentStart);
    const end = Math.min(to, contentEnd);
    // One band per visual line. The block's box and its text line box overlap, and inline
    // nodes split a line into several rectangles; rectangles that share a line merge.
    const lines: Band[] = [];
    if (start === end) {
      // An empty line is selected as the one cell its cursor rests on; a line with text that
      // the selection only touches shows its cursor, which the editor draws.
      const band = node.content.size === 0 ? rest(start) : null;
      if (band) lines.push(band);
    }
    const range = document.createRange();
    if (start !== end) {
      const a = view.domAtPos(start);
      const b = view.domAtPos(end);
      range.setStart(a.node, a.offset);
      range.setEnd(b.node, b.offset);
    }
    for (const rect of start === end ? [] : Array.from(range.getClientRects())) {
      if (rect.width === 0 && rect.height === 0) continue;
      const line = lines.find(
        (candidate) => rect.top < candidate.bottom && rect.bottom > candidate.top,
      );
      if (line) {
        line.left = Math.min(line.left, rect.left);
        line.right = Math.max(line.right, rect.right);
        line.top = Math.min(line.top, rect.top);
        line.bottom = Math.max(line.bottom, rect.bottom);
      } else {
        lines.push({ top: rect.top, left: rect.left, right: rect.right, bottom: rect.bottom });
      }
    }
    lines.sort((x, y) => x.top - y.top);
    bands.push(...lines);
    return false;
  });
  return bands;
}

const ModalEditing = Extension.create({
  name: "promptModalEditing",
  addProseMirrorPlugins() {
    return [
      new Plugin<ModalEditingState>({
        key: modalEditingKey,
        state: {
          init: () => ({ editing: { cursor: "caret" }, blink: 0 }),
          apply(transaction, value) {
            const editing = transaction.getMeta(modalEditingKey) as PromptModalEditing | undefined;
            if (editing) return { editing, blink: value.blink };
            return transaction.selectionSet ? { ...value, blink: value.blink + 1 } : value;
          },
        },
        props: {
          decorations(state) {
            const modal = modalEditingKey.getState(state);
            return modal ? modalDecorations(state, modal) : null;
          },
          /**
           * The block cursor takes no text that reaches the editor outside the modal editor's key
           * path. On Windows AltGr arrives as Ctrl+Alt, so `@ { } [ ]` come as `<C-A-…>` keys vim
           * has no command for, and dead keys land here too; inserted, they would edit in Normal
           * mode. A paste is its own event and still goes in.
           */
          handleTextInput(view) {
            return modalEditingKey.getState(view.state)?.editing.cursor === "block";
          },
        },
        view(editorView) {
          const host = editorView.dom.parentElement;
          if (!host) return {};
          const editing = () =>
            modalEditingKey.getState(editorView.state)?.editing ?? { cursor: "caret" as const };
          // Without a Visual selection there is nothing to paint, so nothing is measured: the
          // cost of this plugin with vim off is two class toggles per update.
          let layer: HTMLElement | null = null;
          let frame = 0;
          let observer: ResizeObserver | null = null;
          const paint = () => {
            frame = 0;
            const current = editing();
            editorView.dom.classList.toggle(BLOCK_CURSOR_ON_CLASS, current.cursor === "block");
            const selection = current.selection;
            editorView.dom.classList.toggle(VISUAL_ON_CLASS, Boolean(selection));
            // An empty linewise selection is the one cell of its empty line, so it is painted too.
            if (!layer || !selection) {
              if (layer?.childElementCount) layer.replaceChildren();
              return;
            }
            paintSelection(editorView, layer, selection);
          };
          const schedule = () => {
            if (!frame) frame = requestAnimationFrame(paint);
          };
          const onScroll = () => schedule();
          const attach = () => {
            // The layer sits under the editable element, which is positioned against the host.
            // TipTap's EditorContent moves all of the host's children when the editor is mounted
            // into a new host, so the layer follows the editable element across remounts.
            host.style.position = "relative";
            layer = document.createElement("div");
            layer.className = VISUAL_LAYER_CLASS;
            layer.setAttribute("aria-hidden", "true");
            host.insertBefore(layer, editorView.dom);
            // Scrolling and resizing move the text under the layer.
            editorView.dom.addEventListener("scroll", onScroll);
            observer = new ResizeObserver(schedule);
            observer.observe(editorView.dom);
          };
          const detach = () => {
            editorView.dom.removeEventListener("scroll", onScroll);
            observer?.disconnect();
            observer = null;
            layer?.remove();
            layer = null;
            host.style.position = "";
          };
          // An editor mounted while a selection exists starts with its layer.
          if (editing().selection) attach();
          paint();
          return {
            update: (_view: EditorView, previous: EditorState) => {
              const had = Boolean(modalEditingKey.getState(previous)?.editing.selection);
              const has = Boolean(editing().selection);
              if (has && !had) attach();
              else if (!has && had) detach();
              paint();
            },
            destroy: () => {
              cancelAnimationFrame(frame);
              detach();
            },
          };
        },
      }),
    ];
  },
});

function readPaste(clipboard: DataTransfer | null): PromptPaste {
  return {
    text: clipboard?.getData("text/plain") ?? "",
    html: clipboard?.getData("text/html") || null,
    files: Array.from(clipboard?.files ?? [], (file) => ({ kind: "blob" as const, file })),
  };
}

function sameSelection(a: PromptSelection, b: PromptSelection): boolean {
  return a.start === b.start && a.end === b.end;
}

function editorAttributes(props: PromptEditorProps): Record<string, string> {
  const attributes: Record<string, string> = {
    class: PROMPT_EDITOR_CLASS,
    "aria-label": props.accessibilityLabel,
    "aria-multiline": "true",
    "aria-placeholder": props.placeholder,
    // Global CSS reserves the scrollbar gutter for this attribute, so text does not reflow when
    // the editor starts scrolling.
    "data-prompt-editor": "",
    dir: "auto",
    spellcheck: "true",
    autocapitalize: "sentences",
    autocorrect: "on",
    style: promptEditorStyle(props),
  };
  // A locked editor is not editable, which drops its tab stop; keyboard users still select and copy.
  if (!props.editable) {
    attributes["aria-readonly"] = "true";
    attributes.tabindex = "0";
  }
  if (props.testID) attributes["data-testid"] = props.testID;
  return attributes;
}

/** Programmatic work the session holds until the editor can take it. */
interface HeldWork {
  replacesText: boolean;
  /** What the caller sees once the work has run, given what it saw before. */
  leaves(last: PromptSnapshot): PromptSnapshot;
  run(view: EditorView): void;
}

type KeyPress = Pick<PromptKeyEvent, "key" | "shiftKey" | "altKey" | "ctrlKey" | "metaKey">;

const NO_MODIFIERS = { shiftKey: false, altKey: false, ctrlKey: false, metaKey: false };

/** The prompt text of the last document read, kept until the document changes. */
interface TextCache {
  doc: Node;
  text: string;
}

interface PendingEnter {
  press: KeyPress;
  /** The editor already applied this press as the browser's line break. */
  applied: boolean;
}

/** A key the engine hands over: a real key press, or a replay that carries only its key. */
type EngineKeyEvent = KeyboardEvent | (Event & { key: string });

function keyPressOf(event: KeyboardEvent): KeyPress {
  const { key, shiftKey, altKey, ctrlKey, metaKey } = event;
  return { key, shiftKey, altKey, ctrlKey, metaKey };
}

export class PromptSession {
  readonly editorOptions: Partial<EditorOptions>;
  readonly handle: PromptEditorHandle;
  private props: PromptEditorProps;
  private editor: Editor | null = null;
  /** What the caller knows: the text and selection it was last told or asked for. */
  private reported: PromptSnapshot;
  private appliedResetKey: string;
  private attributes: Record<string, string>;
  private attributesKey: string;
  private renderedLines: number | null = null;
  private renderedWidth: number | null = null;
  /** Programmatic work waiting for the editor to be attached and free of an IME composition. */
  private held: HeldWork[] = [];
  /** A detached editor asked to focus takes focus when it attaches, unless blurred first. */
  private focusOnAttach = false;
  /** The last Enter key press, kept for when the engine replays it after the browser's own edit. */
  private pendingEnter: PendingEnter | null = null;
  private textCache: TextCache | null = null;
  /** What the token extensions asked to run once the composition that just ended is applied. */
  private settlement: ((view: EditorView) => void) | null = null;
  /** True while a settlement runs: its documents are not reported, only the one it leaves. */
  private settling = false;
  private readonly tokenHost: TokenHost;

  constructor(props: PromptEditorProps) {
    this.props = props;
    this.appliedResetKey = props.resetKey;
    this.reported = { text: props.initialText, selection: endOf(props.initialText) };
    this.attributes = editorAttributes(props);
    this.attributesKey = JSON.stringify(this.attributes);
    const tokenHost: TokenHost = {
      tokenizer: () => this.props.tokenize,
      renderToken: () => this.props.renderToken,
      textOf: (doc) => this.textOf(doc),
      isComposing: () => this.view?.composing ?? false,
      afterComposition: (settle) => {
        this.settlement = settle;
      },
    };
    this.tokenHost = tokenHost;
    const initialText = normalizeLineBreaks(props.initialText);
    this.editorOptions = {
      extensions: promptExtensions(tokenHost),
      content: promptDocumentJSON(initialText, this.tokensOf(initialText)),
      enableInputRules: false,
      enablePasteRules: false,
      editorProps: {
        attributes: (state) => this.attributesFor(state.doc),
        handleKeyDown: (_view, event) => this.handleKeyDown(event),
        clipboardTextSerializer: sliceText,
        handleDOMEvents: {
          keydown: (_view, event) => {
            this.recordKeyDown(event);
            return false;
          },
          beforeinput: (_view, event) => this.handleBeforeInput(event),
          paste: (_view, event) => this.handlePaste(event),
          drop: (_view, event) => this.handleDrop(event),
          copy: (_view, event) => this.handleCopy(event, { cut: false }),
          cut: (_view, event) => this.handleCopy(event, { cut: true }),
          focus: () => {
            this.props.onFocus();
            return false;
          },
          blur: () => {
            this.props.onBlur();
            setTimeout(this.finishComposition, 0);
            return false;
          },
          compositionend: () => {
            // The engine applies the committed text after this event; settle after it has.
            setTimeout(this.finishComposition, 0);
            return false;
          },
        },
      },
    };
    this.handle = {
      focus: () => {
        const view = this.view;
        if (view) {
          this.takeFocus(view);
          return;
        }
        this.focusOnAttach = true;
      },
      blur: () => {
        this.focusOnAttach = false;
        this.view?.dom.blur();
      },
      isFocused: () => this.view?.hasFocus() ?? false,
      getText: () => {
        if (!this.view) return this.reported.text;
        return this.textOf(this.view.state.doc);
      },
      getSnapshot: () => {
        if (!this.view) return this.reported;
        return this.snapshot(this.view.state);
      },
      replaceText: (text, selection = endOf(text), options) =>
        this.whenReady({
          replacesText: true,
          leaves: () => ({
            text: normalizeLineBreaks(text),
            selection: normalizeSelection(text, selection),
          }),
          run: (view) => this.replace(view, text, selection, options?.undoable !== false),
        }),
      setSelection: (selection) =>
        this.whenReady({
          replacesText: false,
          leaves: (last) => ({ text: last.text, selection }),
          run: (view) =>
            this.dispatchProgrammatic(
              view,
              view.state.tr.setSelection(selectionAt(view.state.doc, selection)),
            ),
        }),
      // An undo dispatches like a user edit, not a programmatic one, so the caller is told of the
      // new text; the composer's draft and its vim layer both depend on that.
      undo: () =>
        this.whenReady({
          replacesText: false,
          leaves: (last) => last,
          run: (view) => {
            undoHistory(view.state, view.dispatch);
          },
        }),
      redo: () =>
        this.whenReady({
          replacesText: false,
          leaves: (last) => last,
          run: (view) => {
            redoHistory(view.state, view.dispatch);
          },
        }),
      historyDepth: () => {
        const view = this.view;
        return view
          ? { undo: undoDepth(view.state), redo: redoDepth(view.state) }
          : { undo: 0, redo: 0 };
      },
      reset: () => this.loadWhenReady(""),
    };
  }

  /**
   * The engine view while attached. While detached, as on a frozen screen, the session reports
   * the caller's last snapshot and holds programmatic work until the next attach.
   */
  private get view(): EditorView | null {
    return this.editor?.view ?? null;
  }

  attach(editor: Editor): () => void {
    installPromptEditorStyles();
    this.editor = editor;
    // Editability is applied here rather than as an editor option, so re-applied options never
    // bring back the value the editor was created with.
    editor.setEditable(this.props.editable, false);
    const { view } = editor;
    editor.on("transaction", this.handleTransaction);
    this.runHeld(view);
    // The tokenizer may have changed while the editor was detached.
    this.readTokens(view);
    // A screen shown again puts the caret back where the caller last saw it. Focusing reports the
    // engine's selection, so the caret is restored first.
    this.dispatchProgrammatic(
      view,
      view.state.tr.setSelection(selectionAt(view.state.doc, this.reported.selection)),
    );
    if (this.props.autoFocus || this.focusOnAttach) this.takeFocus(view);
    this.focusOnAttach = false;
    const resizeObserver = new ResizeObserver(([entry]) => {
      // Height follows the text; only a new width can rewrap it.
      if (entry.contentRect.width === this.renderedWidth) return;
      this.renderedWidth = entry.contentRect.width;
      this.measureLines();
    });
    resizeObserver.observe(view.dom);
    this.measureLines();
    return () => {
      resizeObserver.disconnect();
      editor.off("transaction", this.handleTransaction);
      this.editor = null;
    };
  }

  update(props: PromptEditorProps): void {
    const previous = this.props;
    this.props = props;
    const view = this.view;
    if (!view) return;
    if (props.editable !== previous.editable) this.editor?.setEditable(props.editable, false);
    const attributes = editorAttributes(props);
    const attributesKey = JSON.stringify(attributes);
    if (attributesKey !== this.attributesKey) {
      this.attributes = attributes;
      this.attributesKey = attributesKey;
      view.setProps({});
    }
    if (props.onRenderedLinesChange !== previous.onRenderedLinesChange) {
      this.renderedLines = null;
      this.measureLines();
    }
    if (props.resetKey !== this.appliedResetKey) {
      this.appliedResetKey = props.resetKey;
      this.loadWhenReady(this.props.initialText);
    }
    if (props.tokenize !== previous.tokenize) this.readTokens(view);
    // A prop, so the cursor and the highlight survive the editor mounting again.
    if (props.modalEditing !== previous.modalEditing) {
      const editing = props.modalEditing ?? { cursor: "caret" };
      this.whenReady({
        replacesText: false,
        leaves: (last) => last,
        run: (session) => session.dispatch(session.state.tr.setMeta(modalEditingKey, editing)),
      });
    }
  }

  private tokensOf(text: string): readonly PromptToken[] {
    return this.props.tokenize?.(text) ?? [];
  }

  /**
   * Reads the tokens again, as when the tokenizer changes or a composition ends. Pills come and go
   * without an undo step of their own: undo still takes back the edit that last changed the text.
   */
  private readTokens(view: EditorView): void {
    if (view.composing) return;
    const transaction = retokenize(this.tokenHost, view.state);
    if (!transaction) return;
    view.dispatch(transaction.setMeta("addToHistory", false));
  }

  private textOf(doc: Node): string {
    if (this.textCache?.doc !== doc) this.textCache = { doc, text: promptText(doc) };
    return this.textCache.text;
  }

  private snapshot(state: EditorState): PromptSnapshot {
    return { text: this.textOf(state.doc), selection: promptSelection(state) };
  }

  private handleTransaction = ({ transaction }: { transaction: Transaction }) => {
    const view = this.view;
    if (!view) return;
    if (transaction.docChanged) this.measureLines();
    if (this.settling) return;
    if (transaction.getMeta(PROGRAMMATIC_META)) {
      this.reported = this.snapshot(view.state);
      return;
    }
    if (view.composing) return;
    this.report(view);
  };

  private report(view: EditorView): void {
    const next = this.snapshot(view.state);
    const previous = this.reported;
    this.reported = next;
    if (next.text !== previous.text) this.props.onChangeText(next.text);
    if (!sameSelection(next.selection, previous.selection)) {
      this.props.onSelectionChange(next.selection);
    }
  }

  private finishComposition = () => {
    const view = this.view;
    if (!view || view.composing) return;
    this.settleComposition(view);
    // The caller already holds the text of a held replacement, so the composed text it replaces
    // is never reported.
    if (!this.held.some((work) => work.replacesText)) this.report(view);
    this.runHeld(view);
    this.readTokens(view);
  };

  /** Runs what the token extensions asked to settle, reporting only the document it leaves. */
  private settleComposition(view: EditorView): void {
    const settle = this.settlement;
    this.settlement = null;
    if (!settle) return;
    this.settling = true;
    try {
      settle(view);
    } finally {
      this.settling = false;
    }
  }

  private takeFocus(view: EditorView): void {
    view.focus();
    // Focusing does not scroll, so a long draft is brought to its caret here.
    this.dispatchProgrammatic(view, view.state.tr.scrollIntoView());
  }

  private runHeld(view: EditorView): void {
    for (const work of this.held.splice(0)) {
      if (this.view === view) work.run(view);
    }
  }

  /**
   * Programmatic work waits for a detached editor to attach, and for an open IME composition to
   * end so it cannot break it. A detached editor reports what the work leaves at once, so a caller
   * that reads before its next change builds on the work it already asked for.
   */
  private whenReady(work: HeldWork): void {
    const view = this.view;
    if (view && !view.composing) {
      work.run(view);
      return;
    }
    this.held.push(work);
    if (!view) this.reported = work.leaves(this.reported);
  }

  private loadWhenReady(text: string): void {
    const loaded = normalizeLineBreaks(text);
    this.whenReady({
      replacesText: true,
      leaves: () => ({ text: loaded, selection: endOf(loaded) }),
      run: (view) => this.load(view, text),
    });
  }

  private dispatchProgrammatic(view: EditorView, transaction: Transaction): void {
    transaction.setMeta(PROGRAMMATIC_META, true);
    if (view.hasFocus()) transaction.scrollIntoView();
    view.dispatch(transaction);
  }

  private replace(
    view: EditorView,
    rawText: string,
    rawSelection: PromptSelection,
    undoable: boolean,
  ): void {
    const { state } = view;
    const transaction = state.tr;
    const text = normalizeLineBreaks(rawText);
    const selection = normalizeSelection(rawText, rawSelection);
    const current = this.textOf(state.doc);
    const change = findTextChange(current, text);
    if (change) {
      const { from, to, insert } = documentChange({ doc: state.doc, text: current, change });
      transaction.replace(from, to, promptSlice(state.schema, insert));
      if (undoable) {
        markEdit(transaction, "replacing");
      } else {
        transaction.setMeta("addToHistory", false);
      }
    }
    transaction.setSelection(selectionAt(transaction.doc, selection));
    this.dispatchProgrammatic(view, transaction);
  }

  /** Shows `text` as a fresh document with no undo history. */
  private load(view: EditorView, text: string): void {
    const { state } = view;
    const loaded = normalizeLineBreaks(text);
    const doc = promptDocument(state.schema, loaded, this.tokensOf(loaded));
    view.updateState(
      EditorState.create({ doc, plugins: state.plugins, selection: TextSelection.atEnd(doc) }),
    );
    this.reported = this.snapshot(view.state);
    this.measureLines();
    // A focused editor shows the caret of the draft it just loaded.
    this.dispatchProgrammatic(view, view.state.tr);
  }

  private recordKeyDown(event: KeyboardEvent): void {
    this.pendingEnter = null;
    const isEnter = event.key === "Enter" && !isImeComposingKeyboardEvent(event);
    if (!isEnter) return;
    this.pendingEnter = { press: keyPressOf(event), applied: false };
  }

  private handleKeyDown(event: EngineKeyEvent): boolean {
    const view = this.view;
    if (!view) return false;
    if (!(event instanceof KeyboardEvent)) return this.replayKey(view, event.key);
    if (isImeComposingKeyboardEvent(event)) return false;
    return this.pressKey(view, keyPressOf(event));
  }

  /**
   * Some mobile browsers apply Enter and Backspace as edits of their own, and the engine replays
   * them as bare key events. A replayed Enter carries the modifiers of the key press, and one the
   * editor already applied as a line break does nothing more.
   */
  private replayKey(view: EditorView, key: string): boolean {
    if (key !== "Enter") return this.pressKey(view, { ...NO_MODIFIERS, key });
    const pending = this.pendingEnter;
    this.pendingEnter = null;
    if (pending?.applied) return true;
    return this.pressKey(view, pending?.press ?? { ...NO_MODIFIERS, key });
  }

  private pressKey(view: EditorView, press: KeyPress): boolean {
    let prevented = false;
    this.props.onKeyPress?.({
      ...press,
      snapshot: this.snapshot(view.state),
      preventDefault: () => {
        prevented = true;
      },
    });
    if (prevented) return true;
    const isEnterWithoutCommand = press.key === "Enter" && !hasCommandModifier(press);
    if (!isEnterWithoutCommand) return false;
    if (this.props.reserveEnter && !press.shiftKey) return true;
    return splitBlock(view.state, (transaction) => view.dispatch(transaction.scrollIntoView()));
  }

  /** A line break the browser would insert itself is a Shift+Enter, offered to the caller once. */
  private applyLineBreak(view: EditorView): void {
    const pending = this.pendingEnter;
    this.pressKey(view, pending?.press ?? { ...NO_MODIFIERS, key: "Enter", shiftKey: true });
    if (pending) pending.applied = true;
  }

  /**
   * Text with line breaks that the browser would insert itself, such as from a text service or
   * autofill, goes in as paragraphs over the range the browser names. The browser's own markup for
   * those breaks reads back with the caret in the wrong place, and the editor may not have read a
   * selection made just before the insert.
   */
  private handleBeforeInput(event: InputEvent): boolean {
    const view = this.view;
    if (!view || !view.editable || view.composing) return false;
    if (event.inputType === "insertLineBreak") {
      event.preventDefault();
      this.applyLineBreak(view);
      return true;
    }
    const isTextInsert =
      event.inputType === "insertText" || event.inputType === "insertReplacementText";
    const text = event.data ?? event.dataTransfer?.getData("text/plain") ?? "";
    if (!isTextInsert || !/[\r\n]/.test(text)) return false;
    event.preventDefault();
    const { state } = view;
    const transaction = state.tr.setSelection(targetSelection(view, event));
    view.dispatch(transaction.replaceSelection(promptSlice(state.schema, text)).scrollIntoView());
    return true;
  }

  private handlePaste(event: ClipboardEvent): boolean {
    const view = this.view;
    if (!view) return false;
    // A locked editor takes no pasted text or files.
    if (!view.editable) {
      event.preventDefault();
      return true;
    }
    const paste = readPaste(event.clipboardData);
    const { onPaste } = this.props;
    let inserted: string | null = paste.text;
    if (onPaste) inserted = onPaste(paste);
    event.preventDefault();
    if (!inserted) return true;
    const { state } = view;
    const transaction = state.tr
      .replaceSelection(promptSlice(state.schema, inserted))
      .scrollIntoView()
      .setMeta("uiEvent", "paste");
    view.dispatch(markEdit(transaction, "pasting"));
    return true;
  }

  /** Text dropped from outside is inserted as plain text, never parsed from its HTML. */
  private handleDrop(event: DragEvent): boolean {
    const view = this.view;
    // A drag that starts inside the editor is a move; the engine handles it.
    if (!view || view.dragging) return false;
    const text = event.dataTransfer?.getData("text/plain");
    if (!text) return false;
    event.preventDefault();
    const target = view.posAtCoords({ left: event.clientX, top: event.clientY });
    if (!view.editable || !target) return true;
    const { state } = view;
    const transaction = state.tr
      .setSelection(TextSelection.near(state.doc.resolve(target.pos)))
      .replaceSelection(promptSlice(state.schema, text))
      .scrollIntoView()
      .setMeta("uiEvent", "drop");
    // The browser drop is cancelled above, so nothing else moves focus to the editor.
    view.focus();
    view.dispatch(markEdit(transaction, "pasting"));
    return true;
  }

  private handleCopy(event: ClipboardEvent, { cut }: { cut: boolean }): boolean {
    const view = this.view;
    if (!view) return false;
    const { selection, doc } = view.state;
    if (selection.empty || !event.clipboardData) return false;
    event.clipboardData.setData("text/plain", textBetween(doc, selection.from, selection.to));
    event.preventDefault();
    if (cut && view.editable) {
      view.dispatch(view.state.tr.deleteSelection().scrollIntoView().setMeta("uiEvent", "cut"));
    }
    return true;
  }

  /** An empty prompt is marked so the placeholder shows. */
  private attributesFor(doc: Node): Record<string, string> {
    if (!isEmptyPrompt(doc)) return this.attributes;
    return { ...this.attributes, "data-empty": "" };
  }

  private measureLines(): void {
    const report = this.props.onRenderedLinesChange;
    const view = this.view;
    if (!report || !view) return;
    // A hidden editor, such as one in a retained inactive tab, has no layout; keep the last count.
    const bounds = view.dom.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0) return;
    const first = view.dom.firstElementChild;
    const last = view.dom.lastElementChild;
    if (!first || !last) return;
    const height = last.getBoundingClientRect().bottom - first.getBoundingClientRect().top;
    const lines = Math.max(1, Math.round(height / this.props.appearance.lineHeight));
    if (lines === this.renderedLines) return;
    this.renderedLines = lines;
    report(lines);
  }
}

/** Alt, Control or Command: a press that is a shortcut, not text. */
function hasCommandModifier(press: KeyPress): boolean {
  return press.altKey || press.ctrlKey || press.metaKey;
}

/** The selection an input event will edit: the range the browser names, else the editor's own. */
function targetSelection(view: EditorView, event: InputEvent): Selection {
  const [range] = event.getTargetRanges();
  if (!range) return view.state.selection;
  const { doc } = view.state;
  const from = doc.resolve(view.posAtDOM(range.startContainer, range.startOffset));
  const to = doc.resolve(view.posAtDOM(range.endContainer, range.endOffset));
  return TextSelection.between(from, to);
}
