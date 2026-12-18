import type { MarkdownBlock, MarkdownCodec, ParsedMarkdown } from "./codec";

// A small codec for the pure core's tests. Blocks are runs of non-blank lines. Its canonical form
// rewrites the formatting an editor normalizes, so tests can see the source formatting survive:
// `*` and `+` bullets become `-`, `_emphasis_` becomes `*emphasis*`, setext headings become ATX,
// table cells lose their padding, and trailing spaces go. It finds no code blocks: tests of code
// fences run on the engine codec.

const BLANK_RUN = /\n(?:[ \t]*\n)+|\n?$/g;

export function createLineCodec(): MarkdownCodec {
  return { parse: parseLines, codeLanguages: noCodeLanguages };
}

export interface CountingCodec extends MarkdownCodec {
  readonly parses: number;
  reset(): void;
}

/** The line codec, counting its parses. */
export function createCountingCodec(): CountingCodec {
  let parses = 0;
  return {
    parse(source) {
      parses += 1;
      return parseLines(source);
    },
    codeLanguages: noCodeLanguages,
    get parses() {
      return parses;
    },
    reset() {
      parses = 0;
    },
  };
}

function noCodeLanguages(): readonly string[] {
  return [];
}

function parseLines(source: string): ParsedMarkdown {
  const leading = /^(?:[ \t]*\n)*/.exec(source)?.[0] ?? "";
  const blocks: MarkdownBlock[] = [];
  let offset = leading.length;
  while (offset < source.length) {
    BLANK_RUN.lastIndex = offset;
    const gap = BLANK_RUN.exec(source);
    const end = gap?.index ?? source.length;
    const separator = gap?.[0] ?? "";
    const text = source.slice(offset, end);
    blocks.push({ source: text, separator, canonical: canonicalize(text) });
    offset = end + separator.length;
    if (separator === "") break;
  }
  return { leading, blocks };
}

function canonicalize(block: string): string {
  const lines = block.split("\n").map((line) => line.trimEnd());
  if (lines.length === 2 && /^=+$/.test(lines[1])) return `# ${lines[0]}`;
  if (lines.length === 2 && /^-+$/.test(lines[1])) return `## ${lines[0]}`;
  return lines.map(canonicalizeLine).join("\n");
}

function canonicalizeLine(line: string): string {
  if (line.startsWith("|")) return canonicalizeTableRow(line);
  return line.replace(/^(\s*)[*+] /, "$1- ").replace(/(?<![\w*])_([^_\n]+)_(?!\w)/g, "*$1*");
}

function canonicalizeTableRow(line: string): string {
  const cells = line
    .slice(1, line.endsWith("|") ? -1 : undefined)
    .split("|")
    .map((cell) => cell.trim());
  const isDelimiterRow = cells.every((cell) => /^:?-+:?$/.test(cell));
  let written = cells;
  if (isDelimiterRow) written = cells.map(() => "---");
  return `| ${written.join(" | ")} |`;
}
