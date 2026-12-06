import { isModifierKeyCode } from "../shortcut-string";
import { matchesCombo, type KeyboardShortcutInput } from "./key-event";
import { byPrecedence, type EffectiveKeybinding, type RankedBinding } from "./keybinding-registry";

const DEFAULT_CHORD_TIMEOUT_MS = 1500;

export type ChordMatch =
  | { kind: "matched"; binding: EffectiveKeybinding }
  | { kind: "pending" }
  | { kind: "none" };

/**
 * Matches key presses against a set of bindings, one step at a time, for a
 * surface that reads keys itself while it holds the keyboard. Unlike the
 * registry it runs no action and ignores `when`: the caller picks the bindings.
 * Matches order as in the registry, so a key the surface was opened with keeps
 * the same meaning inside it.
 */
export interface ChordMatcher {
  keyDown(
    event: KeyboardShortcutInput,
    bindings: readonly EffectiveKeybinding[],
    isMac: boolean,
  ): ChordMatch;
  /** Drops a pending chord. */
  reset(): void;
}

export function createChordMatcher(options: { timeoutMs?: number } = {}): ChordMatcher {
  const timeoutMs = options.timeoutMs ?? DEFAULT_CHORD_TIMEOUT_MS;
  let step = 0;
  let candidates: readonly EffectiveKeybinding[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;

  function reset(): void {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    step = 0;
    candidates = [];
  }

  function advance(nextStep: number, next: readonly EffectiveKeybinding[]): ChordMatch {
    reset();
    step = nextStep;
    candidates = next;
    timer = setTimeout(reset, timeoutMs);
    return { kind: "pending" };
  }

  return {
    keyDown(event, bindings, isMac) {
      if (isModifierKeyCode(event.code)) {
        return step > 0 ? { kind: "pending" } : { kind: "none" };
      }
      const currentStep = step;
      const pool = currentStep === 0 ? bindings : candidates;
      const matches: Array<RankedBinding & { completes: boolean }> = [];
      for (const binding of pool) {
        const combo = binding.parsedChord[currentStep];
        if (!combo || !matchesCombo(combo, event, isMac)) continue;
        matches.push({
          binding,
          rank: 0,
          completes: binding.parsedChord.length === currentStep + 1,
        });
      }
      const first = matches.sort(byPrecedence)[0];
      if (first?.completes) {
        reset();
        return { kind: "matched", binding: first.binding };
      }
      if (first) {
        return advance(
          currentStep + 1,
          matches.flatMap((match) => (match.completes ? [] : [match.binding])),
        );
      }
      reset();
      return { kind: "none" };
    },
    reset,
  };
}
