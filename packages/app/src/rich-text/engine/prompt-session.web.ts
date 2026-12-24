import type { Editor, EditorOptions } from "@tiptap/core";
import { splitBlock } from "@tiptap/pm/commands";
import type { Node } from "@tiptap/pm/model";
import { EditorState, type Selection, TextSelection, type Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { StarterKit } from "@tiptap/starter-kit";
import { Mark, Node as EngineNode } from "@tiptap/core";
import { splitListItem, liftListItem } from "@tiptap/pm/schema-list";
import { isImeComposingKeyboardEvent } from "@/utils/keyboard-ime";
import { readPromptTokens, type PromptToken } from "../internal/prompt-text";
import { findTextChange, normalizeLineBreaks, normalizeSelection } from "../prompt/text-change";
import type {
  PromptEditorHandle,
  PromptEditorProps,
  PromptKeyEvent,
  PromptPaste,
  PromptSelection,
  PromptSnapshot,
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
  installPromptEditorStyles,
  PROMPT_EDITOR_CLASS,
  promptEditorStyle,
} from "./prompt-editor-styles.web";

// One mounted prompt editor: the engine instance, what the caller has been told, and the work held
// back while an IME composition is open.

// Marks a change the caller asked for through the handle. It is never reported back.
const PROGRAMMATIC_META = "paseoProgrammatic";

// Paragraphs of text and tokens, and undo history. Everything else the kit offers stays off.
const PROMPT_KIT = StarterKit.configure({
  document: false,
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

const PROMPT_DOCUMENT = EngineNode.create({
  name: "doc",
  topNode: true,
  content: "block+",
  addAttributes() {
    return { renderMarkdown: { default: false } };
  },
});
const MARKDOWN_KIT = StarterKit.configure({
  document: false,
  dropcursor: false,
  gapcursor: false,
  underline: false,
  trailingNode: false,
  strike: false,
  link: { openOnClick: false, autolink: false, markdownLinks: true },
});
const MARKDOWN_SOURCE = Mark.create({
  name: "markdownSource",
  renderHTML() {
    return ["span", 0];
  },
});

function promptExtensions(host: TokenHost, renderMarkdown: boolean) {
  return [
    renderMarkdown ? MARKDOWN_KIT : PROMPT_KIT,
    PROMPT_DOCUMENT,
    MARKDOWN_SOURCE,
    EditGrouping,
    TokenNode,
    TokenBehavior.configure({ host }),
  ];
}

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
  if (props.renderMarkdown) attributes["data-prompt-format"] = "markdown";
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
  private appliedDocumentKey: string;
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
    this.appliedDocumentKey = props.documentKey;
    this.reported = { text: props.initialText, selection: endOf(props.initialText) };
    this.attributes = editorAttributes(props);
    this.attributesKey = JSON.stringify(this.attributes);
    const tokenHost: TokenHost = {
      read: (text) => this.tokensOf(text),
      textOf: (doc) => this.textOf(doc),
      isComposing: () => this.view?.composing ?? false,
      afterComposition: (settle) => {
        this.settlement = settle;
      },
    };
    this.tokenHost = tokenHost;
    const initialText = normalizeLineBreaks(props.initialText);
    this.editorOptions = {
      extensions: promptExtensions(tokenHost, props.renderMarkdown === true),
      content: promptDocumentJSON(initialText, this.tokensOf(initialText), props.renderMarkdown),
      enableInputRules: props.renderMarkdown === true,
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
    // The prompt language may have changed while the editor was detached.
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
    if (props.resetKey !== this.appliedResetKey || props.documentKey !== this.appliedDocumentKey) {
      this.appliedResetKey = props.resetKey;
      this.appliedDocumentKey = props.documentKey;
      this.loadWhenReady(this.props.initialText);
    }
    // After a reload, so a new listener hears the count of the text it was passed with.
    if (props.onRenderedLinesChange !== previous.onRenderedLinesChange) {
      this.renderedLines = null;
      this.measureLines();
    }
    if (props.prompt !== previous.prompt) this.readTokens(view);
  }

  private tokensOf(text: string): readonly PromptToken[] {
    const { prompt } = this.props;
    if (!prompt) return [];
    return readPromptTokens(prompt, text, "editing");
  }

  /**
   * Reads the tokens again, as when the prompt language changes or a composition ends. Pills come
   * and go without an undo step of their own: undo still takes back the edit that last changed the
   * text.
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
    this.measureLines();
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
    if (state.doc.attrs.renderMarkdown) {
      const doc = promptDocument(state.schema, text, this.tokensOf(text), true);
      transaction.replaceWith(0, state.doc.content.size, doc.content);
      transaction.setSelection(selectionAt(transaction.doc, selection));
      if (undoable) markEdit(transaction, "replacing");
      else transaction.setMeta("addToHistory", false);
      this.dispatchProgrammatic(view, transaction);
      this.readTokens(view);
      return;
    }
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
    const doc = promptDocument(
      state.schema,
      loaded,
      this.tokensOf(loaded),
      this.props.renderMarkdown,
    );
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
    if (view.state.doc.attrs.renderMarkdown) {
      if (view.state.selection.$from.parent.type.name === "codeBlock") {
        view.dispatch(view.state.tr.insertText("\n").scrollIntoView());
        return true;
      }
      const item = view.state.schema.nodes.listItem;
      const dispatch = (transaction: Transaction) => view.dispatch(transaction.scrollIntoView());
      if (splitListItem([item])(view.state, dispatch) || liftListItem([item])(view.state, dispatch))
        return true;
    }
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
    if (transaction.selection.$from.parent.type.spec.code) {
      view.dispatch(transaction.insertText(text).scrollIntoView());
      return true;
    }
    view.dispatch(
      transaction
        .replaceSelection(promptSlice(state.schema, text, Boolean(state.doc.attrs.renderMarkdown)))
        .scrollIntoView(),
    );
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
    if (state.selection.$from.parent.type.spec.code) {
      view.dispatch(
        markEdit(
          state.tr.insertText(inserted).scrollIntoView().setMeta("uiEvent", "paste"),
          "pasting",
        ),
      );
      return true;
    }
    if (state.doc.attrs.renderMarkdown) {
      const parsed = promptDocument(state.schema, inserted, [], true);
      const paragraph = parsed.firstChild;
      const plainParagraph = parsed.childCount === 1 && paragraph?.type.name === "paragraph";
      let plainText = plainParagraph;
      paragraph?.forEach((child) => {
        if (!child.isText || child.marks.length) plainText = false;
      });
      if (plainText && paragraph) {
        view.dispatch(
          markEdit(
            state.tr.insertText(paragraph.textContent).scrollIntoView().setMeta("uiEvent", "paste"),
            "pasting",
          ),
        );
        return true;
      }
    }
    const transaction = state.tr
      .replaceSelection(
        promptSlice(state.schema, inserted, Boolean(state.doc.attrs.renderMarkdown)),
      )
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
      .replaceSelection(promptSlice(state.schema, text, Boolean(state.doc.attrs.renderMarkdown)))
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
    const copied = doc.attrs.renderMarkdown
      ? this.textOf(
          view.state.schema.nodes.doc.create({ renderMarkdown: true }, selection.content().content),
        )
      : textBetween(doc, selection.from, selection.to);
    event.clipboardData.setData("text/plain", copied);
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
