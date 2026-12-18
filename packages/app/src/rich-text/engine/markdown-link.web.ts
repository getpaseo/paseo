import { mergeAttributes, type AnyExtension } from "@tiptap/core";
import { MarkdownLink } from "./markdown-schema";
import type { MarkdownViewHost } from "./markdown-session.web";

// Links drawn with the caller's attributes. The browser follows a drawn `href` on its own, as on a
// middle click, so the caller decides which destination it may follow and in what form.

export function markdownLinkView(host: MarkdownViewHost): AnyExtension {
  return MarkdownLink.extend({
    renderHTML({ mark, HTMLAttributes }) {
      const href: unknown = mark.attrs.href;
      const destination = typeof href === "string" ? href : "";
      const attributes = mergeAttributes(
        this.options.HTMLAttributes,
        HTMLAttributes,
        { href: null },
        host.props().linkAttributes(destination),
      );
      return ["a", attributes, 0];
    },
  });
}
