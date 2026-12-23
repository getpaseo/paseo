import {
  whenMatchesPlatform,
  type ChordMatcher,
  type DisplayPlatform,
  type EffectiveKeybinding,
  type KeyboardShortcutInput,
} from "@/keyboard";

export type SwitcherHudKeyAction =
  | { kind: "cancel" }
  | { kind: "chord-pending" }
  | { kind: "commit-selected" }
  | { kind: "commit-index"; index: number }
  | { kind: "step"; delta: 1 | -1 }
  | { kind: "none" };

function switcherDelta(actionId: string): 1 | -1 | null {
  if (actionId === "paseo/workspace.switcher.next") return 1;
  if (actionId === "paseo/workspace.switcher.previous") return -1;
  return null;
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

function resolveBuiltInHudKeyAction(event: KeyboardShortcutInput): SwitcherHudKeyAction {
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

  return { kind: "none" };
}

/**
 * Resolves a keydown event while the workspace switcher HUD is open.
 *
 * `Escape` always cancels. The switcher's own bindings (including multi-step chords whose first
 * or later step collides with a built-in picker key such as `Ctrl+Enter Ctrl+J` or
 * `Ctrl+K Ctrl+Enter`) are resolved before built-in picker keys (`Enter`, `ArrowUp`/`ArrowDown`,
 * `Tab`, `1`–`5`) so custom rebinds step cleanly instead of committing early.
 */
export function resolveSwitcherHudKeyAction(input: {
  event: KeyboardShortcutInput;
  bindings: readonly EffectiveKeybinding[];
  platform: DisplayPlatform;
  chord: ChordMatcher;
}): SwitcherHudKeyAction {
  const { event, chord } = input;
  if (event.key === "Escape" || event.code === "Escape") {
    chord.reset();
    return { kind: "cancel" };
  }

  const switcherBindings = input.bindings.filter(
    (binding) =>
      switcherDelta(binding.actionId) !== null && whenMatchesPlatform(binding.when, input.platform),
  );
  const match = chord.keyDown(event, switcherBindings, input.platform.isMac);
  const delta = match.kind === "matched" ? switcherDelta(match.binding.actionId) : null;
  if (delta !== null) {
    return { kind: "step", delta };
  }
  if (match.kind === "pending") {
    return { kind: "chord-pending" };
  }
  return resolveBuiltInHudKeyAction(event);
}
