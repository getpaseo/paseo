export interface TerminalInputModeFeedResult {
  changed: boolean;
  responses: string[];
}

export interface TerminalInputModeState {
  kittyKeyboardFlags: number;
  win32InputMode: boolean;
  applicationCursorKeys?: boolean;
  bracketedPaste?: boolean;
}

export const DEFAULT_TERMINAL_INPUT_MODE_STATE: TerminalInputModeState = {
  kittyKeyboardFlags: 0,
  win32InputMode: false,
  applicationCursorKeys: false,
  bracketedPaste: false,
};

const CSI_PREFIX = "\x1b[";
const APPLICATION_CURSOR_KEYS_MODE = 1;
const WIN32_INPUT_MODE = 9001;
const BRACKETED_PASTE_MODE = 2004;

const CHAR_ESC = 0x1b;
const CHAR_LBRACKET = 0x5b; // '['
const CHAR_0 = 48; // '0'
const CHAR_9 = 57; // '9'
const CHAR_SEMICOLON = 59; // ';'
const CHAR_LT = 60; // '<'
const CHAR_EQ = 61; // '='
const CHAR_GT = 62; // '>'
const CHAR_QUESTION = 63; // '?'
const CHAR_H = 104; // 'h'
const CHAR_L = 108; // 'l'
const CHAR_U = 117; // 'u'

function parseFirstParam(text: string, start: number, end: number): number {
  let i = start;
  let value = 0;
  while (i < end) {
    const code = text.charCodeAt(i);
    if (code === CHAR_SEMICOLON) {
      break;
    }
    value = value * 10 + (code - CHAR_0);
    i += 1;
  }
  return i === start ? -1 : value;
}

function parseSecondParam(text: string, start: number, end: number): number {
  let i = start;
  while (i < end && text.charCodeAt(i) !== CHAR_SEMICOLON) {
    i += 1;
  }
  if (i >= end) {
    return -1;
  }
  i += 1;
  const paramStart = i;
  let value = 0;
  while (i < end) {
    const code = text.charCodeAt(i);
    if (code === CHAR_SEMICOLON) {
      break;
    }
    value = value * 10 + (code - CHAR_0);
    i += 1;
  }
  return i === paramStart ? -1 : value;
}

function endsWithCsiPrefix(text: string): boolean {
  const len = text.length;
  return (
    len >= 2 && text.charCodeAt(len - 2) === CHAR_ESC && text.charCodeAt(len - 1) === CHAR_LBRACKET
  );
}

function indexOfCsiWithPrefix(text: string, prefixChar: string, fromIndex: number): number {
  let pos = fromIndex + 2;
  for (;;) {
    const idx = text.indexOf(prefixChar, pos);
    if (idx === -1) {
      return -1;
    }
    if (text.charCodeAt(idx - 1) === CHAR_LBRACKET && text.charCodeAt(idx - 2) === CHAR_ESC) {
      return idx - 2;
    }
    pos = idx + 1;
  }
}

function scanParamEnd(text: string, start: number, len: number): number {
  let i = start;
  while (i < len) {
    const code = text.charCodeAt(i);
    if ((code >= CHAR_0 && code <= CHAR_9) || code === CHAR_SEMICOLON) {
      i += 1;
    } else {
      break;
    }
  }
  return i;
}

function findNextPrefix(
  len: number,
  nextQ: number,
  nextGt: number,
  nextEq: number,
  nextLt: number,
): number {
  let min = len;
  if (nextQ !== -1 && nextQ < min) {
    min = nextQ;
  }
  if (nextGt !== -1 && nextGt < min) {
    min = nextGt;
  }
  if (nextEq !== -1 && nextEq < min) {
    min = nextEq;
  }
  if (nextLt !== -1 && nextLt < min) {
    min = nextLt;
  }
  return min;
}

export function terminalInputModeSupportsModifiedEnter(state: TerminalInputModeState): boolean {
  return state.kittyKeyboardFlags > 0 || state.win32InputMode;
}

export function terminalInputModeStatesEqual(
  left: TerminalInputModeState,
  right: TerminalInputModeState,
): boolean {
  return (
    left.kittyKeyboardFlags === right.kittyKeyboardFlags &&
    left.win32InputMode === right.win32InputMode &&
    Boolean(left.applicationCursorKeys) === Boolean(right.applicationCursorKeys) &&
    Boolean(left.bracketedPaste) === Boolean(right.bracketedPaste)
  );
}

export class TerminalInputModeTracker {
  private kittyKeyboardFlags = 0;
  private win32InputMode = false;
  private applicationCursorKeys = false;
  private bracketedPaste = false;
  private readonly kittyKeyboardStack: number[] = [];
  private pending = "";

  feed(data: string): TerminalInputModeFeedResult {
    if (data.length === 0) {
      return { changed: false, responses: [] };
    }

    let text: string;
    if (this.pending.length === 0) {
      text = data;
    } else {
      text = `${this.pending}${data}`;
      this.pending = "";
    }

    const firstCsi = text.indexOf(CSI_PREFIX);
    if (firstCsi === -1) {
      return { changed: false, responses: [] };
    }

    return this.scanInputModeSequences(text, firstCsi);
  }

  private scanInputModeSequences(text: string, firstCsi: number): TerminalInputModeFeedResult {
    // Only CSI sequences with prefix '?', '>', '=', or '<' can change input mode
    // or emit responses. Searching for the 1-byte prefix characters lets V8 use
    // SIMD memchr without stopping at every '\x1b[' in dense SGR output.
    let nextQ = indexOfCsiWithPrefix(text, "?", firstCsi);
    let nextGt = indexOfCsiWithPrefix(text, ">", firstCsi);
    let nextEq = indexOfCsiWithPrefix(text, "=", firstCsi);
    let nextLt = indexOfCsiWithPrefix(text, "<", firstCsi);

    const len = text.length;
    if (nextQ === -1 && nextGt === -1 && nextEq === -1 && nextLt === -1) {
      if (endsWithCsiPrefix(text)) {
        this.pending = CSI_PREFIX;
      }
      return { changed: false, responses: [] };
    }

    let changed = false;
    const responses: string[] = [];

    for (;;) {
      const csiStart = findNextPrefix(len, nextQ, nextGt, nextEq, nextLt);
      if (csiStart === len) {
        break;
      }

      const prefixCode = text.charCodeAt(csiStart + 2);
      const paramStart = csiStart + 3;
      const paramEnd = scanParamEnd(text, paramStart, len);

      if (paramEnd === len) {
        this.pending = text.slice(csiStart);
        return { changed, responses };
      }

      if (this.applySequenceAt(prefixCode, text, paramStart, paramEnd, responses)) {
        changed = true;
      }

      if (prefixCode === CHAR_QUESTION) {
        nextQ = indexOfCsiWithPrefix(text, "?", paramEnd);
      } else if (prefixCode === CHAR_GT) {
        nextGt = indexOfCsiWithPrefix(text, ">", paramEnd);
      } else if (prefixCode === CHAR_EQ) {
        nextEq = indexOfCsiWithPrefix(text, "=", paramEnd);
      } else {
        nextLt = indexOfCsiWithPrefix(text, "<", paramEnd);
      }
    }

    if (endsWithCsiPrefix(text)) {
      this.pending = CSI_PREFIX;
    }

    return { changed, responses };
  }

  private applySequenceAt(
    prefixCode: number,
    text: string,
    paramStart: number,
    paramEnd: number,
    responses: string[],
  ): boolean {
    const finalCode = text.charCodeAt(paramEnd);
    if (finalCode === CHAR_U) {
      return this.applyKittyKeyboardSequence(prefixCode, text, paramStart, paramEnd, responses);
    }
    if (prefixCode === CHAR_QUESTION && (finalCode === CHAR_H || finalCode === CHAR_L)) {
      return this.applyPrivateModeSequence(text, paramStart, paramEnd, finalCode === CHAR_H);
    }
    return false;
  }

  reset(): void {
    this.kittyKeyboardFlags = 0;
    this.win32InputMode = false;
    this.applicationCursorKeys = false;
    this.bracketedPaste = false;
    this.kittyKeyboardStack.length = 0;
    this.pending = "";
  }

  getState(): TerminalInputModeState {
    return {
      kittyKeyboardFlags: this.kittyKeyboardFlags,
      win32InputMode: this.win32InputMode,
      applicationCursorKeys: this.applicationCursorKeys,
      bracketedPaste: this.bracketedPaste,
    };
  }

  getKittyKeyboardFlags(): number {
    return this.kittyKeyboardFlags;
  }

  supportsModifiedEnter(): boolean {
    return this.kittyKeyboardFlags > 0 || this.win32InputMode;
  }

  getPreamble(): string {
    const parts: string[] = [];
    if (this.kittyKeyboardFlags > 0) {
      parts.push(`\x1b[=${this.kittyKeyboardFlags};1u`);
    }
    if (this.win32InputMode) {
      parts.push("\x1b[?9001h");
    }
    if (this.applicationCursorKeys) {
      parts.push("\x1b[?1h");
    }
    if (this.bracketedPaste) {
      parts.push("\x1b[?2004h");
    }
    return parts.join("");
  }

  private applyKittyKeyboardSequence(
    prefixCode: number,
    text: string,
    paramStart: number,
    paramEnd: number,
    responses: string[],
  ): boolean {
    const previousFlags = this.kittyKeyboardFlags;

    switch (prefixCode) {
      case CHAR_GT: {
        this.kittyKeyboardStack.push(previousFlags);
        const first = parseFirstParam(text, paramStart, paramEnd);
        this.kittyKeyboardFlags = first >= 0 ? first : 1;
        break;
      }
      case CHAR_EQ: {
        const mode = parseSecondParam(text, paramStart, paramEnd);
        if (mode === 0) {
          this.kittyKeyboardFlags = 0;
        } else {
          const first = parseFirstParam(text, paramStart, paramEnd);
          this.kittyKeyboardFlags = first >= 0 ? first : 0;
        }
        break;
      }
      case CHAR_LT: {
        const first = parseFirstParam(text, paramStart, paramEnd);
        const count = first > 1 ? first : 1;
        if (count > this.kittyKeyboardStack.length) {
          this.kittyKeyboardStack.length = 0;
          this.kittyKeyboardFlags = 0;
        } else {
          const newLen = this.kittyKeyboardStack.length - count;
          this.kittyKeyboardFlags = this.kittyKeyboardStack[newLen] ?? 0;
          this.kittyKeyboardStack.length = newLen;
        }
        break;
      }
      case CHAR_QUESTION:
        responses.push(`\x1b[?${this.kittyKeyboardFlags}u`);
        return false;
      default:
        return false;
    }

    return this.kittyKeyboardFlags !== previousFlags;
  }

  private applyPrivateModeSequence(
    text: string,
    paramStart: number,
    paramEnd: number,
    enable: boolean,
  ): boolean {
    let changed = false;
    let i = paramStart;

    while (i < paramEnd) {
      let code = text.charCodeAt(i);
      if (code === CHAR_SEMICOLON) {
        i += 1;
        continue;
      }

      let mode = code - CHAR_0;
      i += 1;
      while (i < paramEnd) {
        code = text.charCodeAt(i);
        if (code === CHAR_SEMICOLON) {
          i += 1;
          break;
        }
        mode = mode * 10 + (code - CHAR_0);
        i += 1;
      }

      if (mode === WIN32_INPUT_MODE) {
        if (this.win32InputMode !== enable) {
          this.win32InputMode = enable;
          changed = true;
        }
      } else if (mode === APPLICATION_CURSOR_KEYS_MODE) {
        if (this.applicationCursorKeys !== enable) {
          this.applicationCursorKeys = enable;
          changed = true;
        }
      } else if (mode === BRACKETED_PASTE_MODE) {
        if (this.bracketedPaste !== enable) {
          this.bracketedPaste = enable;
          changed = true;
        }
      }
    }

    return changed;
  }
}
