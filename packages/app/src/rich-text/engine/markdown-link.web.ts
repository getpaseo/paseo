import { mergeAttributes, type AnyExtension } from "@tiptap/core";
import { DOMSerializer, type Mark, type Schema } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { MarkdownLink } from "./markdown-schema";
import type { MarkdownViewHost } from "./markdown-session.web";

// Links drawn with the caller's attributes. The browser follows a drawn `href` on its own, as on a
// middle click, so the caller decides which destination it may follow and in what form. What the
// editor copies, cuts and drags carries the document's own destination instead, so a link moved
// within the file keeps it.

const CLIPBOARD_KEY = new PluginKey("paseoMarkdownLinkClipboard");

function destinationOf(mark: Mark): string {
  const href: unknown = mark.attrs.href;
  return typeof href === "string" ? href : "";
}

/** The schema's clipboard HTML, with each link's `href` as the document holds it. */
function documentClipboardSerializer(schema: Schema): DOMSerializer {
  const drawn = DOMSerializer.fromSchema(schema);
  return new DOMSerializer(drawn.nodes, {
    ...drawn.marks,
    link: (mark) => {
      const title: unknown = mark.attrs.title;
      const attributes = typeof title === "string" ? { title } : {};
      return ["a", { ...attributes, href: destinationOf(mark) }, 0];
    },
  });
}

export function markdownLinkView(host: MarkdownViewHost): AnyExtension {
  return MarkdownLink.extend({
    renderHTML({ mark, HTMLAttributes }) {
      const attributes = mergeAttributes(
        this.options.HTMLAttributes,
        HTMLAttributes,
        { href: null },
        host.props().linkAttributes(destinationOf(mark)),
      );
      return ["a", attributes, 0];
    },

    // The editor holds any destination the file can name: the caller decides how each is drawn
    // and opened. A pasted link keeps its destination, as a link moved within the file must.
    parseHTML() {
      return [{ tag: "a[href]" }];
    },

    addProseMirrorPlugins() {
      const clipboardSerializer = documentClipboardSerializer(this.editor.schema);
      return [
        ...(this.parent?.() ?? []),
        new Plugin({ key: CLIPBOARD_KEY, props: { clipboardSerializer } }),
      ];
    },
  });
}
