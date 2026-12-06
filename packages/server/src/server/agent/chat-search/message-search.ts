import { setImmediate } from "node:timers/promises";
import type { AgentTimelineRow } from "../agent-timeline-store-types.js";
import { phrasePattern } from "@getpaseo/protocol/search/phrase-match";
import { matchTimelineMessages, type TimelineMessageMatch } from "./index.js";

/** Characters of context a preview keeps before its first match. */
const PREVIEW_LEAD = 16;
/**
 * A match starting within this many characters keeps the text's start. A narrow phone row with an
 * Archived badge shows about thirty characters, so the match stays on screen and the message
 * still reads from its beginning.
 */
const PREVIEW_KEEP_START = 20;
/** A preview's length before ellipses. Rows show one line; the rest is for wide windows. */
const PREVIEW_LENGTH = 160;
const ELLIPSIS = "…";

/** An agent whose stored messages can be searched, with when it last saw activity. */
export interface MessageSearchCandidate {
  agentId: string;
  /** Milliseconds since the epoch. No message of the agent is newer. */
  lastActivityAt: number;
}

/** A stored history as one search reads it: its rows and the epoch its seqs belong to. */
export interface MessageSearchHistory {
  epoch: string;
  rows: readonly AgentTimelineRow[];
}

export interface MessageSearchRange {
  start: number;
  length: number;
}

export interface MessageSearchHit {
  agentId: string;
  epoch: string;
  seq: number;
  role: "user" | "assistant";
  timestamp: string;
  /** The text around the first match, whitespace collapsed. */
  preview: string;
  /** Every occurrence inside `preview`, as UTF-16 offsets. */
  matches: MessageSearchRange[];
}

export interface MessageSearchResult {
  hits: MessageSearchHit[];
  /** Older matches may exist beyond the newest `limit`. */
  limited: boolean;
}

export class MessageSearchAbortedError extends Error {
  constructor() {
    super("Message search was superseded");
    this.name = "MessageSearchAbortedError";
  }
}

/**
 * The newest messages across `candidates` that contain `query`, newest first, using the same
 * matcher as chat find so a hit is always something chat find lands on.
 *
 * Candidates are read newest activity first, one history at a time. Once `limit` hits are held,
 * the search stops at the first candidate whose last activity is older than the oldest hit
 * held: none of its messages could displace one. A full scan only happens for a query that
 * matches fewer than `limit` messages.
 */
export async function searchAgentMessages(input: {
  query: string;
  candidates: readonly MessageSearchCandidate[];
  readHistory(agentId: string): Promise<MessageSearchHistory | null>;
  limit: number;
  signal?: AbortSignal;
}): Promise<MessageSearchResult> {
  if (!input.query.trim() || input.limit <= 0) return { hits: [], limited: false };
  const candidates = [...input.candidates].sort(
    (left, right) => right.lastActivityAt - left.lastActivityAt,
  );
  const pattern = phrasePattern(input.query);
  let hits: Array<MessageSearchHit & { at: number }> = [];
  let limited = false;
  for (const candidate of candidates) {
    if (input.signal?.aborted) throw new MessageSearchAbortedError();
    if (hits.length >= input.limit && candidate.lastActivityAt < hits[input.limit - 1]!.at) {
      limited = true;
      break;
    }
    const history = await input.readHistory(candidate.agentId);
    if (history) {
      for await (const match of matchTimelineMessages({ rows: history.rows, pattern })) {
        if (input.signal?.aborted) throw new MessageSearchAbortedError();
        const preview = buildMatchPreview(match, input.query);
        if (!preview) continue;
        hits.push({
          agentId: candidate.agentId,
          epoch: history.epoch,
          seq: match.seq,
          role: match.role,
          timestamp: match.timestamp,
          ...preview,
          at: Date.parse(match.timestamp) || 0,
        });
      }
      // A reply can share its prompt's millisecond; the later position is the newer message.
      hits.sort((left, right) => right.at - left.at || right.seq - left.seq);
      if (hits.length > input.limit) {
        hits = hits.slice(0, input.limit);
        limited = true;
      }
    }
    // Reading a history is synchronous; let other sessions run between them.
    await setImmediate();
  }
  return { hits: hits.map(({ at: _at, ...hit }) => hit), limited };
}

/**
 * One line of what a reader sees around the first match, with every occurrence in it marked.
 * Null when the matcher found the message on text the preview cannot show, which the shared
 * matcher never does today.
 */
export function buildMatchPreview(
  match: Pick<TimelineMessageMatch, "blocks">,
  query: string,
): { preview: string; matches: MessageSearchRange[] } | null {
  const text = match.blocks.join("\n").replace(/\s+/g, " ").trim();
  const first = phrasePattern(query).exec(text);
  if (!first) return null;
  let start = first.index <= PREVIEW_KEEP_START ? 0 : first.index - PREVIEW_LEAD;
  if (start > 0) {
    // Start on a word unless that would hide part of the match.
    const space = text.indexOf(" ", start);
    if (space !== -1 && space < first.index) start = space + 1;
  }
  let end = Math.min(text.length, Math.max(start + PREVIEW_LENGTH, first.index + first[0].length));
  if (isLowSurrogate(text.charCodeAt(start))) start += 1;
  if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1))) end -= 1;
  const prefix = start > 0 ? ELLIPSIS : "";
  const preview = `${prefix}${text.slice(start, end)}${end < text.length ? ELLIPSIS : ""}`;
  const matches = Array.from(preview.matchAll(phrasePattern(query)), (found) => ({
    start: found.index,
    length: found[0].length,
  }));
  return matches.length ? { preview, matches } : null;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}
