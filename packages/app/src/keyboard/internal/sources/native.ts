import type { ActiveScopes } from "@/actions";
import { resolveModifiers, type KeyCombo } from "../../shortcut-string";
import { focusSurfaces } from "../focus-surfaces";
import { evaluateWhen } from "../when";
import { overlays } from "../overlays";
import {
  nativeKeyboardInput,
  type KeyboardPolicyInput,
  type KeyboardSourceHandlers,
} from "./contract";
import type { ClaimedShortcut, HardwareKeyboardEvent, ShortcutClaimPolicy } from "./hardware";

interface HardwareKeySource {
  subscribe(handler: (event: HardwareKeyboardEvent) => void): () => void;
  subscribeBlur?(handler: () => void): () => void;
  setOverlayKeys(keys: readonly string[]): void;
  setClaimedShortcuts(shortcuts: readonly ClaimedShortcut[]): void;
  claimPolicy: ShortcutClaimPolicy;
}

const DIGIT_CODES = Array.from({ length: 9 }, (_, index) => `Digit${index + 1}`);

function isTypingCombo(combo: KeyCombo, isChordContinuation: boolean): boolean {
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

/** The iOS terminal takes Ctrl and Cmd+Left/Right natively, so a shortcut on them needs a claim. */
function isTerminalCombo(combo: KeyCombo): boolean {
  if (combo.shift) return false;
  return Boolean(combo.ctrl) || combo.code === "ArrowLeft" || combo.code === "ArrowRight";
}

function addClaimedCombo(
  claimed: Map<string, ClaimedShortcut>,
  combo: KeyCombo,
  isMac: boolean,
): void {
  const shift = combo.shift === true;
  const alt = combo.alt === true;
  const { ctrl, meta } = resolveModifiers(combo, isMac);
  const modifiers: Omit<ClaimedShortcut, "code"> = { shift, alt };
  if (ctrl) modifiers.ctrl = true;
  if (meta) modifiers.meta = true;
  for (const code of combo.code === "Digit" ? DIGIT_CODES : [combo.code]) {
    const key = `${code}:${shift}:${alt}:${ctrl}:${meta}`;
    claimed.set(key, { code, ...modifiers });
  }
}

/**
 * The shortcuts the focused control would otherwise swallow. The native side
 * sees each press first and cannot wait for the pipeline to decide, so it is
 * told these keys up front.
 *
 * `every-shortcut` is for a view that reads all keys, such as a terminal or
 * code editor: every shortcut bound in the current focus context. A code
 * editor declares the `"editable"` focus surface so `when: { editable: false }`
 * shortcuts stay excluded from its claims instead of swallowing keys.
 *
 * `typing-keys` is for text controls: without a claim, Shift+Tab cycles the
 * agent mode and the composer also inserts a tab. Cmd and Ctrl combos do not
 * type, and the platform's own editing combos stay with the text control through
 * `editable: false`. Unmodified keys belong to overlays and the composer's
 * Return unless a multi-step chord is awaiting its next key.
 */
function claimedShortcuts(
  claimPolicy: ShortcutClaimPolicy,
  policy: KeyboardPolicyInput | null,
  commandCenterOpen: boolean,
  activeScopes: ActiveScopes,
): ClaimedShortcut[] {
  if (!policy?.enabled) return [];
  const typingKeysOnly = claimPolicy !== "every-shortcut";
  const context = {
    isMac: policy.isMac,
    usesDesktopBindings: policy.usesDesktopBindings,
    commandCenterOpen,
    focusScope: focusSurfaces.resolve(commandCenterOpen, typingKeysOnly),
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
    const isTerminalClaim =
      claimPolicy === "typing-and-terminal-keys" &&
      context.focusScope === "terminal" &&
      isTerminalCombo(combo);
    if (typingKeysOnly && !isTerminalClaim && !isTypingCombo(combo, step > 0)) continue;
    // A text field's first key is checked without the scope stack, so a scoped
    // binding never takes a key the field would type or edit with. A pending
    // chord already started inside its scope, and keeps its claim while that
    // scope stays visible.
    const scopes = typingKeysOnly && step === 0 ? [] : activeScopes;
    if (!evaluateWhen(binding.when, context, scopes)) continue;
    addClaimedCombo(claimed, combo, policy.isMac);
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
        source.setClaimedShortcuts(
          claimedShortcuts(
            source.claimPolicy,
            policy,
            handlers.commandCenterOpen(),
            handlers.activeScopes(),
          ),
        );
      updateKeys();
      updateClaims();
      const unsubscribeOverlays = overlays.subscribe(updateKeys);
      const unsubscribeFocus = focusSurfaces.subscribe(() => updateClaims());
      const unsubscribeCommandCenter = handlers.subscribeCommandCenter(() => updateClaims());
      const unsubscribeScopes = handlers.subscribeScopes(() => updateClaims());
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
        unsubscribeScopes();
        unsubscribeOverlays();
        updateClaims = () => {};
        source.setOverlayKeys([]);
        source.setClaimedShortcuts([]);
      };
    },
  };
}
