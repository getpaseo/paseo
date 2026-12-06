import MarkdownIt from "markdown-it";
import { phrasePattern } from "@getpaseo/protocol/search/phrase-match";
import { setImmediate } from "node:timers/promises";
import type { AgentTimelineRow } from "../agent-timeline-store-types.js";
import { projectTimelineRows } from "../timeline-projection.js";

const markdown = new MarkdownIt({ html: false });
const PAGE_SIZE = 200;
interface SearchLocation {
  seq: number;
  role: "user" | "assistant";
  count: number;
}
interface SearchInput {
  rows: readonly AgentTimelineRow[];
  query: string;
  cursor?: number;
}

/** A displayed message that contains the query, as the timeline projection merges it. */
export interface TimelineMessageMatch {
  seq: number;
  role: "user" | "assistant";
  timestamp: string;
  /** Estimated rendered occurrences; see `searchableBlocks`. */
  count: number;
  /** The text a reader sees, one entry per rendered block. */
  blocks: string[];
}

// Discovery is deliberately approximate. Only the client can verify displayed text, so
// `count` estimates rendered occurrences and the client replaces it with the rendered
// count once the message is on screen. Blocks are counted separately, and the Markdown
// source is never searched whole, because a match the client cannot highlight — across
// a block boundary, or on syntax the reader never sees — still inflates the total until
// navigation reaches that message and drops it.
function searchableBlocks(text: string): string[] {
  return markdown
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

/**
 * What the matcher reads in a message: a prompt's literal text, or a reply's rendered blocks.
 * The message index stores the same text, so an indexed candidate is what the matcher would read.
 */
export function messageSearchBlocks(item: {
  type: "user_message" | "assistant_message";
  text: string;
}) {
  const raw = item.text.replace(/\r/g, "");
  return item.type === "assistant_message" ? searchableBlocks(raw) : [raw];
}

function countMatches(text: string, pattern: RegExp): number {
  let count = 0;
  for (const _ of text.matchAll(pattern)) count += 1;
  return count;
}

/**
 * The displayed messages that contain `pattern`, oldest first, from `cursor` on. Yields to the
 * event loop every few milliseconds so a long history never holds the daemon.
 */
export async function* matchTimelineMessages(input: {
  rows: readonly AgentTimelineRow[];
  pattern: RegExp;
  cursor?: number;
}): AsyncGenerator<TimelineMessageMatch> {
  const cursor = input.cursor ?? 0;
  let lastYield = performance.now();
  for (const entry of projectTimelineRows({ rows: input.rows, mode: "projected" })) {
    if (entry.seqEnd <= cursor) continue;
    const item = entry.item;
    if (item.type !== "user_message" && item.type !== "assistant_message") continue;
    const blocks = messageSearchBlocks(item);
    const count = blocks.reduce((sum, block) => sum + countMatches(block, input.pattern), 0);
    if (count) {
      yield {
        seq: entry.seqEnd,
        role: item.type === "user_message" ? "user" : "assistant",
        timestamp: entry.timestamp,
        count,
        blocks,
      };
    }
    if (performance.now() - lastYield >= 8) {
      await setImmediate();
      lastYield = performance.now();
    }
  }
}

export async function searchTimeline({ rows, query, cursor = 0 }: SearchInput) {
  const locations: SearchLocation[] = [];
  if (!query.trim()) return { locations, nextCursor: null };
  const pattern = phrasePattern(query);
  for await (const match of matchTimelineMessages({ rows, pattern, cursor })) {
    if (locations.length === PAGE_SIZE) {
      return { locations, nextCursor: locations[PAGE_SIZE - 1]!.seq };
    }
    locations.push({ seq: match.seq, role: match.role, count: match.count });
  }
  return { locations, nextCursor: null };
}
