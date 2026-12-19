export type EditCommand = "undo" | "redo";

const HISTORY_INPUT_TYPE: Record<EditCommand, string> = {
  undo: "historyUndo",
  redo: "historyRedo",
};

/**
 * Runs the Edit menu's Undo or Redo where the user is typing. An editor that keeps its own history
 * answers the standard history input event; anything else gets the browser's own command.
 */
export function runEditCommand(command: EditCommand): void {
  const target = document.activeElement;
  if (target instanceof HTMLElement && target.isContentEditable) {
    const request = new InputEvent("beforeinput", {
      inputType: HISTORY_INPUT_TYPE[command],
      bubbles: true,
      cancelable: true,
    });
    target.dispatchEvent(request);
    if (request.defaultPrevented) return;
  }
  document.execCommand(command);
}
