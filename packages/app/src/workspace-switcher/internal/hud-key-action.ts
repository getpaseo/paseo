import {
  resolveKeyboardShortcut,
  type KeyboardShortcutInput,
  type ParsedShortcutBinding,
} from "@/keyboard/keyboard-shortcuts";

export type SwitcherHudKeyAction =
  | { kind: "cancel" }
  | { kind: "commit-selected" }
  | { kind: "commit-index"; index: number }
  | { kind: "step"; delta: 1 | -1 }
  | null;

function parseQuickDigit(event: KeyboardShortcutInput): number | null {
  const codeMatch = /^(?:Digit|Numpad)([1-5])$/.exec(event.code);
  if (codeMatch) {
    return Number(codeMatch[1]);
  }
  if (/^[1-5]$/.test(event.key)) {
    return Number(event.key);
  }
  return null;
}

/**
 * Resolves a keydown event while the workspace switcher HUD is open.
 *
 * `Escape` always cancels. The configured `workspace.switcher.cycle` binding is resolved before
 * built-in picker keys (`Enter`, `ArrowUp`/`ArrowDown`, `Tab`, `1`–`5`) so custom rebinds such as
 * `Ctrl+Enter` or `Ctrl+1` continue stepping instead of triggering built-in commit actions.
 */
export function resolveSwitcherHudKeyAction(input: {
  event: KeyboardShortcutInput;
  bindings: readonly ParsedShortcutBinding[];
  isMac: boolean;
  usesDesktopBindings: boolean;
}): SwitcherHudKeyAction {
  const { event } = input;
  if (event.key === "Escape" || event.code === "Escape") {
    return { kind: "cancel" };
  }

  const cycleBindings = input.bindings.filter(
    (binding) => binding.action === "workspace.switcher.cycle",
  );
  const resolved = resolveKeyboardShortcut({
    event,
    context: {
      isMac: input.isMac,
      usesDesktopBindings: input.usesDesktopBindings,
      focusScope: "other",
      commandCenterOpen: false,
    },
    chordState: { candidateIndices: [], step: 0, timeoutId: null },
    onChordReset: () => {},
    bindings: cycleBindings,
  });
  if (
    resolved.match?.action === "workspace.switcher.cycle" &&
    resolved.match.payload &&
    "delta" in resolved.match.payload
  ) {
    return { kind: "step", delta: resolved.match.payload.delta };
  }

  if (event.key === "Enter" || event.code === "Enter") {
    return { kind: "commit-selected" };
  }
  if (event.key === "ArrowDown" || event.code === "ArrowDown") {
    return { kind: "step", delta: 1 };
  }
  if (event.key === "ArrowUp" || event.code === "ArrowUp") {
    return { kind: "step", delta: -1 };
  }
  if (event.key === "Tab" || event.code === "Tab") {
    return { kind: "step", delta: event.shiftKey ? -1 : 1 };
  }

  const digit = parseQuickDigit(event);
  if (digit !== null) {
    return { kind: "commit-index", index: digit - 1 };
  }

  return null;
}
