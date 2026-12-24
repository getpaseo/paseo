import { fromMarkdown } from "mdast-util-from-markdown";
import type { Nodes, PhrasingContent } from "mdast";
import type { JSONContent } from "@tiptap/core";
import type { Node } from "@tiptap/pm/model";
import type { PromptToken } from "../internal/prompt-text";

interface MarkdownRead {
  text: string;
  /** Markdown offset for each editable document position. */
  offsets: number[];
  /** Editable document position for each Markdown offset, including generated delimiters. */
  positions: number[];
}

const reads = new WeakMap<Node, MarkdownRead>();

function inline(node: PhrasingContent, source: string): JSONContent[] {
  switch (node.type) {
    case "text": {
      const content: JSONContent[] = [];
      node.value.split("\n").forEach((text, index) => {
        if (index) content.push({ type: "hardBreak" });
        if (text) content.push({ type: "text", text });
      });
      return content;
    }
    case "strong":
    case "emphasis":
    case "link": {
      const types = { strong: "bold", emphasis: "italic", link: "link" };
      const mark = {
        type: types[node.type],
        attrs: node.type === "link" ? { href: node.url, title: node.title } : undefined,
      };
      const content = node.children.flatMap((child) => inline(child, source));
      for (const child of content) child.marks = [...(child.marks ?? []), mark];
      return content;
    }
    case "inlineCode":
      return node.value ? [{ type: "text", text: node.value, marks: [{ type: "code" }] }] : [];
    case "break":
      return [{ type: "hardBreak" }];
    case "image":
      return [
        {
          type: "text",
          text: source.slice(node.position?.start.offset, node.position?.end.offset),
          marks: [{ type: "markdownSource" }],
        },
      ];
    default:
      return [
        {
          type: "text",
          text: source.slice(node.position?.start.offset, node.position?.end.offset),
          marks: [{ type: "markdownSource" }],
        },
      ];
  }
}

function block(node: Nodes, source: string): JSONContent[] {
  switch (node.type) {
    case "root":
      return node.children.flatMap((child) => block(child, source));
    case "paragraph":
      return [
        { type: "paragraph", content: node.children.flatMap((child) => inline(child, source)) },
      ];
    case "heading":
      return [
        {
          type: "heading",
          attrs: { level: node.depth },
          content: node.children.flatMap((child) => inline(child, source)),
        },
      ];
    case "blockquote":
      return [
        { type: "blockquote", content: node.children.flatMap((child) => block(child, source)) },
      ];
    case "list":
      return [
        {
          type: node.ordered ? "orderedList" : "bulletList",
          attrs: node.ordered ? { start: node.start ?? 1 } : undefined,
          content: node.children.flatMap((child) => block(child, source)),
        },
      ];
    case "listItem":
      return [
        { type: "listItem", content: node.children.flatMap((child) => block(child, source)) },
      ];
    case "code":
      return [
        {
          type: "codeBlock",
          attrs: { language: node.lang },
          content: node.value ? [{ type: "text", text: node.value }] : [],
        },
      ];
    case "thematicBreak":
      return [{ type: "horizontalRule" }];
    case "html":
      return [
        {
          type: "paragraph",
          content: [{ type: "text", text: node.value, marks: [{ type: "markdownSource" }] }],
        },
      ];
    default:
      return [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: source.slice(node.position?.start.offset, node.position?.end.offset),
              marks: [{ type: "markdownSource" }],
            },
          ],
        },
      ];
  }
}

export function markdownDocumentJSON(
  text: string,
  tokens: readonly PromptToken[] = [],
): JSONContent {
  let markerCode = 0xe000;
  const tokenByMarker: Record<string, PromptToken> = {};
  let masked = text;
  for (const token of tokens.toReversed()) {
    while (text.includes(String.fromCharCode(markerCode))) markerCode++;
    const marker = String.fromCharCode(markerCode++);
    tokenByMarker[marker] = token;
    masked =
      masked.slice(0, token.start) +
      marker.repeat(token.end - token.start) +
      masked.slice(token.end);
  }
  const pattern =
    Object.keys(tokenByMarker)
      .map((marker) => `${marker}+`)
      .join("|") || "(?!)";
  const markers = new RegExp(pattern, "g");
  const content = block(fromMarkdown(masked), text);
  function restore(node: JSONContent) {
    if (node.type === "codeBlock") {
      for (const child of node.content ?? []) {
        child.text = child.text?.replace(markers, (match) => {
          const token = tokenByMarker[match[0]];
          return text.slice(token.start, token.end);
        });
      }
      return;
    }
    if (!node.content) return;
    const children: JSONContent[] = [];
    for (const child of node.content) {
      if (child.type !== "text" || !child.text) {
        restore(child);
        children.push(child);
        continue;
      }
      if (child.marks?.some((mark) => mark.type === "code")) {
        child.text = child.text.replace(markers, (match) => {
          const token = tokenByMarker[match[0]];
          return text.slice(token.start, token.end);
        });
        children.push(child);
        continue;
      }
      let start = 0;
      for (const match of child.text.matchAll(markers)) {
        if (match.index > start)
          children.push({
            type: "text",
            text: child.text.slice(start, match.index),
            marks: child.marks,
          });
        const token = tokenByMarker[match[0][0]];
        children.push({
          type: "promptToken",
          attrs: { ...token, source: text.slice(token.start, token.end) },
          marks: child.marks,
        });
        start = match.index + match[0].length;
      }
      if (start < child.text.length)
        children.push({ type: "text", text: child.text.slice(start), marks: child.marks });
    }
    node.content = children;
  }
  for (const node of content) restore(node);
  return {
    type: "doc",
    attrs: { renderMarkdown: true },
    content: content.length ? content : [{ type: "paragraph" }],
  };
}

interface MarkDelimiter {
  open: string;
  close: string;
}

function delimiters(node: Node): MarkDelimiter[] {
  return node.marks.flatMap((mark) => {
    switch (mark.type.name) {
      case "bold":
        return [{ open: "**", close: "**" }];
      case "italic":
        return [{ open: "*", close: "*" }];
      case "strike":
        return [{ open: "~~", close: "~~" }];
      case "code": {
        const longest = Array.from((node.text ?? "").matchAll(/`+/g)).reduce(
          (length, match) => Math.max(length, match[0].length),
          0,
        );
        const fence = "`".repeat(longest + 1);
        const value = node.text ?? "";
        const needsPadding =
          value.startsWith("`") ||
          value.endsWith("`") ||
          (value.startsWith(" ") && value.endsWith(" ") && value.trim().length > 0);
        const padding = needsPadding ? " " : "";
        return [{ open: fence + padding, close: padding + fence }];
      }
      case "link": {
        const url = String(mark.attrs.href)
          .replaceAll("\\", "\\\\")
          .replaceAll("(", "\\(")
          .replaceAll(")", "\\)")
          .replaceAll(" ", "%20");
        const title =
          typeof mark.attrs.title === "string"
            ? ` "${mark.attrs.title.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
            : "";
        return [{ open: "[", close: `](${url}${title})` }];
      }
      default:
        return [];
    }
  });
}

/** Serialization and its offset map share one traversal, so generated syntax never becomes input text. */
export function readMarkdown(doc: Node): MarkdownRead {
  const cached = reads.get(doc);
  if (cached) return cached;
  const offsets: number[] = [];
  const positions: number[] = [];
  let text = "";
  function generated(value: string, position: number) {
    for (let index = 0; index < value.length; index++) positions[text.length + index] ??= position;
    text += value;
    positions[text.length] ??= position;
  }
  function authored(value: string, position: number, atom = false, prefix = "", escape = false) {
    offsets[position] = text.length;
    for (let index = 0; index < value.length; index++) {
      const character = value[index];
      const atLineStart = index === 0 || value[index - 1] === "\n";
      const inlineSyntax = /[\\`*_[\]<>&]/.test(character);
      const blockSyntax = atLineStart && /[#>+\-=]/.test(character);
      const orderedList = character === "." && /^\d+$/.test(value.slice(0, index));
      if (escape && (inlineSyntax || blockSyntax || orderedList))
        generated("\\", atom ? position : position + index);
      positions[text.length] = atom
        ? position + Number(index * 2 >= value.length)
        : position + index;
      if (!atom) offsets[position + index] = text.length;
      text += character;
      if (character === "\n" && prefix) generated(prefix, position + index + 1);
    }
    offsets[position + (atom ? 1 : value.length)] = text.length;
    positions[text.length] = position + (atom ? 1 : value.length);
  }
  function children(node: Node, position: number, separator: string, prefix = "") {
    let active: MarkDelimiter[] = [];
    node.forEach((child, offset, index) => {
      if (index) generated(separator, position + offset);
      if (
        node.isTextblock &&
        !node.type.spec.code &&
        (child.isText || child.type.name === "promptToken")
      ) {
        const next = delimiters(child);
        let common = 0;
        while (
          common < active.length &&
          common < next.length &&
          active[common].open === next[common].open &&
          active[common].close === next[common].close
        )
          common++;
        active
          .slice(common)
          .toReversed()
          .forEach((mark) => generated(mark.close, position + offset));
        next.slice(common).forEach((mark) => generated(mark.open, position + offset));
        active = next;
        const literalCode = child.marks.some(
          (mark) => mark.type.name === "code" || mark.type.name === "markdownSource",
        );
        authored(
          child.isText ? (child.text ?? "") : String(child.attrs.source),
          position + offset,
          !child.isText,
          prefix,
          child.isText && !literalCode,
        );
      } else {
        active.toReversed().forEach((mark) => generated(mark.close, position + offset));
        active = [];
        write(child, position + offset, prefix);
      }
    });
    active.toReversed().forEach((mark) => generated(mark.close, position + node.content.size));
  }
  function write(node: Node, position: number, prefix = "") {
    if (node.isText || node.type.name === "promptToken") {
      const marks = delimiters(node);
      marks.forEach((mark) => generated(mark.open, position));
      authored(
        node.isText ? (node.text ?? "") : String(node.attrs.source),
        position,
        !node.isText,
        prefix,
      );
      marks.toReversed().forEach((mark) => generated(mark.close, position + node.nodeSize));
      return;
    }
    offsets[position] = text.length;
    const content = node.type.name === "doc" ? position : position + 1;
    switch (node.type.name) {
      case "doc":
        children(node, content, "\n\n");
        break;
      case "paragraph":
        generated(prefix, content);
        children(node, content, "", prefix.replace(/[^> ]/g, " "));
        break;
      case "heading":
        generated(prefix + "#".repeat(Number(node.attrs.level)) + " ", content);
        children(node, content, "", prefix);
        break;
      case "hardBreak":
        generated("\n" + prefix, position);
        break;
      case "bulletList":
        children(node, content, "\n", prefix + "- ");
        break;
      case "orderedList":
        node.forEach((item, offset, itemIndex) => {
          if (itemIndex) generated("\n", content + offset);
          write(item, content + offset, prefix + `${Number(node.attrs.start) + itemIndex}. `);
        });
        break;
      case "listItem":
        node.forEach((child, offset, itemIndex) => {
          const continued = prefix.replace(/[^> ]/g, " ");
          if (itemIndex) generated("\n" + continued.trimEnd() + "\n", content + offset);
          write(child, content + offset, itemIndex === 0 ? prefix : continued);
        });
        break;
      case "blockquote":
        children(node, content, "\n" + prefix + ">\n", prefix + "> ");
        break;
      case "codeBlock": {
        const longest = Array.from(node.textContent.matchAll(/`+/g)).reduce(
          (length, match) => Math.max(length, match[0].length),
          0,
        );
        const fence = "`".repeat(Math.max(3, longest + 1));
        generated(prefix + fence + (node.attrs.language ?? "") + "\n", content);
        generated(prefix, content);
        children(node, content, "", prefix);
        generated("\n" + prefix + fence, content + node.content.size);
        break;
      }
      case "horizontalRule":
        generated("---", position);
        break;
    }
    offsets[content + node.content.size] ??= text.length;
  }
  write(doc, 0);
  let last = 0;
  for (let position = 0; position <= doc.content.size; position++) {
    last = offsets[position] ?? last;
    offsets[position] = last;
  }
  const read = { text, offsets, positions };
  reads.set(doc, read);
  return read;
}
