// agy reads a slash command or skill mention anywhere in a prompt, not only at its start, unless
// the mention is Markdown code. A message Paseo delivers for a peer agent or for the daemon could
// therefore run a command on the receiving agent, so those mentions are sent as inline code.
// https://github.com/getpaseo/paseo/issues/11387
//
// The envelope shapes are owned by the daemon:
// packages/server/src/server/agent/agent-messages/envelope.ts

const MARKER_START = "\n\n<paseo-message ";
const MARKER_PATTERN = /^<paseo-message((?:\s+[a-z-]+="[^"<>]*")+)\/>$/;
const SYSTEM_OPEN_PATTERN = /<paseo-system((?:\s+[a-z-]+="[^"<>]*")*)>\n/y;
const SYSTEM_CLOSE = "\n</paseo-system>";
const ATTRIBUTE_PATTERN = /(\s+)([a-z-]+)="([^"<>]*)"/g;
const SENDER_TITLE = "source-agent-title";
const USER_MESSAGE_KIND = "user-message";

const OPENING_FENCE = /^ {0,3}(`{3,}|~{3,})([\s\S]*)$/;
const CLOSING_FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/;
const OPENING_PUNCTUATION = new Set(["(", "[", "{", '"', "'"]);
const ESCAPED_QUOTES = ["&quot;", "&apos;"];
const NAME_CONTINUATION = /[A-Za-z0-9_/-]/;
const EXTENSION_START = /[A-Za-z0-9_]/;

interface CommandNames {
  names: ReadonlySet<string>;
  /** Distinct name lengths, longest first. */
  lengths: readonly number[];
}

interface Replacement {
  start: number;
  end: number;
  text: string;
}

interface ScanOptions {
  commands: CommandNames;
  /** The text is XML escaped, so a quote before a mention reads as an entity. */
  escaped: boolean;
  /** Lengths of the backtick runs seen so far in this message that open no code span. */
  strayRuns: Set<number>;
}

interface BodyScan extends ScanOptions {
  body: string;
  replacements: Replacement[];
}

interface BacktickRun {
  start: number;
  length: number;
}

/**
 * Wraps command mentions in inline code inside the bodies and sender titles of Paseo's peer and
 * daemon envelopes. A person's messages, and any text that is not made entirely of envelopes, are
 * returned unchanged.
 */
export function neutralizeEnvelopedCommands(text: string, commandNames: Iterable<string>): string {
  const names = new Set(Array.from(commandNames, (name) => name.toLowerCase()));
  names.delete("");
  const lengths = [...new Set(Array.from(names, (name) => name.length))].sort((a, b) => b - a);
  const commands = { names, lengths };
  const replacements = markedReplacements(text, commands) ?? systemReplacements(text, commands);
  return replacements ? applyReplacements(text, replacements) : text;
}

/** `replacements` are disjoint and in text order. */
function applyReplacements(text: string, replacements: readonly Replacement[]): string {
  const parts: string[] = [];
  let copied = 0;
  for (const replacement of replacements) {
    parts.push(text.slice(copied, replacement.start), replacement.text);
    copied = replacement.end;
  }
  parts.push(text.slice(copied));
  return parts.join("");
}

// A regular expression anchored only at the end rescans every run of newlines in the text.
function endWithoutNewlines(text: string, end: number): number {
  let cursor = end;
  while (cursor > 0 && text[cursor - 1] === "\n") cursor -= 1;
  return cursor;
}

function readAttributes(raw: string): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const match of raw.matchAll(ATTRIBUTE_PATTERN)) {
    attributes.set(match[2]!, match[3]!);
  }
  return attributes;
}

function rewriteAttributes(tag: string, rewrite: (name: string, value: string) => string): string {
  return tag.replace(
    ATTRIBUTE_PATTERN,
    (_, space: string, name: string, value: string) => `${space}${name}="${rewrite(name, value)}"`,
  );
}

/** The sending agent picks its own title, so a title can carry a mention too. */
function neutralizeTitle(value: string, commands: CommandNames, strayRuns: Set<number>): string {
  // A title sits inside a tag, where a line cannot open a fenced block.
  return neutralizeMarkdown(value, { commands, escaped: true, strayRuns }, false);
}

/**
 * Messages followed by a `<paseo-message .../>` marker. Each marker claims the `length`
 * characters before it, so they are read from the end.
 */
function markedReplacements(text: string, commands: CommandNames): Replacement[] | null {
  const segments: Replacement[] = [];
  let end = endWithoutNewlines(text, text.length);
  if (end === 0) return null;
  while (end > 0) {
    const markerStart = text.lastIndexOf(MARKER_START, end - MARKER_START.length);
    if (markerStart < 0) return null;
    const marker = text.slice(markerStart + 2, end);
    const match = MARKER_PATTERN.exec(marker);
    if (!match) return null;
    const attributes = readAttributes(match[1]!);
    const kind = attributes.get("kind");
    const length = attributes.get("length");
    if (!kind || !length || !/^\d+$/.test(length)) return null;
    const bodyStart = markerStart - Number(length);
    if (bodyStart < 0) return null;
    if (kind !== USER_MESSAGE_KIND) {
      const strayRuns = new Set<number>();
      const body = text.slice(bodyStart, markerStart);
      const neutralized = neutralizeMarkdown(body, { commands, escaped: false, strayRuns }, true);
      const rewritten = rewriteAttributes(marker, (name, value) => {
        if (name === "length") return String(neutralized.length);
        return name === SENDER_TITLE ? neutralizeTitle(value, commands, strayRuns) : value;
      });
      if (neutralized !== body || rewritten !== marker) {
        segments.push({ start: bodyStart, end, text: `${neutralized}\n\n${rewritten}` });
      }
    }
    end = endWithoutNewlines(text, bodyStart);
    if (end === bodyStart && end > 0) return null;
  }
  return segments.toReversed();
}

/**
 * COMPAT(leadingPaseoSystemEnvelope): added in v0.18.1, remove after 2027-11-28. Daemons that
 * predate trailing markers open each message with a `<paseo-system>` envelope.
 */
function systemReplacements(text: string, commands: CommandNames): Replacement[] | null {
  const replacements: Replacement[] = [];
  const end = endWithoutNewlines(text, text.length);
  let cursor = 0;
  while (cursor < end) {
    SYSTEM_OPEN_PATTERN.lastIndex = cursor;
    const open = SYSTEM_OPEN_PATTERN.exec(text);
    if (!open) return null;
    const bodyStart = cursor + open[0].length;
    // A bare envelope carries a schedule's unescaped body, which may itself contain envelope
    // syntax, so it runs to the end of the text. Attributed bodies are escaped.
    const schedule = open[1] === "";
    const bodyEnd = schedule ? end - SYSTEM_CLOSE.length : text.indexOf(SYSTEM_CLOSE, bodyStart);
    if (bodyEnd < bodyStart || !text.startsWith(SYSTEM_CLOSE, bodyEnd)) return null;
    if (readAttributes(open[1]!).get("kind") !== USER_MESSAGE_KIND) {
      // The tag is read first: a literal backtick in a title precedes the body.
      const strayRuns = new Set<number>();
      const tag = rewriteAttributes(open[0], (name, value) =>
        name === SENDER_TITLE ? neutralizeTitle(value, commands, strayRuns) : value,
      );
      if (tag !== open[0]) replacements.push({ start: cursor, end: bodyStart, text: tag });
      const body = text.slice(bodyStart, bodyEnd);
      const options = { commands, escaped: !schedule, strayRuns };
      const neutralized = neutralizeMarkdown(body, options, true);
      if (neutralized !== body) {
        replacements.push({ start: bodyStart, end: bodyEnd, text: neutralized });
      }
    }
    const closed = bodyEnd + SYSTEM_CLOSE.length;
    cursor = closed;
    while (text[cursor] === "\n") cursor += 1;
    if (cursor === closed && cursor < end) return null;
  }
  return cursor > 0 ? replacements : null;
}

/**
 * Wraps each command mention that is outside Markdown code. Fenced blocks are skipped whole; the
 * lines between them are read a paragraph at a time, because a code span cannot cross a blank line.
 */
function neutralizeMarkdown(body: string, options: ScanOptions, fences: boolean): string {
  const scan: BodyScan = { ...options, body, replacements: [] };
  let paragraphStart: number | null = null;
  let fence: string | null = null;
  const endParagraph = (end: number) => {
    if (paragraphStart !== null) scanParagraph(scan, paragraphStart, end);
    paragraphStart = null;
  };
  let lineStart = 0;
  while (lineStart < body.length) {
    const newline = body.indexOf("\n", lineStart);
    const lineEnd = newline < 0 ? body.length : newline;
    const line = body.slice(lineStart, lineEnd);
    if (fence !== null) {
      const closing = CLOSING_FENCE.exec(line)?.[1];
      if (closing && closing[0] === fence[0] && closing.length >= fence.length) fence = null;
    } else {
      const opening = fences ? OPENING_FENCE.exec(line) : null;
      // Backticks after a backtick fence make the line an inline code span instead.
      if (opening && !(opening[1]!.startsWith("`") && opening[2]!.includes("`"))) {
        endParagraph(lineStart);
        fence = opening[1]!;
      } else if (line.trim() === "") {
        endParagraph(lineStart);
      } else {
        paragraphStart ??= lineStart;
      }
    }
    lineStart = lineEnd + 1;
  }
  endParagraph(body.length);
  return applyReplacements(body, scan.replacements);
}

function readBacktickRuns(body: string, start: number, end: number): BacktickRun[] {
  return Array.from(body.slice(start, end).matchAll(/`+/g), (match) => ({
    start: start + match.index,
    length: match[0].length,
  }));
}

function isBackslashEscaped(body: string, index: number): boolean {
  let backslashes = 0;
  while (body[index - backslashes - 1] === "\\") backslashes += 1;
  return backslashes % 2 === 1;
}

/**
 * A run of backticks opens a code span only when a later run has exactly its length. Any other
 * backtick is literal text and hides nothing.
 */
function scanParagraph(scan: BodyScan, start: number, end: number): void {
  const runs = readBacktickRuns(scan.body, start, end);
  // For each run, the index of the next run with a given length, filled from the end.
  const nextByLength = new Map<number, number>();
  const closers: Array<number | undefined> = [];
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    const run = runs[index]!;
    // A backslash makes the first backtick of an opening run literal.
    const opening = run.length - (isBackslashEscaped(scan.body, run.start) ? 1 : 0);
    closers[index] = nextByLength.get(opening);
    nextByLength.set(run.length, index);
  }
  let text = start;
  let index = 0;
  while (index < runs.length) {
    const run = runs[index]!;
    const closer = closers[index];
    const escapedOpener = isBackslashEscaped(scan.body, run.start);
    if (closer === undefined) {
      // The next stretch of text starts at this run, so a mention right after it is seen.
      scanText(scan, text, run.start);
      scan.strayRuns.add(run.length);
      if (escapedOpener) scan.strayRuns.add(run.length - 1);
      text = run.start;
      index += 1;
    } else {
      if (escapedOpener) scan.strayRuns.add(1);
      scanText(scan, text, run.start + (escapedOpener ? 1 : 0));
      text = runs[closer]!.start + runs[closer]!.length;
      index = closer + 1;
    }
  }
  scanText(scan, text, end);
}

/** `start` to `end` is outside every code span, so a backtick inside it is literal. */
function scanText(scan: BodyScan, start: number, end: number): void {
  const { body } = scan;
  for (let slash = start; slash < end; slash += 1) {
    if (body[slash] !== "/" || !startsMention(scan, slash, start)) continue;
    const length = commandLength(scan, slash);
    if (length === null) continue;
    const after = slash + 1 + length;
    // An earlier literal run of the same length would pair with the opening backticks.
    let ticks = 1;
    while (scan.strayRuns.has(ticks)) ticks += 1;
    const wrapper = "`".repeat(ticks);
    // A space keeps the new backticks from joining a neighboring run.
    const lead = body[slash - 1] === "`" ? " " : "";
    const trail = body[after] === "`" ? " " : "";
    scan.replacements.push({
      start: slash,
      end: after,
      text: `${lead}${wrapper}${body.slice(slash, after)}${wrapper}${trail}`,
    });
  }
}

function startsMention(scan: BodyScan, slash: number, textStart: number): boolean {
  if (slash === 0) return true;
  const previous = scan.body[slash - 1]!;
  if (/\s/.test(previous) || OPENING_PUNCTUATION.has(previous)) return true;
  // At `textStart` the preceding backtick closed a code span.
  if (previous === "`") return slash > textStart;
  return (
    scan.escaped &&
    ESCAPED_QUOTES.some((entity) => scan.body.startsWith(entity, slash - entity.length))
  );
}

function commandLength(scan: BodyScan, slash: number): number | null {
  const { body, commands } = scan;
  for (const length of commands.lengths) {
    const after = slash + 1 + length;
    if (after > body.length) continue;
    if (!commands.names.has(body.slice(slash + 1, after).toLowerCase())) continue;
    const next = body[after] ?? "";
    if (NAME_CONTINUATION.test(next)) continue;
    if (next === "." && EXTENSION_START.test(body[after + 1] ?? "")) continue;
    return length;
  }
  return null;
}
