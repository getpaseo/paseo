import MarkdownIt from "markdown-it";
import { setImmediate } from "node:timers/promises";
import type { AgentTimelineRow } from "../agent-timeline-store-types.js";
import { projectTimelineRows } from "../timeline-projection.js";
import { normalizeSearchText, stripSearchCarriageReturns } from "./search-text.js";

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
  pageSize?: number;
}

const NON_PLAIN_TEXT_RE = /[^a-zA-Z0-9 ]/;
const NON_ASCII_RE = /[\u0080-\uffff]/;
const REGEX_META_RE = /[.*+?^${}()|[\]\\]/g;
const WHITESPACE_RE = /\s+/;

// Discovery is deliberately approximate. Only the client can verify displayed text, so
// `count` estimates rendered occurrences and the client replaces it with the rendered
// count once the message is on screen. Blocks are counted separately, and the Markdown
// source is never searched whole, because a match the client cannot highlight — across
// a block boundary, or on syntax the reader never sees — still inflates the total until
// navigation reaches that message and drops it.
function searchableBlocks(text: string): string[] {
  const tokens = markdown.parse(text, {});
  const blocks: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.type === "inline") {
      const children = token.children;
      if (!children || children.length === 0) continue;
      let block = "";
      for (let j = 0; j < children.length; j++) {
        const child = children[j]!;
        if (child.type === "text" || child.type === "code_inline") {
          block += child.content;
        } else if (child.type === "softbreak" || child.type === "hardbreak") {
          block += "\n";
        }
      }
      if (block.length > 0) {
        blocks.push(block);
      }
    } else if (token.type === "fence" || token.type === "code_block") {
      if (token.content.length > 0) {
        blocks.push(token.content);
      }
    }
  }
  return blocks;
}

function compileSearchQuery(trimmedQuery: string) {
  const rawTerms = trimmedQuery.split(WHITESPACE_RE);
  const escaped: string[] = [];
  const terms: string[] = [];
  for (let i = 0; i < rawTerms.length; i++) {
    const term = rawTerms[i]!;
    escaped.push(term.replace(REGEX_META_RE, "\\$&"));
    terms.push(term.toLowerCase());
  }
  const pattern = new RegExp(escaped.join("\\s+"), "giu");
  const asciiNeedle = terms.length === 1 && !NON_ASCII_RE.test(terms[0]!) ? terms[0]! : null;
  return { pattern, terms, asciiNeedle };
}

// A match needs every query term in one rendered block. Most messages contain
// none of the terms at all, so a case-folded substring check on the raw text
// skips the Markdown parse for those. The check is its own prefilter and is
// never counted: the parsed blocks still decide the count. Raw text keeps
// Markdown syntax and entities (`&amp;`), so decode the entities the renderer
// resolves and check each term, not the joined phrase, since terms may sit on
// opposite sides of formatting. A term split by inline markup (`he**l**lo`)
// misses this check; that is the accepted cost of skipping the parse.
function mayContainQuery(raw: string, terms: readonly string[]): boolean {
  const folded = normalizeSearchText(raw);
  for (let i = 0; i < terms.length; i++) {
    if (!folded.includes(terms[i]!)) return false;
  }
  return true;
}

function countMatches(text: string, pattern: RegExp, asciiNeedle: string | null = null): number {
  if (asciiNeedle !== null && !NON_ASCII_RE.test(text)) {
    const folded = text.toLowerCase();
    const step = asciiNeedle.length;
    let count = 0;
    let index = folded.indexOf(asciiNeedle);
    while (index !== -1) {
      count += 1;
      index = folded.indexOf(asciiNeedle, index + step);
    }
    return count;
  }
  let count = 0;
  pattern.lastIndex = 0;
  while (pattern.exec(text) !== null) {
    count += 1;
  }
  return count;
}

function countMessageMatches(
  raw: string,
  type: string,
  pattern: RegExp,
  asciiNeedle: string | null,
): number {
  // Single-line letters, digits, and spaces cannot introduce markup, and
  // stripping an indented code block's leading spaces cannot change a trimmed query.
  if (type === "assistant_message" && NON_PLAIN_TEXT_RE.test(raw)) {
    const blocks = searchableBlocks(raw);
    let count = 0;
    for (let i = 0; i < blocks.length; i++) {
      count += countMatches(blocks[i]!, pattern, asciiNeedle);
    }
    return count;
  }
  return countMatches(raw, pattern, asciiNeedle);
}

export async function searchTimeline({
  rows,
  query,
  cursor = 0,
  pageSize = PAGE_SIZE,
}: SearchInput) {
  const locations: SearchLocation[] = [];
  const trimmedQuery = query.trim();
  if (!trimmedQuery) return { locations, nextCursor: null };
  const { pattern, terms, asciiNeedle } = compileSearchQuery(trimmedQuery);
  let lastYield = performance.now();
  let inspected = 0;
  for (const entry of projectTimelineRows({ rows, mode: "projected" })) {
    const item = entry.item;
    const text =
      entry.seqEnd > cursor && (item.type === "user_message" || item.type === "assistant_message")
        ? item.text
        : undefined;
    const raw = text === undefined ? undefined : stripSearchCarriageReturns(text);
    const candidate = raw !== undefined && mayContainQuery(raw, terms);
    // Check the clock before parsing Markdown and periodically while scanning misses.
    if ((candidate || (++inspected & 31) === 0) && performance.now() - lastYield >= 8) {
      await setImmediate();
      lastYield = performance.now();
    }
    if (!candidate) continue;
    const count = countMessageMatches(raw, item.type, pattern, asciiNeedle);
    if (!count) continue;
    if (locations.length === pageSize) {
      return { locations, nextCursor: locations[pageSize - 1]!.seq };
    }
    locations.push({
      seq: entry.seqEnd,
      role: item.type === "user_message" ? "user" : "assistant",
      count,
    });
  }
  return { locations, nextCursor: null };
}
