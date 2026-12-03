const PREAMBLE_SENTENCE_ONE = "The following is a <SYSTEM_MESSAGE> not actually sent by the user.";
const PREAMBLE_SENTENCE_TWO =
  "It is provided by the system as important information to pay attention to.";
const PREAMBLE_CANONICAL = `${PREAMBLE_SENTENCE_ONE} ${PREAMBLE_SENTENCE_TWO}`;
const ENVELOPE_OPEN_TAG = "<SYSTEM_MESSAGE>";
const ENVELOPE_CLOSE_TAG = "</SYSTEM_MESSAGE>";

const ENVELOPE_HEADER_PREFIXES = [
  "Reminder: work efficiently.",
  "Stop hook blocked termination:",
  'Task id "',
  "The following system message was injected by ",
] as const;

// Detect Antigravity's synthetic turn boundary + preamble or machine envelope outside code fences.
// Group 1 captures the preceding line break or sentence punctuation so it can be preserved.
const USER_PREAMBLE_BOUNDARY_RE =
  /(^|\r?\n|[。！？.!?…」』)）\]])[ \t]*[uU]ser[ \t]*\r?\n[ \t]*The following is a <SYSTEM_MESSAGE> not actually sent by the user\.\s*It is provided by the system as important information to pay attention to\./g;

const USER_ENVELOPE_BOUNDARY_RE =
  /(^|\r?\n|[。！？.!?…」』)）\]])[ \t]*[uU]ser[ \t]*\r?\n[ \t]*<SYSTEM_MESSAGE>[ \t]*\r?\n(?:\[Message\]\s+timestamp=\S+\s+sender=|Reminder:\s+work efficiently\.|Stop hook blocked termination:|Task id "|The following system message was injected by )/g;

const BARE_PREAMBLE_RE =
  /(^|\r?\n)[ \t]*The following is a <SYSTEM_MESSAGE> not actually sent by the user\.\s*It is provided by the system as important information to pay attention to\.(?=\s*<SYSTEM_MESSAGE>[ \t]*(?:\r?\n|$))/g;

const BARE_ENVELOPE_RE =
  /(^|\r?\n)[ \t]*<SYSTEM_MESSAGE>[ \t]*\r?\n(?:\[Message\]\s+timestamp=\S+\s+sender=\S+\s+priority=\S+|Reminder:\s+work efficiently\.|Stop hook blocked termination:|Task id "|The following system message was injected by )/g;

const STRAY_TRAILING_DELIMITERS_RE = /^[}\]\s]+$/;
const BOUNDARY_PUNCTUATION_RE = /[。！？.!?…」』)）\]]/;
const MESSAGE_HEADER_MARKER = "[Message]";
const MESSAGE_HEADER_FIELDS = ["timestamp=", "sender=", "priority="] as const;

interface CharRange {
  start: number;
  end: number;
}

interface MatchSpan {
  cutIndex: number;
  matchEnd: number;
}

interface OutsideFencesQuery {
  text: string;
  pattern: RegExp;
  fencedRanges: readonly CharRange[];
}

interface StripEnvelopeSpanInput {
  text: string;
  cutIndex: number;
  afterTriggerIndex: number;
  streaming: boolean;
}

interface LeakPrefixInput {
  tail: string;
  atLineStart: boolean;
}

export interface SanitizeAntigravityMessageOptions {
  streaming?: boolean;
}

function scanFencedCodeBlocks(text: string): {
  ranges: CharRange[];
  endsInOpenFence: boolean;
} {
  const ranges: CharRange[] = [];
  if (!text.includes("```") && !text.includes("~~~")) {
    return { ranges, endsInOpenFence: false };
  }

  let pos = 0;
  const len = text.length;
  let openFenceChar = "";
  let openFenceLen = 0;
  let openStart = -1;

  while (pos < len) {
    let lineEnd = text.indexOf("\n", pos);
    if (lineEnd === -1) lineEnd = len;
    const rawLine = text.slice(pos, lineEnd).replace(/\r$/, "");
    const fenceMatch = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(rawLine);

    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const rest = fenceMatch[2] ?? "";
      const ch = marker[0]!;
      if (!openFenceChar) {
        if (ch === "~" || !rest.includes("`")) {
          openFenceChar = ch;
          openFenceLen = marker.length;
          openStart = pos;
        }
      } else if (ch === openFenceChar && marker.length >= openFenceLen && rest.trim() === "") {
        ranges.push({ start: openStart, end: lineEnd < len ? lineEnd + 1 : len });
        openFenceChar = "";
        openFenceLen = 0;
        openStart = -1;
      }
    }

    pos = lineEnd + 1;
  }

  const endsInOpenFence = openStart >= 0;
  if (endsInOpenFence) {
    ranges.push({ start: openStart, end: len });
  }
  return { ranges, endsInOpenFence };
}

function isInsideRanges(index: number, ranges: readonly CharRange[]): boolean {
  for (const range of ranges) {
    if (index >= range.start && index < range.end) return true;
  }
  return false;
}

function findFirstOutsideFences({
  text,
  pattern,
  fencedRanges,
}: OutsideFencesQuery): MatchSpan | null {
  pattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const prefix = match[1] ?? "";
    const keepPrefixLen = prefix === "\n" || prefix === "\r\n" ? 0 : prefix.length;
    const cutIndex = match.index + keepPrefixLen;
    if (!isInsideRanges(cutIndex, fencedRanges)) {
      return { cutIndex, matchEnd: match.index + match[0].length };
    }
  }
  return null;
}

function earliestMatch(left: MatchSpan | null, right: MatchSpan | null): MatchSpan | null {
  if (!left) return right;
  if (!right) return left;
  return left.cutIndex <= right.cutIndex ? left : right;
}

function stripEnvelopeSpanFrom({
  text,
  cutIndex,
  afterTriggerIndex,
  streaming,
}: StripEnvelopeSpanInput): { nextText: string; unclosed: boolean } {
  const closeIdx = text.indexOf(ENVELOPE_CLOSE_TAG, afterTriggerIndex);
  if (closeIdx === -1) {
    return { nextText: text.slice(0, cutIndex).trimEnd(), unclosed: true };
  }
  let endIdx = closeIdx + ENVELOPE_CLOSE_TAG.length;
  while (endIdx < text.length && (text[endIdx] === " " || text[endIdx] === "\t")) {
    endIdx += 1;
  }
  if (text[endIdx] === "\r" && text[endIdx + 1] === "\n") endIdx += 2;
  else if (text[endIdx] === "\n") endIdx += 1;

  const before = text.slice(0, cutIndex).trimEnd();
  let after = text.slice(endIdx).replace(/^(?:[ \t]*\r?\n)+/, "");
  if (STRAY_TRAILING_DELIMITERS_RE.test(after)) {
    // Discard stray closing JSON delimiters after </SYSTEM_MESSAGE>} at EOF; while streaming,
    // hold them until either non-delimiter prose follows or the message finishes.
    after = "";
  }
  if (!before) return { nextText: streaming ? after.trimStart() : after.trim(), unclosed: false };
  if (!after) return { nextText: before, unclosed: false };
  return { nextText: `${before}\n\n${after}`, unclosed: false };
}

function isPreamblePrefix(candidate: string): boolean {
  const collapsed = candidate.replace(/\s+/g, " ").trimEnd();
  if (collapsed.length === 0) return true;
  if (collapsed.length <= PREAMBLE_SENTENCE_ONE.length) {
    return PREAMBLE_SENTENCE_ONE.startsWith(collapsed);
  }
  if (!collapsed.startsWith(PREAMBLE_SENTENCE_ONE)) return false;
  return PREAMBLE_CANONICAL.startsWith(collapsed);
}

function isBarePreambleWithTagPrefix(candidate: string): boolean {
  const match =
    /^The following is a <SYSTEM_MESSAGE> not actually sent by the user\.\s*It is provided by the system as important information to pay attention to\.([\s\S]*)$/.exec(
      candidate,
    );
  if (!match) {
    return isPreamblePrefix(candidate);
  }
  const rest = match[1]!.trimStart();
  if (rest.length === 0) return true;
  return ENVELOPE_OPEN_TAG.startsWith(rest) || /^<SYSTEM_MESSAGE>[ \t]*$/.test(rest);
}

function isPartialMessageHeader(line: string): boolean {
  if (MESSAGE_HEADER_MARKER.startsWith(line)) return true;
  if (!line.startsWith(MESSAGE_HEADER_MARKER)) return false;
  const afterMarker = line.slice(MESSAGE_HEADER_MARKER.length);
  if (!/^\s/.test(afterMarker)) return false;

  let rest = afterMarker.replace(/^\s+/, "");
  for (const fieldPrefix of MESSAGE_HEADER_FIELDS) {
    if (rest.length === 0) return true;
    const match = /^(\S+)(\s+([\s\S]*))?$/.exec(rest);
    if (!match) return true;
    const token = match[1]!;
    const hasTrailingWhitespace = match[2] !== undefined;
    if (!hasTrailingWhitespace) {
      return fieldPrefix.startsWith(token) || token.startsWith(fieldPrefix);
    }
    if (!token.startsWith(fieldPrefix) || token.length <= fieldPrefix.length) {
      return false;
    }
    rest = match[3] ?? "";
  }
  return rest.length === 0;
}

function couldBeEnvelopeHeaderPrefix(line: string): boolean {
  if (line.length === 0) return true;
  for (const prefix of ENVELOPE_HEADER_PREFIXES) {
    if (prefix.startsWith(line)) return true;
  }
  return isPartialMessageHeader(line);
}

function isOpenTagOrPrefix(line: string): boolean {
  return ENVELOPE_OPEN_TAG.startsWith(line) || /^<SYSTEM_MESSAGE>[ \t]*$/.test(line);
}

function couldBeUserBoundaryPrefix(s: string, lines: readonly string[]): boolean {
  if (lines.length === 1) {
    return /^[uU](?:s(?:e(?:r[ \t]*)?)?)?$/.test(s);
  }
  if (!/^[uU]ser[ \t]*$/.test(lines[0]!)) return false;
  const line1 = lines[1]!.replace(/^[ \t]+/, "");
  if (lines.length === 2) {
    return line1.length === 0 || isPreamblePrefix(line1) || isOpenTagOrPrefix(line1);
  }
  if (line1.length === 0) return false;
  const afterUser = lines
    .slice(1)
    .join("\n")
    .replace(/^[ \t]+/, "");
  if (isPreamblePrefix(afterUser)) return true;
  return (
    lines.length === 3 &&
    /^<SYSTEM_MESSAGE>[ \t]*$/.test(line1) &&
    couldBeEnvelopeHeaderPrefix(lines[2]!)
  );
}

function couldBeBareBoundaryPrefix(s: string, lines: readonly string[]): boolean {
  if (lines.length === 1) {
    return isPreamblePrefix(s) || isOpenTagOrPrefix(s);
  }
  if (isBarePreambleWithTagPrefix(s)) return true;
  return (
    lines.length === 2 &&
    /^<SYSTEM_MESSAGE>[ \t]*$/.test(lines[0]!) &&
    couldBeEnvelopeHeaderPrefix(lines[1]!)
  );
}

function couldBeLeakPrefix({ tail, atLineStart }: LeakPrefixInput): boolean {
  const s = tail.replace(/^[ \t]+/, "");
  if (s.length === 0) return true;
  const lines = s.split(/\r?\n/);
  if (couldBeUserBoundaryPrefix(s, lines)) return true;
  return atLineStart && couldBeBareBoundaryPrefix(s, lines);
}

function findStreamingHoldIndex(text: string): number {
  const { ranges, endsInOpenFence } = scanFencedCodeBlocks(text);
  if (endsInOpenFence) return text.length;

  let holdIndex = text.length;
  // Hold trailing whitespace while streaming so a subsequent `.trimEnd()` before a leaked
  // block cannot shorten text that was already emitted to the timeline.
  while (holdIndex > 0 && /[ \t\r\n]/.test(text[holdIndex - 1]!)) {
    holdIndex -= 1;
  }

  // Check at most the last 3 line boundaries and any boundary punctuation inside them.
  const lineStarts: number[] = [];
  let cursor = text.length;
  for (let count = 0; count < 3; count += 1) {
    const prevNl = text.lastIndexOf("\n", cursor - 1);
    if (prevNl === -1) {
      lineStarts.push(0);
      break;
    }
    lineStarts.push(prevNl + 1);
    if (prevNl === 0) break;
    cursor = prevNl;
  }

  const scanFrom = lineStarts[lineStarts.length - 1] ?? 0;
  for (const start of lineStarts) {
    if (start >= holdIndex) continue;
    if (
      !isInsideRanges(start, ranges) &&
      couldBeLeakPrefix({ tail: text.slice(start), atLineStart: true })
    ) {
      holdIndex = start;
    }
  }

  for (let i = scanFrom; i < holdIndex; i += 1) {
    if (BOUNDARY_PUNCTUATION_RE.test(text[i]!)) {
      const cut = i + 1;
      if (cut < holdIndex && !isInsideRanges(cut, ranges)) {
        if (couldBeLeakPrefix({ tail: text.slice(cut), atLineStart: false })) {
          holdIndex = cut;
          break;
        }
      }
    }
  }

  return holdIndex;
}

/**
 * Strips leaked Antigravity turn-boundary / `<SYSTEM_MESSAGE>` envelopes from assistant
 * message text while preserving fenced Markdown code blocks and inline prose mentions.
 *
 * When `streaming` is true, holds back trailing whitespace and incomplete boundary prefixes
 * so already-emitted text stays a monotonically growing prefix of future emissions.
 */
export function sanitizeAntigravityAssistantMessage(
  rawText: string,
  options?: SanitizeAntigravityMessageOptions,
): string {
  const streaming = options?.streaming === true;
  if (!rawText) return "";

  let current = rawText;

  if (current.includes("SYSTEM_MESSAGE>") || current.includes(PREAMBLE_SENTENCE_ONE)) {
    for (let pass = 0; pass < 16; pass += 1) {
      if (!current.includes("SYSTEM_MESSAGE>") && !current.includes(PREAMBLE_SENTENCE_ONE)) {
        break;
      }
      const { ranges: fencedRanges } = scanFencedCodeBlocks(current);

      const earliestUser = earliestMatch(
        findFirstOutsideFences({
          text: current,
          pattern: USER_PREAMBLE_BOUNDARY_RE,
          fencedRanges,
        }),
        findFirstOutsideFences({
          text: current,
          pattern: USER_ENVELOPE_BOUNDARY_RE,
          fencedRanges,
        }),
      );
      const earliestBare = earliestMatch(
        findFirstOutsideFences({
          text: current,
          pattern: BARE_PREAMBLE_RE,
          fencedRanges,
        }),
        findFirstOutsideFences({
          text: current,
          pattern: BARE_ENVELOPE_RE,
          fencedRanges,
        }),
      );
      if (earliestUser && (!earliestBare || earliestUser.cutIndex <= earliestBare.cutIndex)) {
        current = current.slice(0, earliestUser.cutIndex).trimEnd();
        break;
      }

      if (earliestBare) {
        const res = stripEnvelopeSpanFrom({
          text: current,
          cutIndex: earliestBare.cutIndex,
          afterTriggerIndex: earliestBare.matchEnd,
          streaming,
        });
        current = res.nextText;
        if (res.unclosed) break;
        continue;
      }

      break;
    }
  }

  if (!streaming) return current;
  const holdIndex = findStreamingHoldIndex(current);
  return holdIndex < current.length ? current.slice(0, holdIndex).trimEnd() : current;
}
