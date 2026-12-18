import { diff3Merge } from "node-diff3";
import type { MarkdownBlock, MarkdownCodec, ParsedMarkdown } from "./codec";

/** What an edit writes: the new body and the baseline the next edit compares against. */
export interface MarkdownWrite {
  /** The body in LF. */
  text: string;
  /** The body in LF, attributed block by block. */
  baseline: ParsedMarkdown;
}

const BLOCK_SEPARATOR = "\n\n";

/**
 * Writes the editor's blocks over the baseline's source. Blocks the editor did not change keep
 * their bytes. A changed block keeps the source formatting of the parts the user did not touch when
 * that provably parses to what the editor holds, and is written in canonical form otherwise.
 * Parses only the changed blocks and their neighbours.
 */
export interface ReconcileMarkdownInput {
  codec: MarkdownCodec;
  baseline: ParsedMarkdown;
  /** Canonical Markdown of every top-level block the editor holds. */
  blocks: readonly string[];
}

export function reconcileMarkdown({
  codec,
  baseline,
  blocks,
}: ReconcileMarkdownInput): MarkdownWrite {
  const ending = baseline.blocks.at(-1)?.separator ?? "";
  const previous = withoutEnding(baseline.blocks);
  const { start, previousEnd, nextEnd } = findChangedRange(previous, blocks);
  const written: MarkdownBlock[] = [];
  for (let index = start; index < nextEnd; index += 1) {
    const original = index < previousEnd ? previous[index] : null;
    written.push(rewriteBlock({ codec, original, canonical: blocks[index] }));
  }
  const output = [...previous.slice(0, start), ...written, ...previous.slice(previousEnd)];
  const placed = placeEnding({ blocks: output, ending });
  for (let index = start; index < start + written.length; index += 1) {
    settleInPlace({ codec, blocks: placed, index });
  }
  const closedGap = written.length === 0 && start > 0 && start < placed.length;
  if (closedGap) setApart(placed, start - 1);
  const next: ParsedMarkdown = { leading: baseline.leading, blocks: placed };
  return { text: joinMarkdown(next), baseline: next };
}

/** The body exactly as `parsed` attributes it. */
function joinMarkdown(parsed: ParsedMarkdown): string {
  let text = parsed.leading;
  for (const block of parsed.blocks) text += block.source + block.separator;
  return text;
}

interface ChangedRange {
  start: number;
  /** End of the changed blocks in the baseline, exclusive. */
  previousEnd: number;
  /** End of the changed blocks in the editor's list, exclusive. */
  nextEnd: number;
}

function findChangedRange(
  previous: readonly MarkdownBlock[],
  next: readonly string[],
): ChangedRange {
  let start = 0;
  while (
    start < previous.length &&
    start < next.length &&
    previous[start].canonical === next[start]
  ) {
    start += 1;
  }
  let previousEnd = previous.length;
  let nextEnd = next.length;
  while (
    previousEnd > start &&
    nextEnd > start &&
    previous[previousEnd - 1].canonical === next[nextEnd - 1]
  ) {
    previousEnd -= 1;
    nextEnd -= 1;
  }
  return { start, previousEnd, nextEnd };
}

/**
 * The document's final separator, such as its last newline or the lack of one, belongs to the end
 * of the document, not to the block that happens to be last. While the blocks change it is empty.
 */
function withoutEnding(blocks: readonly MarkdownBlock[]): readonly MarkdownBlock[] {
  if (blocks.length === 0) return blocks;
  const last = blocks[blocks.length - 1];
  return [...blocks.slice(0, -1), { ...last, separator: "" }];
}

/** Puts the document's ending after the last block and sets every other block apart. */
interface PlaceEndingInput {
  blocks: readonly MarkdownBlock[];
  /** What follows the last block, such as the final line feed. */
  ending: string;
}

function placeEnding({ blocks, ending }: PlaceEndingInput): MarkdownBlock[] {
  return blocks.map((block, index) => {
    if (index === blocks.length - 1) return { ...block, separator: ending };
    if (block.separator !== "") return block;
    return { ...block, separator: BLOCK_SEPARATOR };
  });
}

interface RewriteBlockInput {
  codec: MarkdownCodec;
  /** The block as the file had it, or null for a new block. */
  original: MarkdownBlock | null;
  canonical: string;
}

function rewriteBlock({ codec, original, canonical }: RewriteBlockInput): MarkdownBlock {
  if (!original) return { source: canonical, separator: BLOCK_SEPARATOR, canonical };
  const merged = mergeBlockSource({
    base: original.canonical,
    ours: original.source,
    theirs: canonical,
  });
  const source = parsesToBlock({ codec, source: merged, canonical }) ? merged : canonical;
  return { source, separator: original.separator, canonical };
}

interface ParsesToBlockInput {
  codec: MarkdownCodec;
  source: string;
  canonical: string;
}

function parsesToBlock({ codec, source, canonical }: ParsesToBlockInput): boolean {
  const parsed = codec.parse(source);
  if (!parsed || parsed.leading !== "" || parsed.blocks.length !== 1) return false;
  const [block] = parsed.blocks;
  return block.source === source && block.canonical === canonical;
}

/**
 * A block is only safe in its place if it still parses as itself next to its neighbours: a
 * paragraph can turn the next line into a heading underline, a list can absorb what follows.
 * Otherwise the block is written in canonical form, apart from its neighbours. A block before it
 * that never ends, such as a fence left open at the end of the file, would still take it in; that
 * block is written in canonical form too, which closes it.
 */
interface SettleInPlaceInput extends HoldsInPlaceInput {
  /** Rewritten in place. */
  blocks: MarkdownBlock[];
}

function settleInPlace({ codec, blocks, index }: SettleInPlaceInput): void {
  if (holdsInPlace({ codec, blocks, index })) return;
  blocks[index] = inCanonicalForm(blocks, index);
  if (index === 0) return;
  setApart(blocks, index - 1);
  if (holdsInPlace({ codec, blocks, index })) return;
  blocks[index - 1] = inCanonicalForm(blocks, index - 1);
}

function inCanonicalForm(blocks: readonly MarkdownBlock[], index: number): MarkdownBlock {
  const block = blocks[index];
  return {
    source: block.canonical,
    separator: separatedBlock({ separator: block.separator, isLast: index === blocks.length - 1 }),
    canonical: block.canonical,
  };
}

/** Ends the block with a blank line, so the next block cannot continue it. */
function setApart(blocks: MarkdownBlock[], index: number): void {
  const block = blocks[index];
  if (block.separator.includes(BLOCK_SEPARATOR)) return;
  blocks[index] = { ...block, separator: BLOCK_SEPARATOR };
}

interface SeparatedBlockInput {
  separator: string;
  /** The last block keeps whatever ends the file. */
  isLast: boolean;
}

function separatedBlock({ separator, isLast }: SeparatedBlockInput): string {
  if (isLast || separator.includes(BLOCK_SEPARATOR)) return separator;
  return BLOCK_SEPARATOR;
}

interface HoldsInPlaceInput {
  codec: MarkdownCodec;
  blocks: readonly MarkdownBlock[];
  index: number;
}

function holdsInPlace({ codec, blocks, index }: HoldsInPlaceInput): boolean {
  const neighbourhood: MarkdownBlock[] = [];
  if (index > 0) neighbourhood.push(blocks[index - 1]);
  neighbourhood.push(blocks[index]);
  if (index < blocks.length - 1) neighbourhood.push(blocks[index + 1]);
  const last = neighbourhood.length - 1;
  let text = "";
  neighbourhood.forEach((neighbour, position) => {
    text += neighbour.source;
    if (position < last) text += neighbour.separator;
  });
  const parsed = codec.parse(text);
  if (!parsed || parsed.leading !== "" || parsed.blocks.length !== neighbourhood.length) {
    return false;
  }
  return parsed.blocks.every(
    (parsedBlock, position) =>
      parsedBlock.source === neighbourhood[position].source &&
      parsedBlock.canonical === neighbourhood[position].canonical,
  );
}

type Tokenize = (text: string) => string[];

const WORD_TOKEN = /\s+|[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu;

/** Lines, then words, then characters: each level only refines what the coarser one left in conflict. */
const MERGE_LEVELS: readonly Tokenize[] = [
  (text) => text.split(/(?<=\n)/),
  (text) => text.match(WORD_TOKEN) ?? [],
  (text) => Array.from(text),
];

/**
 * Three-way merge of a block: the user's change (base to theirs) applied to the file's own
 * formatting (ours). Where both sides changed the same characters, the user's text wins.
 */
export interface MergeBlockSourceInput {
  base: string;
  ours: string;
  theirs: string;
  /** Index into the merge levels; the top level is lines. */
  level?: number;
}

export function mergeBlockSource({ base, ours, theirs, level = 0 }: MergeBlockSourceInput): string {
  const tokenize = MERGE_LEVELS[level];
  const regions = diff3Merge(tokenize(ours), tokenize(base), tokenize(theirs));
  let merged = "";
  for (const region of regions) {
    if (region.ok) {
      merged += region.ok.join("");
      continue;
    }
    const conflict = {
      base: joinTokens(region.conflict.o),
      ours: joinTokens(region.conflict.a),
      theirs: joinTokens(region.conflict.b),
    };
    if (level === MERGE_LEVELS.length - 1) {
      merged += resolveConflict(conflict);
      continue;
    }
    merged += mergeBlockSource({ ...conflict, level: level + 1 });
  }
  return merged;
}

function joinTokens(tokens: readonly string[]): string {
  return tokens.join("");
}

interface MergeConflict {
  base: string;
  ours: string;
  theirs: string;
}

/**
 * The last resort, on characters. diff3 calls an insertion that touches the other side's change a
 * conflict, such as typing at the end of `_word_` where the canonical text has `*word*`. When one
 * side only added text before or after the base, both changes apply. Otherwise the user's text wins.
 */
function resolveConflict({ base, ours, theirs }: MergeConflict): string {
  if (base === "") return theirs + ours;
  if (theirs.endsWith(base)) return theirs.slice(0, -base.length) + ours;
  if (theirs.startsWith(base)) return ours + theirs.slice(base.length);
  if (ours.endsWith(base)) return ours.slice(0, -base.length) + theirs;
  if (ours.startsWith(base)) return theirs + ours.slice(base.length);
  return theirs;
}
