import {
  Extension,
  type AnyExtension,
  type Editor,
  type EditorEvents,
  type EditorOptions,
} from "@tiptap/core";
import type { Node } from "@tiptap/pm/model";
import { isHistoryTransaction } from "@tiptap/pm/history";
import { EditorState, Plugin, PluginKey, Selection } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import type { MarkdownEngineViewProps } from "../markdown/codec";
import { readMarkdown, writeBlock } from "./markdown-codec";
import {
  installMarkdownEditorStyles,
  MARKDOWN_EDITOR_CLASS,
  markdownEditorStyle,
} from "./markdown-editor-styles.web";
import { markdownCorners } from "./markdown-corners.web";
import { markdownImagePlacement, markdownImageView } from "./markdown-image.web";
import { markdownLinkView } from "./markdown-link.web";
import { markdownExtensions } from "./markdown-schema";

// One mounted Markdown editor: the engine instance, the revision of the source it shows, and a
// replacement held back while an IME composition is open.

/** What the editor's extensions read from the caller's latest props. */
export interface MarkdownViewHost {
  props(): MarkdownEngineViewProps;
}

const HIGHLIGHT_KEY = new PluginKey<DecorationSet>("paseoMarkdownHighlight");

type HighlightCode = NonNullable<MarkdownEngineViewProps["highlightCode"]>;

interface ColoredSpan {
  from: number;
  to: number;
  style: string;
}

/** The caller's colors for each code block, kept until its text or the highlighter changes. */
const highlightCache = new WeakMap<HighlightCode, WeakMap<Node, readonly ColoredSpan[]>>();

function coloredSpans(node: Node, highlight: HighlightCode): readonly ColoredSpan[] {
  let cache = highlightCache.get(highlight);
  if (!cache) {
    cache = new WeakMap();
    highlightCache.set(highlight, cache);
  }
  let spans = cache.get(node);
  if (!spans) {
    const language = typeof node.attrs.language === "string" ? node.attrs.language : null;
    spans = highlight(node.textContent, language).map((span) => ({
      from: span.from,
      to: span.to,
      style: `color: ${span.color}`,
    }));
    cache.set(node, spans);
  }
  return spans;
}

function highlightDocument(doc: Node, highlight: HighlightCode | undefined): DecorationSet {
  if (!highlight) return DecorationSet.empty;
  const decorations: Decoration[] = [];
  doc.descendants((node, position) => {
    if (node.type.name !== "codeBlock") return true;
    const start = position + 1;
    for (const span of coloredSpans(node, highlight)) {
      decorations.push(
        Decoration.inline(start + span.from, start + span.to, { style: span.style }),
      );
    }
    return false;
  });
  return DecorationSet.create(doc, decorations);
}

function codeHighlighting(host: MarkdownViewHost): Extension {
  return Extension.create({
    name: "paseoMarkdownHighlight",
    addProseMirrorPlugins() {
      return [
        new Plugin<DecorationSet>({
          key: HIGHLIGHT_KEY,
          state: {
            init: (_config, state) => highlightDocument(state.doc, host.props().highlightCode),
            apply: (tr, decorations) => {
              if (!tr.docChanged && !tr.getMeta(HIGHLIGHT_KEY)) return decorations;
              return highlightDocument(tr.doc, host.props().highlightCode);
            },
          },
          props: {
            decorations: (state) => HIGHLIGHT_KEY.getState(state),
          },
        }),
      ];
    },
  });
}

function saveShortcut(host: MarkdownViewHost): Extension {
  return Extension.create({
    name: "paseoMarkdownSave",
    addKeyboardShortcuts() {
      return {
        "Mod-s": () => {
          host.props().onSave();
          return true;
        },
      };
    },
  });
}

function editorExtensions(host: MarkdownViewHost): AnyExtension[] {
  return [
    ...markdownExtensions({ image: markdownImageView(host), link: markdownLinkView(host) }),
    markdownImagePlacement,
    markdownCorners(host),
    codeHighlighting(host),
    saveShortcut(host),
  ];
}

/** Canonical Markdown of a top-level node, kept while the node is unchanged. */
const canonicalCache = new WeakMap<Node, string>();

function canonicalOf(node: Node): string {
  let canonical = canonicalCache.get(node);
  if (canonical === undefined) {
    canonical = writeBlock(node.toJSON());
    canonicalCache.set(node, canonical);
  }
  return canonical;
}

/**
 * The document as blocks of canonical Markdown. An empty paragraph, as Enter leaves behind, writes
 * nothing. A keystroke changes one top-level node, so it writes one block.
 */
function blocksOf(doc: Node): string[] {
  const blocks: string[] = [];
  doc.forEach((node) => {
    const canonical = canonicalOf(node);
    if (canonical !== "") blocks.push(canonical);
  });
  return blocks;
}

/** An empty paragraph to type into. */
const EMPTY_CONTENT = [{ type: "paragraph" }];

/** The editor's document for LF Markdown, or an empty paragraph to type into. */
function documentFor(view: EditorView, source: string): Node {
  const nodes = readMarkdown(source)?.nodes ?? [];
  const content = nodes.length > 0 ? nodes : EMPTY_CONTENT;
  return view.state.schema.nodeFromJSON({ type: "doc", content });
}

/** The link under a pointer event inside the editor. */
function linkUnder(view: EditorView, event: MouseEvent): HTMLAnchorElement | null {
  if (!(event.target instanceof Element)) return null;
  const anchor = event.target.closest("a");
  if (!anchor || !view.dom.contains(anchor)) return null;
  return anchor;
}

/**
 * The destination of `anchor` as the document holds it, or null for a link with none. The drawn
 * `<a>` carries the caller's form of it, or none, so it is not read.
 */
function destinationOf(view: EditorView, anchor: HTMLAnchorElement): string | null {
  const text = view.state.doc.nodeAt(view.posAtDOM(anchor, 0));
  const link = text?.marks.find((mark) => mark.type.name === "link");
  const href: unknown = link?.attrs.href;
  return typeof href === "string" && href !== "" ? href : null;
}

export class MarkdownViewSession implements MarkdownViewHost {
  readonly editorOptions: Partial<EditorOptions>;
  private current: MarkdownEngineViewProps;
  private editor: Editor | null = null;
  /** The revision the attached editor shows. */
  private shownRevision: number | null = null;
  private style: string;

  constructor(props: MarkdownEngineViewProps) {
    this.current = props;
    this.style = markdownEditorStyle(props.appearance);
    this.editorOptions = {
      extensions: editorExtensions(this),
      // The source is loaded when the editor attaches, before the first paint, so an editor the
      // engine builds again starts from the latest revision too.
      enableInputRules: false,
      enablePasteRules: false,
      editorProps: {
        attributes: () => this.attributes(),
        handleDOMEvents: {
          click: (view, event) => this.handleClick(view, event),
          contextmenu: (view, event) => this.handleContextMenu(view, event),
          compositionend: () => {
            // The engine applies the committed text after this event; replace after it has.
            setTimeout(this.showLatest, 0);
            return false;
          },
        },
      },
    };
  }

  props(): MarkdownEngineViewProps {
    return this.current;
  }

  attach(editor: Editor): () => void {
    installMarkdownEditorStyles();
    this.editor = editor;
    this.shownRevision = null;
    editor.on("update", this.handleUpdate);
    this.showLatest();
    return () => {
      editor.off("update", this.handleUpdate);
      this.editor = null;
    };
  }

  update(props: MarkdownEngineViewProps): void {
    const previous = this.current;
    this.current = props;
    const view = this.editor?.view;
    if (!view) return;
    const style = markdownEditorStyle(props.appearance);
    if (style !== this.style) {
      this.style = style;
      view.setProps({});
    }
    if (props.highlightCode !== previous.highlightCode) {
      view.dispatch(view.state.tr.setMeta(HIGHLIGHT_KEY, true));
    }
    this.showLatest();
  }

  private attributes(): Record<string, string> {
    const attributes: Record<string, string> = {
      class: MARKDOWN_EDITOR_CLASS,
      role: "textbox",
      "aria-multiline": "true",
      dir: "auto",
      spellcheck: "false",
      style: this.style,
    };
    if (this.current.testID) attributes["data-testid"] = this.current.testID;
    return attributes;
  }

  /**
   * Shows the latest revision if the editor shows an older one. A new document clears undo history
   * and keeps the scroll position and, as near as it can, the caret. An open composition is never
   * replaced; the replacement waits for it to end.
   */
  private readonly showLatest = (): void => {
    const view = this.editor?.view;
    const { source, revision, onLoad } = this.current;
    if (!view || revision === this.shownRevision || view.composing) return;
    const doc = documentFor(view, source);
    const caret = Math.min(view.state.selection.from, doc.content.size);
    view.updateState(
      EditorState.create({
        doc,
        plugins: view.state.plugins,
        selection: Selection.near(doc.resolve(caret)),
      }),
    );
    this.shownRevision = revision;
    onLoad(blocksOf(doc));
  };

  private readonly handleUpdate = ({ editor, transaction }: EditorEvents["update"]): void => {
    const blocks = blocksOf(editor.state.doc);
    if (isHistoryTransaction(transaction)) {
      this.current.onBlocksRestore(blocks);
      return;
    }
    this.current.onBlocksChange(blocks);
  };

  /** A right click on a link opens the caller's menu for it, when it has one. */
  private handleContextMenu(view: EditorView, event: MouseEvent): boolean {
    const anchor = linkUnder(view, event);
    if (!anchor) return false;
    const href = destinationOf(view, anchor);
    if (href === null) return false;
    const point = { x: event.pageX, y: event.pageY };
    if (!this.current.onLinkContextMenu(href, point)) return false;
    event.preventDefault();
    return true;
  }

  /** A click places the caret in a link; Cmd/Ctrl+click opens it. */
  private handleClick(view: EditorView, event: MouseEvent): boolean {
    const anchor = linkUnder(view, event);
    if (!anchor) return false;
    // The browser would follow the link on its own, even one with no destination.
    event.preventDefault();
    if (!event.metaKey && !event.ctrlKey) return false;
    const href = destinationOf(view, anchor);
    if (href === null) return false;
    this.current.onOpenLink(href);
    return true;
  }
}
