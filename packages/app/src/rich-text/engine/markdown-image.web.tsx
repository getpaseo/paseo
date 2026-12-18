import type { AnyExtension } from "@tiptap/core";
import { NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from "@tiptap/react";
import type { ReactElement } from "react";
import type { MarkdownImage as MarkdownImageAttributes } from "../markdown/types";
import { MarkdownImage } from "./markdown-schema";
import type { MarkdownViewHost } from "./markdown-session.web";

// Images drawn by the caller, as the read-only preview draws them. The image stays one character of
// its paragraph: it is selected, deleted and moved as a whole, and its Markdown is never edited here.

function imageOf(attributes: Record<string, unknown>): MarkdownImageAttributes {
  return {
    src: typeof attributes.src === "string" ? attributes.src : "",
    alt: typeof attributes.alt === "string" ? attributes.alt : "",
    title: typeof attributes.title === "string" ? attributes.title : null,
  };
}

export function markdownImageView(host: MarkdownViewHost): AnyExtension {
  function ImageView({ node }: ReactNodeViewProps): ReactElement {
    return (
      <NodeViewWrapper as="span">{host.props().renderImage(imageOf(node.attrs))}</NodeViewWrapper>
    );
  }

  return MarkdownImage.extend({
    addNodeView() {
      return ReactNodeViewRenderer(ImageView, {
        as: "span",
        attrs: { contenteditable: "false" },
        update: ({ oldNode, newNode, updateProps }) => {
          if (!oldNode.sameMarkup(newNode)) updateProps();
          return true;
        },
      });
    },
  });
}
