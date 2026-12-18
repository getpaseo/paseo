import type { MarkdownLineSeparator } from "./types";

/**
 * `text`, an edit of `previous` in LF, written in the line endings of `previous`. The text it shares
 * with `previous` at its start and at its end keeps the file's own endings, mixed or not; the edited
 * text between them ends its lines with `lineSeparator`.
 */
export function inLineEndingsOf({
  previous,
  text,
  lineSeparator,
}: {
  previous: string;
  text: string;
  lineSeparator: MarkdownLineSeparator;
}): string {
  const lineFeeds = toLineFeeds(previous);
  const shared = Math.min(lineFeeds.length, text.length);
  let start = 0;
  while (start < shared && lineFeeds[start] === text[start]) start += 1;
  let end = 0;
  while (
    end < shared - start &&
    lineFeeds[lineFeeds.length - 1 - end] === text[text.length - 1 - end]
  ) {
    end += 1;
  }
  const head = previous.slice(0, offsetInSource(previous, start));
  const tail = previous.slice(offsetInSource(previous, lineFeeds.length - end));
  const edited = text.slice(start, text.length - end);
  return head + withLineSeparator(edited, lineSeparator) + tail;
}

/** The editor works in LF. Every CRLF and lone CR becomes LF. */
export function toLineFeeds(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

function withLineSeparator(text: string, lineSeparator: MarkdownLineSeparator): string {
  if (lineSeparator === "\n") return text;
  return text.replaceAll("\n", lineSeparator);
}

/** Where `source` reaches `offset` of its LF text: a CRLF is one character there. */
function offsetInSource(source: string, offset: number): number {
  let position = 0;
  for (let index = 0; index < offset; index += 1) {
    position += source.startsWith("\r\n", position) ? 2 : 1;
  }
  return position;
}
