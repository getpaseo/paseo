import { tags as lezerTags, type Tag } from "@lezer/highlight";
import { staticSyntaxHighlighter } from "./syntax-roles.js";
import type { HighlightStyle, HighlightToken } from "./types.js";

/**
 * The CodeMirror 5 style character stream a legacy mode reads one line through. This is the public
 * surface of `StringStream` in `@codemirror/language`, so the modes in `@codemirror/legacy-modes`
 * run against either.
 */
export interface StringStream {
  string: string;
  indentUnit: number;
  /** The current position on the line. */
  pos: number;
  /** The start of the current token. */
  start: number;
  eol(): boolean;
  sol(): boolean;
  peek(): string | undefined;
  next(): string | void;
  eat(match: string | RegExp | ((char: string) => boolean)): string | void;
  eatWhile(match: string | RegExp | ((char: string) => boolean)): boolean;
  eatSpace(): boolean;
  skipToEnd(): void;
  skipTo(char: string): boolean | void;
  backUp(count: number): void;
  column(): number;
  indentation(): number;
  match(
    pattern: string | RegExp,
    consume?: boolean,
    caseInsensitive?: boolean,
  ): boolean | RegExpMatchArray | null;
  current(): string;
}

/**
 * `@codemirror/language` declares its `StringStream` as a class with private fields, which no
 * other type is assignable to. Taking `stream` bivariantly lets the legacy modes, typed against
 * that class, be used as a `StreamMode`.
 */
type TokenReader = {
  bivariant(stream: StringStream, state: unknown): string | null;
}["bivariant"];

/** A CodeMirror 5 style streaming mode: `token` names the style of the text it consumes. */
export interface StreamMode {
  name?: string;
  token: TokenReader;
  startState?(indentUnit: number): unknown;
  blankLine?(state: unknown, indentUnit: number): void;
  languageData?: { [name: string]: unknown };
}

/** The tab size and indent unit `@codemirror/language` uses to parse outside an editor. */
const TAB_SIZE = 4;
const INDENT_UNIT = 2;
const START_STATE_INDENT_UNIT = 4;
/** Text past this offset of a line is left unstyled, as `@codemirror/language` does. */
const MAX_STYLED_LINE_LENGTH = 10_000;
const MAX_TOKEN_RETRIES = 10;

/** Highlights one line at a time, carrying the mode state from each line into the next. */
export class StreamModeHighlighter {
  private readonly state: unknown;

  constructor(private readonly mode: StreamMode) {
    this.state = mode.startState ? mode.startState(START_STATE_INDENT_UNIT) : true;
  }

  highlightLine(line: string): HighlightToken[] {
    const tokens: HighlightToken[] = [];
    if (line.length === 0) {
      this.mode.blankLine?.(this.state, INDENT_UNIT);
      return [{ text: "", style: null }];
    }
    const stream = new LineStream(line);
    while (!stream.eol()) {
      const name = this.readToken(stream);
      append(tokens, line.slice(stream.start, stream.pos), name ? resolveStyle(name) : null);
      if (stream.start > MAX_STYLED_LINE_LENGTH) break;
    }
    append(tokens, line.slice(stream.pos), null);
    return tokens;
  }

  private readToken(stream: LineStream): string | null {
    stream.start = stream.pos;
    for (let attempt = 0; attempt < MAX_TOKEN_RETRIES; attempt++) {
      const name = this.mode.token(stream, this.state);
      if (stream.pos > stream.start) return name;
    }
    throw new Error("Stream parser failed to advance stream.");
  }
}

function append(tokens: HighlightToken[], text: string, style: HighlightStyle | null): void {
  if (text.length === 0) return;
  const last = tokens[tokens.length - 1];
  if (last && last.style === style) last.text += text;
  else tokens.push({ text, style });
}

class LineStream implements StringStream {
  pos = 0;
  start = 0;
  readonly indentUnit = INDENT_UNIT;
  private columnPos = 0;
  private columnValue = 0;

  constructor(readonly string: string) {}

  eol(): boolean {
    return this.pos >= this.string.length;
  }

  sol(): boolean {
    return this.pos === 0;
  }

  peek(): string | undefined {
    return this.string.charAt(this.pos) || undefined;
  }

  next(): string | void {
    if (this.pos < this.string.length) return this.string.charAt(this.pos++);
  }

  eat(match: string | RegExp | ((char: string) => boolean)): string | void {
    const char = this.string.charAt(this.pos);
    let ok: boolean | string;
    if (typeof match === "string") ok = char === match;
    else ok = char && (match instanceof RegExp ? match.test(char) : match(char));
    if (!ok) return;
    this.pos++;
    return char;
  }

  eatWhile(match: string | RegExp | ((char: string) => boolean)): boolean {
    const start = this.pos;
    while (this.eat(match)) {
      // each call consumes one matching character
    }
    return this.pos > start;
  }

  eatSpace(): boolean {
    const start = this.pos;
    while (/[\s ]/.test(this.string.charAt(this.pos))) this.pos++;
    return this.pos > start;
  }

  skipToEnd(): void {
    this.pos = this.string.length;
  }

  skipTo(char: string): boolean | void {
    const found = this.string.indexOf(char, this.pos);
    if (found === -1) return;
    this.pos = found;
    return true;
  }

  backUp(count: number): void {
    this.pos -= count;
  }

  column(): number {
    if (this.columnPos < this.start) {
      this.columnValue = countColumns(
        this.string,
        this.start,
        TAB_SIZE,
        this.columnPos,
        this.columnValue,
      );
      this.columnPos = this.start;
    }
    return this.columnValue;
  }

  indentation(): number {
    return countColumns(this.string, null, TAB_SIZE);
  }

  match(
    pattern: string | RegExp,
    consume?: boolean,
    caseInsensitive?: boolean,
  ): boolean | RegExpMatchArray | null {
    if (typeof pattern === "string") {
      const cased = (text: string) => (caseInsensitive ? text.toLowerCase() : text);
      const candidate = this.string.substr(this.pos, pattern.length);
      if (cased(candidate) !== cased(pattern)) return null;
      if (consume !== false) this.pos += pattern.length;
      return true;
    }
    const match = this.string.slice(this.pos).match(pattern);
    if (match && match.index! > 0) return null;
    if (match && consume !== false) this.pos += match[0].length;
    return match;
  }

  current(): string {
    return this.string.slice(this.start, this.pos);
  }
}

function countColumns(
  text: string,
  end: number | null,
  tabSize: number,
  startIndex = 0,
  startValue = 0,
): number {
  let limit = end;
  if (limit === null) {
    limit = text.search(/[^\s ]/);
    if (limit === -1) limit = text.length;
  }
  let columns = startValue;
  for (let index = startIndex; index < limit; index++) {
    columns += text.charCodeAt(index) === 9 ? tabSize - (columns % tabSize) : 1;
  }
  return columns;
}

/** Legacy style names whose Lezer tag is not the name itself. */
const LEGACY_STYLE_NAMES = new Map([
  ["variable", "variableName"],
  ["variable-2", "variableName.special"],
  ["string-2", "string.special"],
  ["def", "variableName.definition"],
  ["tag", "tagName"],
  ["attribute", "attributeName"],
  ["type", "typeName"],
  ["builtin", "variableName.standard"],
  ["qualifier", "modifier"],
  ["error", "invalid"],
  ["header", "heading"],
  ["property", "propertyName"],
]);

const styleByName = new Map<string, HighlightStyle | null>();

/**
 * The role of a mode's style name, reading it as `@codemirror/language` does: space-separated
 * names, each a `.`-separated Lezer tag followed by its modifiers.
 */
function resolveStyle(name: string): HighlightStyle | null {
  if (styleByName.has(name)) return styleByName.get(name) ?? null;
  const tags = tagsOfStyleName(LEGACY_STYLE_NAMES.get(name) ?? name);
  const classes = tags.length > 0 ? staticSyntaxHighlighter.style(tags) : null;
  const style = (classes || null) as HighlightStyle | null;
  styleByName.set(name, style);
  return style;
}

type TagTable = Record<string, Tag | readonly Tag[] | ((tag: Tag) => Tag) | undefined>;

function tagsOfStyleName(styleName: string): Tag[] {
  const resolved: Tag[] = [];
  for (const word of styleName.split(" ")) {
    let found: Tag[] = [];
    for (const part of word.split(".")) {
      const value = (lezerTags as unknown as TagTable)[part];
      if (typeof value === "function") {
        found = found.map(value);
      } else if (value && found.length === 0) {
        found = Array.isArray(value) ? [...value] : [value as Tag];
      }
    }
    resolved.push(...found);
  }
  return resolved;
}
