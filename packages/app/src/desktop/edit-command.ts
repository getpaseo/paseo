export type EditCommand = "undo" | "redo";

const HISTORY_INPUT_TYPE: Record<EditCommand, string> = {
  undo: "historyUndo",
  redo: "historyRedo",
};

/**
 * Runs the Edit menu's Undo or Redo in the editor that has focus, and reports whether it did. An
 * editor that keeps its own history answers the standard history input event. Anything else is
 * left to the browser's own command.
 */
export function runEditCommand(command: EditCommand): boolean {
  const target = document.activeElement;
  if (!(target instanceof HTMLElement) || !target.isContentEditable) return false;
  const request = new InputEvent("beforeinput", {
    inputType: HISTORY_INPUT_TYPE[command],
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(request);
  return request.defaultPrevented;
}
