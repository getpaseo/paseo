// Outside the web nothing tracks which surface owns focus, so the terminal takes it
// at once. The web version defers to dialogs and editors and returns a cancel function.
export function requestTerminalAutofocus(
  requestTerminalFocus: () => void,
): (() => void) | undefined {
  requestTerminalFocus();
  return undefined;
}
