import {
  resolveKeyboardShortcut,
  type ChordState,
  type KeyboardShortcutInput,
  type ParsedShortcutBinding,
} from "@/keyboard/keyboard-shortcuts";

export type SwitcherHudKeyAction =
  | { kind: "cancel"; nextChordState: ChordState }
  | { kind: "chord-pending"; nextChordState: ChordState }
  | { kind: "commit-selected"; nextChordState: ChordState }
  | { kind: "commit-index"; index: number; nextChordState: ChordState }
  | { kind: "step"; delta: 1 | -1; nextChordState: ChordState }
  | { kind: "none"; nextChordState: ChordState };

export function createEmptySwitcherChordState(): ChordState {
  return { candidateIndices: [], step: 0, timeoutId: null };
}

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

function resolveBuiltInHudKeyAction(
  event: KeyboardShortcutInput,
  nextChordState: ChordState,
): SwitcherHudKeyAction {
  if (event.key === "Enter" || event.code === "Enter") {
    return { kind: "commit-selected", nextChordState };
  }
  if (event.key === "ArrowDown" || event.code === "ArrowDown") {
    return { kind: "step", delta: 1, nextChordState };
  }
  if (event.key === "ArrowUp" || event.code === "ArrowUp") {
    return { kind: "step", delta: -1, nextChordState };
  }
  if (event.key === "Tab" || event.code === "Tab") {
    return { kind: "step", delta: event.shiftKey ? -1 : 1, nextChordState };
  }

  const digit = parseQuickDigit(event);
  if (digit !== null) {
    return { kind: "commit-index", index: digit - 1, nextChordState };
  }

  return { kind: "none", nextChordState };
}

/**
 * Resolves a keydown event while the workspace switcher HUD is open.
 *
 * `Escape` always cancels. Configured `workspace.switcher.cycle` bindings (including multi-step
 * chords whose first or later step collides with a built-in picker key such as `Ctrl+Enter Ctrl+J`
 * or `Ctrl+K Ctrl+Enter`) are resolved before built-in picker keys (`Enter`, `ArrowUp`/`ArrowDown`,
 * `Tab`, `1`–`5`) so custom rebinds step cleanly instead of committing early.
 */
export function resolveSwitcherHudKeyAction(input: {
  event: KeyboardShortcutInput;
  bindings: readonly ParsedShortcutBinding[];
  isMac: boolean;
  usesDesktopBindings: boolean;
  chordState?: ChordState;
  onChordReset?: () => void;
}): SwitcherHudKeyAction {
  const { event } = input;
  const currentChord = input.chordState ?? createEmptySwitcherChordState();
  if (event.key === "Escape" || event.code === "Escape") {
    if (currentChord.timeoutId !== null) {
      clearTimeout(currentChord.timeoutId);
    }
    return { kind: "cancel", nextChordState: createEmptySwitcherChordState() };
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
    chordState: currentChord,
    onChordReset: input.onChordReset ?? (() => {}),
    bindings: cycleBindings,
  });

  if (
    resolved.match?.action === "workspace.switcher.cycle" &&
    resolved.match.payload &&
    "delta" in resolved.match.payload
  ) {
    return {
      kind: "step",
      delta: resolved.match.payload.delta,
      nextChordState: resolved.nextChordState,
    };
  }

  if (resolved.nextChordState.step > 0) {
    return { kind: "chord-pending", nextChordState: resolved.nextChordState };
  }

  return resolveBuiltInHudKeyAction(event, resolved.nextChordState);
}
