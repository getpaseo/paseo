import { Extension, Node as EngineNode, type Editor } from "@tiptap/core";
import type { Node, Slice } from "@tiptap/pm/model";
import {
  Plugin,
  PluginKey,
  TextSelection,
  type EditorState,
  type Transaction,
} from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import { NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from "@tiptap/react";
import type { ReactElement } from "react";
import type { PromptEditorProps, PromptToken, PromptTokenizer } from "../prompt/types";
import { markEdit } from "./edit-grouping.web";
import {
  isTokenNode,
  positionAt,
  positionOf,
  TOKEN_NODE,
  tokenAttributes,
  tokenAttributesOf,
  tokenSource,
  offsetOf,
  type TokenAttributes,
} from "./prompt-document.web";

// Tokens as pills. A token node holds a token's exact source text and hosts the pill the caller
// renders for it. Whenever the text changes, the document is rewritten so that exactly the
// caller's tokens are token nodes: in the same transaction group as the edit, so one undo step
// takes back both the edit and the pill it made.

type RenderToken = NonNullable<PromptEditorProps["renderToken"]>;

/** What the token extensions need from the editor that hosts them. */
export interface TokenHost {
  /** The caller's tokenizer. None shows the prompt as plain text. */
  tokenizer(): PromptTokenizer | undefined;
  renderToken(): RenderToken | undefined;
  textOf(doc: Node): string;
  /** An open IME composition is never rewritten; the host reads tokens again once it ends. */
  isComposing(): boolean;
  /**
   * Runs `settle` once the composition that just ended has been applied, before the host reports
   * its result or runs the edits that waited for it. The host runs it once, without reporting
   * the document it passes through.
   */
  afterComposition(settle: (view: EditorView) => void): void;
}

interface TokenNodeOptions {
  host: TokenHost | null;
}

interface PlacedToken {
  start: number;
  end: number;
  attributes: TokenAttributes;
}

/** The token nodes in `doc`, with their offsets in the prompt string. */
function placedTokens(doc: Node): PlacedToken[] {
  const placed: PlacedToken[] = [];
  doc.descendants((child, position) => {
    if (!isTokenNode(child)) return;
    const attributes = tokenAttributesOf(child);
    const start = offsetOf(doc, position);
    placed.push({ start, end: start + attributes.source.length, attributes });
  });
  return placed;
}

function tokenKey(token: PromptToken): string {
  return JSON.stringify([token.start, token.end, token.kind, token.label, token.title]);
}

function placedTokenKey(placed: PlacedToken): string {
  return tokenKey({ ...placed.attributes, start: placed.start, end: placed.end });
}

/** The prompt string and the tokens its tokenizer read in it. */
interface TokenRead {
  text: string;
  tokens: readonly PromptToken[];
}

/**
 * A transaction that makes exactly `tokens` token nodes, or null when they already are. Every step
 * keeps the prompt string as it is: a token node that is no longer a token goes back to its source
 * text, and the text of a new token becomes a token node.
 */
export function tokenizeTransaction(state: EditorState, read: TokenRead): Transaction | null {
  const { text, tokens } = read;
  const wanted = new Set(tokens.map(tokenKey));
  const kept = new Set<string>();
  const stale: PlacedToken[] = [];
  for (const placed of placedTokens(state.doc)) {
    const key = placedTokenKey(placed);
    if (wanted.has(key)) kept.add(key);
    else stale.push(placed);
  }
  const added = tokens.filter((token) => !kept.has(tokenKey(token)));
  if (stale.length === 0 && added.length === 0) return null;

  const transaction = state.tr;
  const { schema } = state;
  // From the end backwards, so each step leaves the positions before it as they were. Stale
  // tokens go first: afterwards no token node sits inside a range that becomes one.
  for (const placed of stale.toReversed()) {
    const position = positionAt(transaction.doc, { offset: placed.start, edge: "before" });
    transaction.replaceWith(
      position,
      position + 1,
      schema.text(placed.attributes.source, transaction.doc.nodeAt(position)?.marks),
    );
  }
  for (const token of added.toReversed()) {
    const from = positionOf(transaction.doc, token.start);
    const marks = transaction.doc.nodeAt(from)?.marks ?? transaction.doc.resolve(from).marks();
    transaction.replaceWith(
      from,
      positionOf(transaction.doc, token.end),
      schema.nodes[TOKEN_NODE].create(tokenAttributes(text, token), null, marks),
    );
  }
  return transaction;
}

/** Reads the tokens of `state` with the host's tokenizer and makes them token nodes. */
export function retokenize(host: TokenHost, state: EditorState): Transaction | null {
  const text = host.textOf(state.doc);
  const tokens = (host.tokenizer()?.(text) ?? []).filter((token) => {
    const position = positionOf(state.doc, token.start);
    const parent = state.doc.resolve(position).parent;
    const literalCode = state.doc.nodeAt(position)?.marks.some((mark) => mark.type.name === "code");
    return parent.type.name !== "codeBlock" && !literalCode;
  });
  return tokenizeTransaction(state, { text, tokens });
}

function isSelected(decorations: readonly Decoration[]): boolean {
  return decorations.some((decoration) => decoration.spec.selectedToken === true);
}

interface TokenViewProps extends ReactNodeViewProps {
  host: TokenHost | null;
}

function TokenView({ node, decorations, host }: TokenViewProps): ReactElement {
  const { kind, label, title } = tokenAttributesOf(node);
  const render = host?.renderToken();
  if (!render) return <NodeViewWrapper as="span">{label}</NodeViewWrapper>;
  const selected = isSelected(decorations);
  return (
    <NodeViewWrapper as="span">{render({ kind, label, title }, { selected })}</NodeViewWrapper>
  );
}

export const TokenNode = EngineNode.create<TokenNodeOptions>({
  name: TOKEN_NODE,
  group: "inline",
  inline: true,
  atom: true,
  // Not selectable on its own: arrow keys step over a pill in one press, and a pill shows as
  // selected only inside a selected range.
  selectable: false,
  draggable: false,

  addOptions() {
    return { host: null };
  },

  addAttributes() {
    return {
      source: { default: "", rendered: false },
      kind: { default: "file", rendered: false },
      label: { default: "", rendered: false },
      title: { default: "", rendered: false },
    };
  },

  extendNodeSchema(extension) {
    // Every way the engine reads text reads a token node as its source.
    if (extension.name !== TOKEN_NODE) return {};
    return { leafText: tokenSource };
  },

  parseHTML() {
    // Read back with its source only; the next read of the tokens gives it its pill again.
    return [
      {
        tag: "span[data-token-source]",
        getAttrs: (element) => ({ source: element.getAttribute("data-token-source") ?? "" }),
      },
    ];
  },

  renderHTML({ node }) {
    const source = tokenSource(node);
    return ["span", { "data-token-source": source }, source];
  },

  addNodeView() {
    const { host } = this.options;
    const HostedTokenView = (props: ReactNodeViewProps) => <TokenView {...props} host={host} />;
    return ReactNodeViewRenderer(HostedTokenView, {
      as: "span",
      attrs: ({ node }) => ({ "data-token-source": tokenSource(node), contenteditable: "false" }),
      // The engine handles every event on a pill the way it handles text.
      stopEvent: () => false,
      update: ({ oldNode, newNode, oldDecorations, newDecorations, updateProps }) => {
        const changed =
          !oldNode.sameMarkup(newNode) || isSelected(oldDecorations) !== isSelected(newDecorations);
        if (changed) updateProps();
        return true;
      },
    });
  },
});

/** Removes the pill beside an empty selection, in one key press. */
function deleteTokenBeside(editor: Editor, direction: "backward" | "forward"): boolean {
  const { state, view } = editor;
  const { selection } = state;
  if (!selection.empty) return false;
  const { $from } = selection;
  const token = direction === "backward" ? $from.nodeBefore : $from.nodeAfter;
  if (!isTokenNode(token)) return false;
  const deletion = state.tr;
  if (direction === "backward") {
    deletion.delete($from.pos - token.nodeSize, $from.pos);
  } else {
    deletion.delete($from.pos, $from.pos + token.nodeSize);
  }
  view.dispatch(deletion.scrollIntoView());
  return true;
}

/** Marks each pill inside a selected range as selected. */
function selectedTokens(state: EditorState): DecorationSet | null {
  const { from, to, empty } = state.selection;
  if (empty) return null;
  const decorations: Decoration[] = [];
  state.doc.nodesBetween(from, to, (node, position) => {
    if (!isTokenNode(node)) return true;
    if (position >= from && position + node.nodeSize <= to) {
      decorations.push(
        Decoration.node(position, position + node.nodeSize, {}, { selectedToken: true }),
      );
    }
    return false;
  });
  return DecorationSet.create(state.doc, decorations);
}

/** A selection that holds pills, taken out of the document for a composition to start at a caret. */
interface ClearedSelection {
  slice: Slice;
  from: number;
  /** The selection's head sat before its anchor, as after Shift+Left. */
  backward: boolean;
}

/**
 * A browser cannot compose over a selection that holds pills: it keeps the selection and drops the
 * composition. Removing the selection first lets the composition start at a caret. This reads what
 * would be removed, so a cancelled composition can give it back.
 */
function selectionHoldingTokens(view: EditorView): ClearedSelection | null {
  const { selection } = view.state;
  if (selection.empty) return null;
  let holdsToken = false;
  view.state.doc.nodesBetween(selection.from, selection.to, (node) => {
    if (isTokenNode(node)) holdsToken = true;
    return !holdsToken;
  });
  if (!holdsToken) return null;
  return {
    slice: selection.content(),
    from: selection.from,
    backward: selection.head < selection.anchor,
  };
}

function clearSelection(view: EditorView): void {
  view.dispatch(view.state.tr.deleteSelection().setMeta("addToHistory", false));
}

/** Puts a cleared selection back, selected, when its composition ended without committing text. */
function restoreClearedSelection(view: EditorView, cleared: ClearedSelection): void {
  const transaction = view.state.tr.replaceRange(cleared.from, cleared.from, cleared.slice);
  const end = cleared.from + cleared.slice.size;
  const [anchor, head] = cleared.backward ? [end, cleared.from] : [cleared.from, end];
  view.dispatch(
    transaction
      .setSelection(TextSelection.create(transaction.doc, anchor, head))
      .setMeta("addToHistory", false),
  );
}

/**
 * Makes a committed composition one undo step that gives the cleared selection back. The engine
 * has applied the committed text where the selection was by now. The original is put back without
 * a history step, then replaced by the committed text with one, so the step undone is exactly the
 * replacement. Leaves the document as it is when the committed text is not where it is expected.
 */
function commitOverClearedSelection(
  view: EditorView,
  cleared: ClearedSelection,
  committed: string,
  releaseHistory: () => void,
): void {
  if (view.isDestroyed || view.composing) return;
  const to = cleared.from + committed.length;
  const { doc, schema } = view.state;
  if (to > doc.content.size || doc.textBetween(cleared.from, to) !== committed) return;
  view.dispatch(
    view.state.tr.replaceRange(cleared.from, to, cleared.slice).setMeta("addToHistory", false),
  );
  releaseHistory();
  const replacement = view.state.tr.replaceWith(
    cleared.from,
    cleared.from + cleared.slice.size,
    schema.text(committed),
  );
  view.dispatch(
    markEdit(replacement.setSelection(TextSelection.create(replacement.doc, to)), "replacing"),
  );
}

interface TokenBehaviorOptions {
  host: TokenHost | null;
}

interface TokenBehaviorStorage {
  /**
   * True from the start of a composition over cleared pills until its outcome is settled. The
   * edits the engine reads from the browser meanwhile are not undo steps: the outcome is, or the
   * draft is as it was.
   */
  holdsHistory: boolean;
}

export const TokenBehavior = Extension.create<TokenBehaviorOptions, TokenBehaviorStorage>({
  name: "paseoTokenBehavior",
  // Ahead of the engine's own Backspace and Delete, which leave a pill to the browser.
  priority: 1000,

  addOptions() {
    return { host: null };
  },

  addStorage() {
    return { holdsHistory: false };
  },

  dispatchTransaction({ transaction, next }) {
    if (this.storage.holdsHistory) transaction.setMeta("addToHistory", false);
    next(transaction);
  },

  addKeyboardShortcuts() {
    return {
      Backspace: ({ editor }) => deleteTokenBeside(editor, "backward"),
      Delete: ({ editor }) => deleteTokenBeside(editor, "forward"),
    };
  },

  addProseMirrorPlugins() {
    const { host } = this.options;
    const { storage } = this;
    let cleared: ClearedSelection | null = null;
    const releaseHistory = () => {
      storage.holdsHistory = false;
    };
    return [
      new Plugin({
        key: new PluginKey("paseoTokens"),
        appendTransaction: (transactions, _oldState, state) => {
          // While a selection is cleared for a composition its neighbours may join into a token
          // that was never typed, so pills are read again only once the composition ends.
          if (!host || host.isComposing() || cleared) return null;
          if (!transactions.some((transaction) => transaction.docChanged)) return null;
          return retokenize(host, state);
        },
        props: {
          decorations: selectedTokens,
          handleDOMEvents: {
            compositionstart: (view) => {
              // Held before the deletion, so the text left around it is not read as tokens.
              cleared = selectionHoldingTokens(view);
              if (cleared) {
                storage.holdsHistory = true;
                clearSelection(view);
              }
              return false;
            },
            compositionend: (view, event) => {
              const finished = cleared;
              cleared = null;
              if (!finished) return false;
              // An empty composition committed nothing, so what it cleared is still the draft.
              if (event.data === "") restoreClearedSelection(view, finished);
              // The engine applies what the browser changed after this event.
              host?.afterComposition((settled) => {
                if (event.data !== "") {
                  commitOverClearedSelection(settled, finished, event.data, releaseHistory);
                }
                releaseHistory();
              });
              return false;
            },
          },
        },
      }),
    ];
  },
});
