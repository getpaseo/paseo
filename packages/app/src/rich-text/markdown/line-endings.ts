import type { MarkdownLineSeparator } from "./types";

export interface InLineEndingsInput {
  previous: string;
  text: string;
  lineSeparator: MarkdownLineSeparator;
}

/**
 * `text`, an edit of `previous` in LF, written in the line endings of `previous`. The text it shares
 * with `previous` at its start and at its end keeps the file's own endings, mixed or not; the edited
 * text between them ends its lines with `lineSeparator`.
 */
export function inLineEndingsOf({ previous, text, lineSeparator }: InLineEndingsInput): string {
  const lineFeeds = toLineFeeds(previous);
  const shared = Math.min(lineFeeds.length, text.length);
  // The file's final line break stays at its end, so a block appended or removed last takes the
  // break before it rather than the file's own.
  let keptEnding = 0;
  if (lineFeeds.endsWith("\n") && text.endsWith("\n")) keptEnding = 1;
  let start = 0;
  while (start < shared - keptEnding && lineFeeds[start] === text[start]) start += 1;
  let end = 0;
  while (
    end < shared - start &&
    lineFeeds[lineFeeds.length - 1 - end] === text[text.length - 1 - end]
  ) {
    end += 1;
  }
  // A kept lone CR next to a written LF, or a written CR next to a kept lone LF, would read back as
  // one CRLF. The edit takes in the kept break, so it is written with the separator instead.
  for (;;) {
    const head = previous.slice(0, offsetInSource(previous, start));
    const tail = previous.slice(offsetInSource(previous, lineFeeds.length - end));
    const edited = withLineSeparator(text.slice(start, text.length - end), lineSeparator);
    if (head.endsWith("\r") && (edited || tail).startsWith("\n")) {
      start -= 1;
      continue;
    }
    if ((edited || head).endsWith("\r") && tail.startsWith("\n")) {
      end -= 1;
      continue;
    }
    return head + edited + tail;
  }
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
