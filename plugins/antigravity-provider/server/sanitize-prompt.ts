// agy reads a slash command or skill mention anywhere in a prompt, not only at its start. A message
// Paseo delivers for a peer agent or for the daemon could therefore run a command on the receiving
// agent, so those mentions are sent wrapped in backticks.
// https://github.com/getpaseo/paseo/issues/11387
//
// agy 1.5.20 scans tokens and does not parse Markdown: over ACP it runs a mention inside a fenced
// code block, or inside a code span with a space before the mention. Only the character right before
// the slash matters, so Markdown structure is deliberately ignored here.
//
// The envelope shapes are owned by the daemon:
// packages/server/src/server/agent/agent-messages/envelope.ts

const MARKER_START = "\n\n<paseo-message ";
const MARKER_PATTERN = /^<paseo-message((?:\s+[a-z-]+="[^"<>]*")+)\/>$/;
const SYSTEM_OPEN_PATTERN = /<paseo-system((?:\s+[a-z-]+="[^"<>]*")*)>\n/y;
const SYSTEM_CLOSE = "\n</paseo-system>";
const ATTRIBUTE_PATTERN = /(\s+)([a-z-]+)="([^"<>]*)"/g;
/** Attributes the daemon reads to understand an envelope; every other value is free text. */
const STRUCTURAL_ATTRIBUTES = new Set(["version", "kind", "event", "length"]);
const USER_MESSAGE_KIND = "user-message";

/** A slash after one of these is already quoted, or is part of a word, path or URL. */
const JOINS_SLASH = /[`A-Za-z0-9./~:-]/;
const WORD_CHARACTER = /[A-Za-z0-9]/;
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

/**
 * Wraps command mentions in backticks inside the bodies and free-text attributes of Paseo's peer
 * and daemon envelopes. A person's messages, and any text that is not made entirely of envelopes,
 * are returned unchanged.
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

/** Wraps every mention of a command in `text`. Wrapping the result again changes nothing. */
function neutralizeMentions(text: string, commands: CommandNames): string {
  const replacements: Replacement[] = [];
  for (let slash = text.indexOf("/"); slash >= 0; slash = text.indexOf("/", slash + 1)) {
    if (isJoined(text, slash)) continue;
    const length = commandLength(text, slash, commands);
    if (length === null) continue;
    const end = slash + 1 + length;
    replacements.push({ start: slash, end, text: `\`${text.slice(slash, end)}\`` });
  }
  return applyReplacements(text, replacements);
}

function isJoined(text: string, slash: number): boolean {
  const previous = text[slash - 1] ?? "";
  if (JOINS_SLASH.test(previous)) return true;
  // `foo_/goal` is one word, while the underscore in `_/goal_` is Markdown emphasis.
  return previous === "_" && WORD_CHARACTER.test(text[slash - 2] ?? "");
}

function commandLength(text: string, slash: number, commands: CommandNames): number | null {
  for (const length of commands.lengths) {
    const after = slash + 1 + length;
    if (after > text.length) continue;
    if (!commands.names.has(text.slice(slash + 1, after).toLowerCase())) continue;
    const next = text[after] ?? "";
    // The underscore that closes `_/goal_` is emphasis, not a longer name.
    const closesEmphasis =
      next === "_" && text[slash - 1] === "_" && !WORD_CHARACTER.test(text[after + 1] ?? "");
    if (NAME_CONTINUATION.test(next) && !closesEmphasis) continue;
    if (next === "." && EXTENSION_START.test(text[after + 1] ?? "")) continue;
    return length;
  }
  return null;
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

/** Values stay XML escaped: only backticks are added, and an entity never starts a mention. */
function neutralizeAttributes(tag: string, commands: CommandNames): string {
  return tag.replace(ATTRIBUTE_PATTERN, (attribute, space: string, name: string, value: string) =>
    STRUCTURAL_ATTRIBUTES.has(name)
      ? attribute
      : `${space}${name}="${neutralizeMentions(value, commands)}"`,
  );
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
      const body = neutralizeMentions(text.slice(bodyStart, markerStart), commands);
      const resized = neutralizeAttributes(marker, commands).replace(
        /(\slength=")\d+(")/,
        `$1${body.length}$2`,
      );
      segments.push({ start: bodyStart, end, text: `${body}\n\n${resized}` });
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
      const tag = neutralizeAttributes(open[0], commands);
      const body = neutralizeMentions(text.slice(bodyStart, bodyEnd), commands);
      replacements.push({ start: cursor, end: bodyEnd, text: `${tag}${body}` });
    }
    const closed = bodyEnd + SYSTEM_CLOSE.length;
    cursor = closed;
    while (text[cursor] === "\n") cursor += 1;
    if (cursor === closed && cursor < end) return null;
  }
  return cursor > 0 ? replacements : null;
}
