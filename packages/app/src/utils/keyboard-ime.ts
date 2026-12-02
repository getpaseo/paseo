/**
 * Whether a key event belongs to an active IME composition. Composition keys (candidate
 * confirm, cancel, navigation) belong to the text field, never to shortcuts or dismissal.
 *
 * Chromium and Firefox set `isComposing`. WebKit reports the Enter, Escape, and arrow keys
 * that act on a candidate with `isComposing: false` and `keyCode: 229`. Some IMEs report
 * `key: "Process"`.
 */
export function isImeComposingKeyboardEvent(event: {
  isComposing?: boolean;
  keyCode?: number;
  key?: string;
}): boolean {
  return Boolean(event.isComposing) || event.keyCode === 229 || event.key === "Process";
}
