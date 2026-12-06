import { parseChordString, type KeyCombo } from "../shortcut-string";

/** What holds keyboard focus when a key is pressed. */
export type KeyboardFocusScope =
  | "terminal"
  | "message-input"
  | "command-center"
  | "editable"
  | "browser"
  | "other";

/** The live focus and platform state a key press arrives with. */
export interface KeyboardShortcutContext {
  isMac: boolean;
  usesDesktopBindings: boolean;
  focusScope: KeyboardFocusScope;
  commandCenterOpen: boolean;
}

/** The fields of a key press that matching reads, from any key source. */
export interface KeyboardShortcutInput {
  key: string;
  code: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  repeat: boolean;
}

/**
 * Parse a binding's combo string into a chord.
 *
 * An empty combo yields an empty chord, which never matches any event. That is
 * how both a user-unassigned shortcut and a binding authored without a default
 * combo are represented: one state, not two.
 */
export function parseBindingChord(combo: string): KeyCombo[] {
  if (combo === "") {
    return [];
  }
  return parseChordString(combo);
}

/** The 1-9 a `Digit` wildcard press stands for, or `null` for any other key. */
export function parseDigit(event: KeyboardShortcutInput): number | null {
  const code = event.code;
  if (code.startsWith("Digit")) {
    const value = Number(code.slice("Digit".length));
    return Number.isFinite(value) && value >= 1 && value <= 9 ? value : null;
  }
  if (code.startsWith("Numpad")) {
    const value = Number(code.slice("Numpad".length));
    return Number.isFinite(value) && value >= 1 && value <= 9 ? value : null;
  }
  const key = event.key;
  if (key >= "1" && key <= "9") {
    return Number(key);
  }
  return null;
}

function matchesKeyOrCode(combo: KeyCombo, event: KeyboardShortcutInput): boolean {
  if (combo.key === undefined) {
    return event.code === combo.code;
  }
  const eventKey = event.key.toLowerCase();
  if (eventKey === combo.key) return true;
  if (combo.shift === true && combo.shiftedKey !== undefined && eventKey === combo.shiftedKey) {
    return true;
  }
  // Recording an unsupported letter (for example Cyrillic и on KeyB)
  // stores its physical A-Z key. Dispatch must accept that same key without
  // giving Latin layouts such as Dvorak a second physical-key binding.
  if (/^[a-z]$/.test(combo.key) && /^\p{Letter}$/u.test(event.key) && !/^[a-z]$/.test(eventKey)) {
    return event.code === combo.code;
  }
  // macOS rewrites event.key when Option is held (Option+T -> "†",
  // Option+[ -> "“"), so Alt-bound letter / bracket bindings can only
  // match by event.code. Stay key-first for non-Alt bindings so Dvorak
  // keeps its logical-character matching (e.g. Cmd+V on physical Period
  // must paste, not trigger Cmd+.).
  if (combo.alt === true && event.code === combo.code) return true;
  return combo.codeFallback === true && event.code === combo.code;
}

export function matchesCombo(
  combo: KeyCombo,
  event: KeyboardShortcutInput,
  isMac: boolean,
): boolean {
  if (combo.mod) {
    if (isMac) {
      if (!event.metaKey) return false;
      if (!!combo.ctrl !== event.ctrlKey) return false;
    } else {
      if (!event.ctrlKey) return false;
      if (!!combo.meta !== event.metaKey) return false;
    }
  } else {
    if (!!combo.meta !== event.metaKey) return false;
    if (!!combo.ctrl !== event.ctrlKey) return false;
  }
  if (!!combo.alt !== event.altKey) return false;
  if (!!combo.shift !== event.shiftKey) return false;
  if (combo.repeat === false && event.repeat) return false;

  if (combo.code === "Digit") {
    return parseDigit(event) !== null;
  }
  return matchesKeyOrCode(combo, event);
}
