import { fromMarkdown } from "mdast-util-from-markdown";
import type { PhrasingContent } from "mdast";

export interface ReplyMedia {
  kind: "image" | "video";
  source: string;
  label: string;
  start: number;
  end: number;
}

const mediaExtension =
  /\.(mp4|m4v|mov|webm|png|jpe?g|gif|webp|avif|heic|heif|bmp|tiff?)(?=$|[?#)>\s])/i;
const explicitPath = /^(?:https:\/\/|file:\/|~?\/|[a-z]:[\\/])/i;

function destination(node: PhrasingContent) {
  if (node.type === "image") return { source: node.url, label: node.alt ?? "" };
  if (node.type === "link") {
    const child = node.children[0];
    return { source: node.url, label: child?.type === "text" ? child.value : "" };
  }
  return null;
}

// A media destination on its own line gets a preview. Leave links in prose, fenced
// examples and commands alone. Only explicit paths qualify without Markdown syntax.
export function replyMedia(text: string): ReplyMedia[] {
  if (!mediaExtension.test(text)) return [];
  const media: ReplyMedia[] = [];
  function add(source: string, label: string, start: number, end: number) {
    if (/[\n\r<>]/.test(source) || source.includes("\0")) return;
    if (/^[a-z][a-z0-9+.-]*:/i.test(source) && !explicitPath.test(source)) return;
    const path = source.split(/[?#]/, 1)[0]!;
    const extension = mediaExtension.exec(path);
    if (!extension || extension.index + extension[0].length !== path.length) return;
    const next = text.indexOf("\n", end);
    if (
      text.slice(text.lastIndexOf("\n", start - 1) + 1, start).trim() ||
      text.slice(end, next === -1 ? text.length : next).trim()
    )
      return;
    media.push({
      kind: /^(mp4|m4v|mov|webm)$/i.test(extension[1]!) ? "video" : "image",
      source,
      label,
      start,
      end,
    });
  }
  for (const paragraph of fromMarkdown(text).children) {
    if (paragraph.type !== "paragraph") continue;
    for (const node of paragraph.children) {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) continue;
      const link = destination(node);
      if (link) add(link.source, link.label, start, end);
      if (node.type !== "text") continue;
      let offset = start;
      for (const line of text.slice(start, end).split("\n")) {
        const path = line.trim();
        if (explicitPath.test(path)) add(path, "", offset, offset + line.length);
        offset += line.length + 1;
      }
    }
  }
  return media;
}
