import { mergeAttributes, type AnyExtension } from "@tiptap/core";
import { MARKDOWN_LINK_DESTINATION_ATTRIBUTE } from "../markdown/types";
import { MarkdownLink } from "./markdown-schema";
import type { MarkdownViewHost } from "./markdown-session.web";

// Links drawn with the caller's attributes. The browser follows a drawn `href` on its own, as on a
// middle click, and the clipboard hands it to other apps, so the caller decides which destination
// either may follow and in what form. The destination as the file names it is drawn beside it, so a
// link copied, cut or dragged within the editor keeps it.

export function markdownLinkView(host: MarkdownViewHost): AnyExtension {
  return MarkdownLink.extend({
    addAttributes() {
      const attributes = this.parent?.() ?? {};
      return {
        ...attributes,
        href: {
          ...attributes.href,
          parseHTML: (element) =>
            element.getAttribute(MARKDOWN_LINK_DESTINATION_ATTRIBUTE) ??
            element.getAttribute("href"),
        },
      };
    },

    renderHTML({ mark, HTMLAttributes }) {
      const href: unknown = mark.attrs.href;
      const destination = typeof href === "string" ? href : "";
      const attributes = mergeAttributes(
        this.options.HTMLAttributes,
        HTMLAttributes,
        { href: null },
        host.props().linkAttributes(destination),
        { [MARKDOWN_LINK_DESTINATION_ATTRIBUTE]: destination },
      );
      return ["a", attributes, 0];
    },

    // The editor holds any destination the file can name: the caller decides how each is drawn
    // and opened. A pasted link keeps its destination, as a link moved within the file must.
    parseHTML() {
      return [{ tag: `a[${MARKDOWN_LINK_DESTINATION_ATTRIBUTE}]` }, { tag: "a[href]" }];
    },
  });
}
