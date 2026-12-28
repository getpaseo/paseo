import { createRequire } from "node:module";
import type MarkdownIt from "markdown-it";
import type { ProjectedTimelineRow } from "../../timeline-projection.js";

const require = createRequire(import.meta.url);
let markdown: MarkdownIt | undefined;

/** markdown-it loads with the first timeline search, not with the daemon. */
function loadMarkdownParser(): MarkdownIt {
  if (!markdown) {
    const Parser = require("markdown-it") as typeof MarkdownIt;
    markdown = new Parser({ html: false });
  }
  return markdown;
}

const NON_PLAIN_TEXT = /[^a-zA-Z0-9 ]/;

export const TIMELINE_SEARCH_PAGE_SIZE = 200;

export interface TimelineSearchLocation {
  seq: number;
  role: "user" | "assistant";
  count: number;
}

// Discovery is deliberately approximate. Only the client can verify displayed text, so
// `count` estimates rendered occurrences and the client replaces it with the rendered
// count once the message is on screen. Blocks are counted separately, and the Markdown
// source is never searched whole, because a match the client cannot highlight — across
// a block boundary, or on syntax the reader never sees — still inflates the total until
// navigation reaches that message and drops it.
function searchableBlocks(text: string): string[] {
  return loadMarkdownParser()
    .parse(text, {})
    .map((token) => {
      if (token.type === "inline") {
        return (token.children ?? [])
          .map((child) => {
            if (child.type === "text" || child.type === "code_inline") return child.content;
            if (child.type === "softbreak" || child.type === "hardbreak") return "\n";
            return "";
          })
          .join("");
      }
      if (token.type === "fence" || token.type === "code_block") return token.content;
      return "";
    })
    .filter(Boolean);
}

export function createTimelineSearchPattern(query: string): RegExp {
  const source = query
    .trim()
    .split(/\s+/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("\\s+");
  return new RegExp(source, "giu");
}

function countMatches(text: string, pattern: RegExp): number {
  let count = 0;
  for (const _ of text.matchAll(pattern)) count += 1;
  return count;
}

export function matchTimelineSearchRow(
  entry: ProjectedTimelineRow,
  pattern: RegExp,
): TimelineSearchLocation | null {
  const item = entry.item;
  if (item.type !== "user_message" && item.type !== "assistant_message") return null;
  const raw = item.text.includes("\r") ? item.text.replace(/\r/g, "") : item.text;
  let count = 0;
  if (item.type === "assistant_message" && NON_PLAIN_TEXT.test(raw)) {
    for (const block of searchableBlocks(raw)) count += countMatches(block, pattern);
  } else {
    count = countMatches(raw, pattern);
  }
  if (!count) return null;
  return {
    seq: entry.seqEnd,
    role: item.type === "user_message" ? "user" : "assistant",
    count,
  };
}
