// libghostty-vt's formatter replays cursor blink (?12h) but not the DECSCUSR shape,
// and does not say whether a program ever chose one. A replay must only set a cursor
// shape the program set explicitly, so renderers keep their own default otherwise.
// This watches output for `CSI Ps SP q`.

export type CursorStyle = 1 | 2 | 3 | 4 | 5 | 6;

export interface CursorStyleUpdate {
  /** Offset in the scanned data just after the `q` that ends the sequence. */
  readonly end: number;
  /** The explicit style, or undefined when the program reset to the default (Ps 0 or empty). */
  readonly style: CursorStyle | undefined;
}

// ESC [ + up to three digits + SP: the longest prefix that can precede a final `q`
// in a following chunk.
const MAX_PENDING_PREFIX = 8;

export class CursorStyleTracker {
  private explicit: CursorStyle | undefined;
  private recent = "";

  get style(): CursorStyle | undefined {
    return this.explicit;
  }

  set(style: CursorStyle | undefined): void {
    this.explicit = style;
  }

  /** Finds the DECSCUSR sequences that end inside `data`, in order. */
  find(data: string): CursorStyleUpdate[] {
    const hasSequence = data.includes(" q");
    const splitAcrossChunks = this.recent.endsWith(" ") && data.startsWith("q");
    if (!hasSequence && !splitAcrossChunks) {
      this.remember(data);
      return [];
    }
    const window = this.recent + data;
    const base = this.recent.length;
    const updates: CursorStyleUpdate[] = [];
    // The `q` must belong to `data`; earlier sequences were reported by earlier chunks.
    let space = window.indexOf(" q", Math.max(0, base - 1));
    while (space !== -1) {
      const update = parseDecscusr(window, space);
      if (update) {
        updates.push({ end: space + 2 - base, style: update.style });
      }
      space = window.indexOf(" q", space + 1);
    }
    this.remember(data);
    return updates;
  }

  private remember(data: string): void {
    this.recent =
      data.length >= MAX_PENDING_PREFIX
        ? data.slice(-MAX_PENDING_PREFIX)
        : (this.recent + data).slice(-MAX_PENDING_PREFIX);
  }
}

function parseDecscusr(window: string, space: number): { style: CursorStyle | undefined } | null {
  let digitsStart = space;
  while (digitsStart > 0 && isDigit(window.charCodeAt(digitsStart - 1))) {
    digitsStart -= 1;
  }
  if (window[digitsStart - 1] !== "[" || window[digitsStart - 2] !== "\x1b") {
    return null;
  }
  const parameter = digitsStart === space ? 0 : Number(window.slice(digitsStart, space));
  if (parameter === 0) {
    return { style: undefined };
  }
  if (parameter >= 1 && parameter <= 6) {
    return { style: parameter as CursorStyle };
  }
  // A style libghostty-vt ignores leaves the previous one in place.
  return null;
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}
