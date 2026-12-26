// Scans JavaScript embedded in a template (Astro `{ }` expressions, Vue `{{ }}`
// interpolations) for the brace that closes it, without parsing the code.

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "void",
  "delete",
  "yield",
  "await",
  "case",
  "do",
  "else",
  "throw",
  "extends",
  "assert",
  "with",
]);

const CHAR_OTHER = 0;
const CHAR_DISALLOW_REGEX = 1;
const CHAR_LOWER = 2;
const CHAR_GT = 3;

const REGEX_PREV_CLASS = new Uint8Array(128);
const IDENT_PART = new Uint8Array(128);

for (const code of [41, 93, 125, 60, 34, 39, 96, 95, 36]) {
  REGEX_PREV_CLASS[code] = CHAR_DISALLOW_REGEX;
}
for (let code = 48; code <= 57; code++) {
  REGEX_PREV_CLASS[code] = CHAR_DISALLOW_REGEX;
  IDENT_PART[code] = 1;
}
for (let code = 65; code <= 90; code++) {
  REGEX_PREV_CLASS[code] = CHAR_DISALLOW_REGEX;
  IDENT_PART[code] = 1;
}
for (let code = 97; code <= 122; code++) {
  REGEX_PREV_CLASS[code] = CHAR_LOWER;
  IDENT_PART[code] = 1;
}
IDENT_PART[95] = 1;
IDENT_PART[36] = 1;
REGEX_PREV_CLASS[62] = CHAR_GT;

function isSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

export function isRegexStart(text: string, position: number): boolean {
  let previous = position - 1;
  while (previous >= 0 && isSpace(text.charCodeAt(previous))) previous--;
  if (previous < 0) return true;

  const code = text.charCodeAt(previous);
  if (code >= 128) return true;
  const kind = REGEX_PREV_CLASS[code];
  if (kind === CHAR_DISALLOW_REGEX) return false;
  if (kind === CHAR_OTHER) return true;
  if (kind === CHAR_GT) return previous > 0 && text.charCodeAt(previous - 1) === 61;

  let start = previous - 1;
  while (start >= 0) {
    const c = text.charCodeAt(start);
    if (c >= 128 || IDENT_PART[c] === 0) break;
    start--;
  }
  const length = previous - start;
  if (length < 2 || length > 10) return false;
  return REGEX_PRECEDING_KEYWORDS.has(text.slice(start + 1, previous + 1));
}

// Template strings nested deeper than this are treated as running to the end.
const MAX_TEMPLATE_NESTING = 32;

function skipQuotedText(text: string, opening: number, nesting = 0): number {
  const quote = text.charCodeAt(opening);
  for (let position = opening + 1; position < text.length; position++) {
    const code = text.charCodeAt(position);
    if (code === 92) position++;
    else if (code === quote) return position;
    else if (quote === 96 && code === 36 && text.charCodeAt(position + 1) === 123) {
      position = skipTemplateSubstitution(text, position + 2, nesting);
    }
  }
  return text.length - 1;
}

function skipTemplateSubstitution(text: string, start: number, nesting: number): number {
  if (nesting >= MAX_TEMPLATE_NESTING) return text.length - 1;
  const closing = findClosingBrace(text, start, () => true, nesting + 1);
  return closing >= 0 ? closing : text.length - 1;
}

function skipLineComment(text: string, opening: number): number {
  const newline = text.indexOf("\n", opening + 2);
  return newline >= 0 ? newline : text.length - 1;
}

function skipBlockComment(text: string, opening: number): number {
  const closing = text.indexOf("*/", opening + 2);
  return closing >= 0 ? closing + 1 : text.length - 1;
}

function skipRegex(text: string, opening: number): number {
  let isInCharacterClass = false;
  for (let position = opening + 1; position < text.length; position++) {
    const code = text.charCodeAt(position);
    if (code === 10 || code === 13) return position;
    if (code === 92) position++;
    else if (isInCharacterClass && code === 93) isInCharacterClass = false;
    else if (!isInCharacterClass && code === 91) isInCharacterClass = true;
    else if (!isInCharacterClass && code === 47) return position;
  }
  return text.length - 1;
}

// Finds the first `}` outside nested braces, strings, comments, and regexes
// for which `isEnd` holds.
export function findClosingBrace(
  text: string,
  start: number,
  isEnd: (position: number) => boolean = () => true,
  nesting = 0,
): number {
  let depth = 0;
  for (let position = start; position < text.length; position++) {
    const code = text.charCodeAt(position);
    if (code === 47 && text.charCodeAt(position + 1) === 47) {
      position = skipLineComment(text, position);
    } else if (code === 47 && text.charCodeAt(position + 1) === 42) {
      position = skipBlockComment(text, position);
    } else if (code === 47 && isRegexStart(text, position)) {
      position = skipRegex(text, position);
    } else if (code === 34 || code === 39 || code === 96) {
      position = skipQuotedText(text, position, nesting);
    } else if (code === 123) {
      depth++;
    } else if (code === 125 && depth === 0) {
      if (isEnd(position)) return position;
    } else if (code === 125) {
      depth--;
    }
  }
  return -1;
}
