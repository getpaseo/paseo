import type { EffectiveKeybinding } from "./keybinding-registry";
import { parseBindingChord } from "./key-event";

/** A binding shipped on the `Digit` wildcard stands for every digit 1-9. */
function bindsDigitWildcard(binding: EffectiveKeybinding): boolean {
  return parseBindingChord(binding.defaultCombo).at(-1)?.code === "Digit";
}

/** Keeps a 1-9 binding on all nine digits when the user records a new modifier for it. */
export function normalizeCapturedCombo(binding: EffectiveKeybinding, combo: string): string {
  return bindsDigitWildcard(binding) ? combo.replace(/(^|\+)[1-9]$/, "$1Digit") : combo;
}

/** A 1-9 binding needs a final digit; earlier combos may be any chord prefix. */
export function isCaptureComplete(
  binding: EffectiveKeybinding,
  combos: readonly string[],
): boolean {
  const lastCombo = combos.at(-1);
  if (!lastCombo) return false;
  return !bindsDigitWildcard(binding) || /(^|\+)(Digit|[1-9])$/.test(lastCombo);
}
