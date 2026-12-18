import { Extension, type Editor } from "@tiptap/core";
import type { Node } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { NodeView, ViewMutationRecord } from "@tiptap/pm/view";
import { ReactRenderer } from "@tiptap/react";
import type { ReactElement } from "react";
import type { MarkdownBlockCorner } from "../markdown/types";
import type { MarkdownViewHost } from "./markdown-session.web";

// A corner the caller draws in every code block and quote, as the read-only preview draws its copy
// control there. The corner is outside the editable text: the editor neither selects, edits nor
// writes it, and events inside it are the caller's.

export const MARKDOWN_CORNER_CLASS = "paseo-markdown-corner";
/** The element that holds a quote's blocks, inside the quote. */
export const MARKDOWN_QUOTE_BODY_CLASS = "paseo-markdown-quote-body";

const CORNERS_KEY = new PluginKey("paseoMarkdownCorners");

interface CornerProps {
  host: MarkdownViewHost;
  corner: MarkdownBlockCorner;
}

function Corner({ host, corner }: CornerProps): ReactElement {
  return host.props().renderBlockCorner(corner);
}

interface CornerViewInput {
  node: Node;
  editor: Editor;
  host: MarkdownViewHost;
}

class CornerView implements NodeView {
  readonly dom: HTMLElement;
  readonly contentDOM: HTMLElement;
  private readonly corner: HTMLElement;
  private readonly renderer: ReactRenderer<unknown, CornerProps>;
  private readonly type: Node["type"];

  constructor({ node, editor, host }: CornerViewInput) {
    this.type = node.type;
    const kind = node.type.name === "codeBlock" ? "code" : "quote";
    this.dom = document.createElement(kind === "code" ? "pre" : "blockquote");
    this.contentDOM = document.createElement(kind === "code" ? "code" : "div");
    if (kind === "quote") this.contentDOM.className = MARKDOWN_QUOTE_BODY_CLASS;
    this.drawAsSchema(node);
    this.corner = document.createElement("div");
    this.corner.className = MARKDOWN_CORNER_CLASS;
    this.corner.contentEditable = "false";
    const contentDOM = this.contentDOM;
    this.renderer = new ReactRenderer(Corner, {
      editor,
      props: { host, corner: { kind, hovered: false, content: () => contentDOM } },
    });
    this.corner.append(this.renderer.element);
    // The text comes first, as the schema draws it: a copy of a quote reads a code block's fence and
    // language from a `<pre>` that starts with its `<code>`.
    this.dom.append(this.contentDOM, this.corner);
    this.dom.addEventListener("pointerenter", () => this.setHovered({ hovered: true }));
    this.dom.addEventListener("pointerleave", () => this.setHovered({ hovered: false }));
  }

  update(node: Node): boolean {
    if (node.type !== this.type) return false;
    this.drawAsSchema(node);
    return true;
  }

  stopEvent(event: Event): boolean {
    return event.target instanceof globalThis.Node && this.corner.contains(event.target);
  }

  ignoreMutation(mutation: ViewMutationRecord): boolean {
    if (mutation.type === "selection") return false;
    return this.corner.contains(mutation.target);
  }

  destroy(): void {
    this.renderer.destroy();
  }

  /**
   * Gives the block and its code the attributes the schema draws them with, such as the code surface
   * marker and the `language-` class of a fence.
   */
  private drawAsSchema(node: Node): void {
    const rendered = node.type.spec.toDOM?.(node);
    if (!Array.isArray(rendered)) return;
    setAttributes(this.dom, rendered[1]);
    const content = rendered[2];
    if (Array.isArray(content) && content[0] === "code") setAttributes(this.contentDOM, content[1]);
  }

  private setHovered({ hovered }: SetHoveredInput): void {
    const { corner } = this.renderer.props;
    if (corner.hovered === hovered) return;
    this.renderer.updateProps({ corner: { ...corner, hovered } });
  }
}

interface SetHoveredInput {
  hovered: boolean;
}

function isAttributes(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function setAttributes(element: HTMLElement, attributes: unknown): void {
  if (!isAttributes(attributes)) return;
  for (const [name, value] of Object.entries(attributes)) {
    if (typeof value === "string") element.setAttribute(name, value);
    else element.removeAttribute(name);
  }
}

export function markdownCorners(host: MarkdownViewHost): Extension {
  return Extension.create({
    name: "paseoMarkdownCorners",
    addProseMirrorPlugins() {
      const editor = this.editor;
      return [
        new Plugin({
          key: CORNERS_KEY,
          props: {
            nodeViews: {
              codeBlock: (node) => new CornerView({ node, editor, host }),
              blockquote: (node) => new CornerView({ node, editor, host }),
            },
          },
        }),
      ];
    },
  });
}
