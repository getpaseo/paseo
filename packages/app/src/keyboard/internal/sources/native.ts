import type { KeyCombo } from "../../shortcut-string";
import { focusSurfaces } from "../focus-surfaces";
import { evaluateWhen } from "../when";
import { overlays } from "../overlays";
import {
  nativeKeyboardInput,
  type KeyboardPolicyInput,
  type KeyboardSourceHandlers,
} from "./contract";
import type { ClaimedShortcut, HardwareKeyboardEvent } from "./hardware";

interface HardwareKeySource {
  subscribe(handler: (event: HardwareKeyboardEvent) => void): () => void;
  subscribeBlur?(handler: () => void): () => void;
  setOverlayKeys(keys: readonly string[]): void;
  setClaimedShortcuts(shortcuts: readonly ClaimedShortcut[]): void;
}

const DIGIT_CODES = Array.from({ length: 9 }, (_, index) => `Digit${index + 1}`);

function isClaimableCombo(combo: KeyCombo, isChordContinuation: boolean): boolean {
  // Cmd/Ctrl combos are never typed into text controls, and Backspace must
  // stay with text fields so deletion is never intercepted.
  if (combo.meta || combo.ctrl || combo.mod) {
    return false;
  }
  if (combo.code === "Backspace") {
    return false;
  }
  if (isChordContinuation) {
    return true;
  }
  return Boolean(combo.shift || combo.alt);
}

function addClaimedCombo(claimed: Map<string, ClaimedShortcut>, combo: KeyCombo): void {
  const shift = combo.shift === true;
  const alt = combo.alt === true;
  for (const code of combo.code === "Digit" ? DIGIT_CODES : [combo.code]) {
    const key = `${code}:${shift}:${alt}`;
    claimed.set(key, { code, shift, alt });
  }
}

/**
 * The shortcuts a focused text control would otherwise type or act on.
 *
 * The native window observes every press but cannot wait for the pipeline to
 * decide, so it has to claim these keys up front: without a claim, Shift+Tab
 * cycles the agent mode and the composer also inserts a tab. Cmd and Ctrl
 * combos do not type, and the platform's own editing combos stay with the text
 * control through `editable: false`. Unmodified keys belong to overlays and the
 * composer's Return unless a multi-step chord is awaiting its next key.
 */
function claimedShortcuts(
  policy: KeyboardPolicyInput | null,
  commandCenterOpen: boolean,
): ClaimedShortcut[] {
  if (!policy?.enabled) return [];
  const context = {
    isMac: policy.isMac,
    usesDesktopBindings: policy.usesDesktopBindings,
    commandCenterOpen,
    focusScope: focusSurfaces.resolve(commandCenterOpen, true),
  };
  const step = policy.chordState?.step ?? 0;
  const candidateIds = new Set(policy.chordState?.candidateIds ?? []);
  const bindings =
    step > 0 ? policy.bindings.filter((binding) => candidateIds.has(binding.id)) : policy.bindings;
  const claimed = new Map<string, ClaimedShortcut>();
  for (const binding of bindings) {
    const combo = binding.parsedChord[step];
    if (!combo) continue;
    // The resolver suppresses every step that only advances a chord; the
    // action's pass-through policy applies to the completing step alone.
    const completes = binding.parsedChord.length === step + 1;
    if (completes && !binding.preventDefault) continue;
    if (!isClaimableCombo(combo, step > 0)) continue;
    // A pending chord's candidates already passed `when`, with the scope stack,
    // when the registry accepted the first key. A first key is checked here
    // without the scope stack, so a binding that needs a named scope never
    // claims one.
    if (step === 0 && !evaluateWhen(binding.when, context, [])) continue;
    addClaimedCombo(claimed, combo);
  }
  return [...claimed.values()];
}

export function createHardwareKeyboardSource(source: HardwareKeySource) {
  let policy: KeyboardPolicyInput | null = null;
  let updateClaims = () => {};

  return {
    publishPolicy(next: KeyboardPolicyInput) {
      policy = next;
      updateClaims();
    },
    attach(handlers: KeyboardSourceHandlers): () => void {
      const updateKeys = () => source.setOverlayKeys(overlays.getKeys());
      updateClaims = () =>
        source.setClaimedShortcuts(claimedShortcuts(policy, handlers.commandCenterOpen()));
      updateKeys();
      updateClaims();
      const unsubscribeOverlays = overlays.subscribe(updateKeys);
      const unsubscribeFocus = focusSurfaces.subscribe(() => updateClaims());
      const unsubscribeCommandCenter = handlers.subscribeCommandCenter(() => updateClaims());
      const unsubscribeHardware = source.subscribe((input) => {
        const event = { ...input, preventDefault() {}, stopPropagation() {} };
        if (input.phase === "up") {
          handlers.keyUp(event);
          return;
        }
        handlers.keyDown(
          nativeKeyboardInput(event, focusSurfaces.resolve(handlers.commandCenterOpen())),
        );
      });
      const unsubscribeBlur = source.subscribeBlur?.(() => handlers.blur()) ?? (() => {});
      return () => {
        unsubscribeBlur();
        unsubscribeHardware();
        unsubscribeFocus();
        unsubscribeCommandCenter();
        unsubscribeOverlays();
        updateClaims = () => {};
        source.setOverlayKeys([]);
        source.setClaimedShortcuts([]);
      };
    },
  };
}
