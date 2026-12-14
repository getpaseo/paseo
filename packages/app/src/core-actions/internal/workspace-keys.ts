import { whenMatchesPlatform, type DisplayPlatform, type EffectiveKeybinding } from "@/keyboard";
import type { ShortcutKey } from "@/utils/format-shortcut";
import { chordStringToShortcutKeys } from "@/keyboard/shortcut-string";

type ModifierKey = "Alt" | "Meta" | "Control";

function firstBinding(
  bindings: readonly EffectiveKeybinding[],
  actionId: string,
  platform: DisplayPlatform,
): EffectiveKeybinding | null {
  return (
    bindings.find(
      (binding) => binding.actionId === actionId && whenMatchesPlatform(binding.when, platform),
    ) ?? null
  );
}

/**
 * The `KeyboardEvent.key` whose hold reveals the sidebar's 1-9 workspace
 * badges, or `null` when no badges should appear.
 *
 * It must be the one modifier of the jump binding on this platform. Anything
 * else (unassigned, rebound to one digit, a chord, or a second modifier) yields
 * `null`, because the badges would advertise more than the shortcut delivers.
 */
export function getWorkspaceIndexJumpModifierKey(
  platform: DisplayPlatform,
  bindings: readonly EffectiveKeybinding[],
): ModifierKey | null {
  const binding = firstBinding(bindings, "paseo/workspace.navigate.index", platform);
  if (!binding || binding.parsedChord.length !== 1) {
    return null;
  }
  const combo = binding.parsedChord[0];
  if (!combo || combo.code !== "Digit") {
    return null;
  }
  const modifiers = [combo.mod, combo.meta, combo.ctrl, combo.alt, combo.shift];
  if (modifiers.filter(Boolean).length !== 1) {
    return null;
  }
  if (combo.mod) return platform.isMac ? "Meta" : "Control";
  if (combo.meta) return "Meta";
  if (combo.ctrl) return "Control";
  if (combo.alt) return "Alt";
  return null;
}

function switcherActionId(delta: 1 | -1): string {
  return delta === 1 ? "paseo/workspace.switcher.next" : "paseo/workspace.switcher.previous";
}

/**
 * The modifier whose release commits the workspace switcher's highlight, or
 * `null` (an unmodified key or a chord), which makes the HUD sticky.
 */
export function getWorkspaceSwitcherReleaseModifier(input: {
  delta: 1 | -1;
  platform: DisplayPlatform;
  bindings: readonly EffectiveKeybinding[];
}): ModifierKey | null {
  const binding = firstBinding(input.bindings, switcherActionId(input.delta), input.platform);
  if (!binding || binding.parsedChord.length !== 1) {
    return null;
  }
  const combo = binding.parsedChord[0];
  if (!combo) return null;
  const { isMac } = input.platform;
  if (combo.ctrl || (combo.mod && !isMac)) return "Control";
  if (combo.alt) return "Alt";
  if (combo.meta || (combo.mod && isMac)) return "Meta";
  return null;
}

const MODIFIER_SHORTCUT_KEYS = new Set<ShortcutKey>(["ctrl", "alt", "shift", "mod", "meta"]);

/**
 * The non-modifier key of the forward switcher binding (`Tab` on desktop, `` ` ``
 * on web), so the HUD's hints name what actually cycles.
 */
export function getWorkspaceSwitcherCycleKey(input: {
  platform: DisplayPlatform;
  bindings: readonly EffectiveKeybinding[];
}): ShortcutKey | null {
  const binding = firstBinding(input.bindings, switcherActionId(1), input.platform);
  if (!binding || binding.parsedChord.length !== 1) {
    return null;
  }
  const keys = chordStringToShortcutKeys(binding.combo)[0];
  return keys?.find((token) => !MODIFIER_SHORTCUT_KEYS.has(token)) ?? null;
}
