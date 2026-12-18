import { Extension, type AnyExtension } from "@tiptap/core";
import type { Node } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from "@tiptap/react";
import type { ReactElement } from "react";
import type { MarkdownImage as MarkdownImageAttributes } from "../markdown/types";
import { MarkdownImage } from "./markdown-schema";
import type { MarkdownViewHost } from "./markdown-session.web";

// Images drawn by the caller, as the read-only preview draws them. The image stays one character of
// its paragraph: it is selected, deleted and moved as a whole, and its Markdown is never edited here.

const PLACEMENT_KEY = new PluginKey<DecorationSet>("paseoMarkdownImagePlacement");

/** Marks an image the read-only preview draws as a block. */
const STANDALONE = { standalone: true };

interface ImageOfInput {
  attributes: Record<string, unknown>;
  /** Drawn inside its line of text, not as a block alone on its line. */
  inline: boolean;
}

function imageOf({ attributes, inline }: ImageOfInput): MarkdownImageAttributes {
  return {
    src: typeof attributes.src === "string" ? attributes.src : "",
    alt: typeof attributes.alt === "string" ? attributes.alt : "",
    title: typeof attributes.title === "string" ? attributes.title : null,
    inline,
  };
}

function isStandalone(decorations: readonly Decoration[]): boolean {
  return decorations.some((decoration) => decoration.spec === STANDALONE);
}

/**
 * Images alone on their line: nothing but whitespace shares the line, which ends at a line break or
 * at the paragraph's edge. The read-only preview splits such a line into a paragraph of its own.
 */
function standaloneImages(doc: Node): DecorationSet {
  const decorations: Decoration[] = [];
  doc.descendants((node, position) => {
    if (!node.isTextblock) return true;
    let images: number[] = [];
    let shared = false;
    const endLine = () => {
      if (images.length === 1 && !shared) {
        decorations.push(Decoration.node(images[0], images[0] + 1, {}, STANDALONE));
      }
      images = [];
      shared = false;
    };
    node.forEach((child, offset) => {
      const start = position + 1 + offset;
      if (child.type.name === "image") {
        images.push(start);
      } else if (child.type.name === "hardBreak") {
        endLine();
      } else if (child.isText) {
        const lines = (child.text ?? "").split("\n");
        lines.forEach((line, index) => {
          if (index > 0) endLine();
          if (line.trim() !== "") shared = true;
        });
      } else {
        shared = true;
      }
    });
    endLine();
    return false;
  });
  return DecorationSet.create(doc, decorations);
}

/** Tells each image view whether its image stands alone on its line. */
export const markdownImagePlacement = Extension.create({
  name: "paseoMarkdownImagePlacement",
  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        key: PLACEMENT_KEY,
        state: {
          init: (_config, state) => standaloneImages(state.doc),
          apply: (tr, decorations) => {
            if (!tr.docChanged) return decorations;
            return standaloneImages(tr.doc);
          },
        },
        props: {
          decorations: (state) => PLACEMENT_KEY.getState(state),
        },
      }),
    ];
  },
});

export function markdownImageView(host: MarkdownViewHost): AnyExtension {
  function ImageView({ node, decorations }: ReactNodeViewProps): ReactElement {
    const image = imageOf({ attributes: node.attrs, inline: !isStandalone(decorations) });
    return <NodeViewWrapper as="span">{host.props().renderImage(image)}</NodeViewWrapper>;
  }

  return MarkdownImage.extend({
    addNodeView() {
      return ReactNodeViewRenderer(ImageView, {
        as: "span",
        attrs: { contenteditable: "false" },
        update: ({ oldNode, newNode, oldDecorations, newDecorations, updateProps }) => {
          const moved = isStandalone(oldDecorations) !== isStandalone(newDecorations);
          if (moved || !oldNode.sameMarkup(newNode)) updateProps();
          return true;
        },
      });
    },
  });
}
