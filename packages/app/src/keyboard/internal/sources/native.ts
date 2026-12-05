import { matchesKeyboardShortcutContext } from "../../keyboard-shortcuts";
import type { KeyCombo } from "../../shortcut-string";
import {
  evaluateWhen,
  type ActionScopeSnapshot,
  type ActionScopeStore,
} from "../action-scope-store";
import { focusSurfaces } from "../focus-surfaces";
import type { KeybindingRegistry } from "../keybinding-registry";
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

export interface HardwareKeyboardRegistryDeps {
  keybindingRegistry?: KeybindingRegistry;
  scopeStore?: ActionScopeStore;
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

interface HardwareClaimState {
  claimed: ClaimedShortcut[];
  claimsPlainEnter: boolean;
}

interface HardwareClaimCollector {
  shortcuts: Map<string, ClaimedShortcut>;
  claimsPlainEnter: boolean;
}

function isPlainEnterCombo(combo: KeyCombo): boolean {
  return combo.code === "Enter" && !combo.shift && !combo.alt;
}

function addClaimedCombo(collector: HardwareClaimCollector, combo: KeyCombo): void {
  // PaseoHardwareKeyboardModule checks `overlayKeys.contains("Enter")` to
  // suppress composer Return submission; routing unmodified chord-continuation
  // Enter there avoids a duplicate UIKeyCommand and prevents premature submit.
  if (isPlainEnterCombo(combo)) {
    collector.claimsPlainEnter = true;
    return;
  }
  const shift = combo.shift === true;
  const alt = combo.alt === true;
  for (const code of combo.code === "Digit" ? DIGIT_CODES : [combo.code]) {
    const key = `${code}:${shift}:${alt}`;
    collector.shortcuts.set(key, { code, shift, alt });
  }
}

function resolveRegistryClaimSnapshot(
  scopeStore: ActionScopeStore,
  policy: KeyboardPolicyInput | null,
  commandCenterOpen: boolean,
): ActionScopeSnapshot {
  const scopeSnapshot = scopeStore.getSnapshot();
  const effectiveCommandCenter = commandCenterOpen || scopeSnapshot.context.commandCenter;
  const focusScope = focusSurfaces.resolve(effectiveCommandCenter, true);

  return {
    activeScopes: scopeSnapshot.activeScopes,
    context: {
      ...scopeSnapshot.context,
      mac: policy?.isMac ?? scopeSnapshot.context.mac,
      desktop: policy?.usesDesktopBindings ?? scopeSnapshot.context.desktop,
      commandCenter: effectiveCommandCenter,
      focusScope,
      editable: focusScope === "message-input" || focusScope === "editable",
      terminal: focusScope === "terminal",
    },
  };
}

function collectPolicyClaims(
  collector: HardwareClaimCollector,
  policy: KeyboardPolicyInput,
  commandCenterOpen: boolean,
): void {
  const context = {
    isMac: policy.isMac,
    usesDesktopBindings: policy.usesDesktopBindings,
    commandCenterOpen,
    focusScope: focusSurfaces.resolve(commandCenterOpen, true),
  };

  if (policy.chordState && policy.chordState.step > 0) {
    const step = policy.chordState.step;
    for (const index of policy.chordState.candidateIndices) {
      const binding = policy.bindings[index];
      const combo = binding?.parsedChord[step];
      if (!combo || binding.preventDefault === false) continue;
      if (!isClaimableCombo(combo, true)) continue;
      if (!matchesKeyboardShortcutContext(binding.when, context)) continue;
      addClaimedCombo(collector, combo);
    }
    return;
  }

  for (const binding of policy.bindings) {
    const combo = binding.parsedChord[0];
    if (!combo || binding.preventDefault === false) continue;
    if (!isClaimableCombo(combo, false)) continue;
    if (!matchesKeyboardShortcutContext(binding.when, context)) continue;
    addClaimedCombo(collector, combo);
  }
}

function collectRegistryClaims(
  collector: HardwareClaimCollector,
  deps: { keybindingRegistry: KeybindingRegistry; scopeStore: ActionScopeStore },
  policy: KeyboardPolicyInput | null,
  commandCenterOpen: boolean,
): void {
  const evalSnapshot = resolveRegistryClaimSnapshot(deps.scopeStore, policy, commandCenterOpen);
  const chordState = deps.keybindingRegistry.getChordState();
  const isChordContinuation = chordState.step > 0;
  const step = isChordContinuation ? chordState.step : 0;
  const bindings = isChordContinuation
    ? chordState.candidateIds.flatMap((id) => {
        const found = deps.keybindingRegistry.getBinding(id);
        return found ? [found] : [];
      })
    : deps.keybindingRegistry.getBindings();

  for (const binding of bindings) {
    const combo = binding.parsedChord[step];
    if (!combo || !binding.preventDefault) continue;
    if (!isClaimableCombo(combo, isChordContinuation)) continue;
    if (!evaluateWhen(binding.when, evalSnapshot)) continue;
    addClaimedCombo(collector, combo);
  }
}

function compareClaimEntries(
  [leftKey]: [string, ClaimedShortcut],
  [rightKey]: [string, ClaimedShortcut],
): number {
  if (leftKey < rightKey) return -1;
  if (leftKey > rightKey) return 1;
  return 0;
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
  deps?: HardwareKeyboardRegistryDeps,
): HardwareClaimState {
  if (policy && !policy.enabled) {
    return { claimed: [], claimsPlainEnter: false };
  }

  const collector: HardwareClaimCollector = {
    shortcuts: new Map<string, ClaimedShortcut>(),
    claimsPlainEnter: false,
  };

  if (policy) {
    collectPolicyClaims(collector, policy, commandCenterOpen);
  }

  if (deps?.keybindingRegistry && deps.scopeStore) {
    collectRegistryClaims(
      collector,
      { keybindingRegistry: deps.keybindingRegistry, scopeStore: deps.scopeStore },
      policy,
      commandCenterOpen,
    );
  }

  return {
    claimed: [...collector.shortcuts.entries()]
      .sort(compareClaimEntries)
      .map(([, shortcut]) => shortcut),
    claimsPlainEnter: collector.claimsPlainEnter,
  };
}

function serializeClaimed(shortcuts: readonly ClaimedShortcut[]): string {
  return shortcuts.map((s) => `${s.code}:${s.shift}:${s.alt}`).join("|");
}

function mergeOverlayKeys(baseKeys: readonly string[], claimsPlainEnter: boolean): string[] {
  if (!claimsPlainEnter || baseKeys.includes("Enter")) {
    return [...baseKeys];
  }
  return [...baseKeys, "Enter"];
}

export function createHardwareKeyboardSource(
  source: HardwareKeySource,
  registryDeps?: HardwareKeyboardRegistryDeps,
) {
  let policy: KeyboardPolicyInput | null = null;
  let updateClaims = () => {};
  let updateOverlayKeys = () => {};
  let lastClaimedKey: string | null = null;
  let lastOverlayKey: string | null = null;
  let claimsPlainEnter = false;

  function commitOverlayKeys(nextKeys: readonly string[]): void {
    const nextKey = nextKeys.join("|");
    if (lastOverlayKey === nextKey) {
      return;
    }
    lastOverlayKey = nextKey;
    source.setOverlayKeys(nextKeys);
  }

  function commitClaims(next: HardwareClaimState): void {
    if (claimsPlainEnter !== next.claimsPlainEnter) {
      claimsPlainEnter = next.claimsPlainEnter;
      updateOverlayKeys();
    }
    const nextKey = serializeClaimed(next.claimed);
    if (lastClaimedKey === nextKey) {
      return;
    }
    lastClaimedKey = nextKey;
    source.setClaimedShortcuts(next.claimed);
  }

  return {
    publishPolicy(next: KeyboardPolicyInput) {
      policy = next;
      updateClaims();
    },
    attach(handlers: KeyboardSourceHandlers): () => void {
      lastClaimedKey = null;
      lastOverlayKey = null;
      claimsPlainEnter = false;
      updateOverlayKeys = () =>
        commitOverlayKeys(mergeOverlayKeys(overlays.getKeys(), claimsPlainEnter));
      updateClaims = () =>
        commitClaims(claimedShortcuts(policy, handlers.commandCenterOpen(), registryDeps));
      updateOverlayKeys();
      updateClaims();
      const unsubscribeOverlays = overlays.subscribe(updateOverlayKeys);
      const unsubscribeFocus = focusSurfaces.subscribe(() => updateClaims());
      const unsubscribeCommandCenter = handlers.subscribeCommandCenter(() => updateClaims());
      const unsubscribeScopeStore =
        registryDeps?.scopeStore?.subscribe(() => updateClaims()) ?? (() => {});
      const unsubscribeKeybindingRegistry =
        registryDeps?.keybindingRegistry?.subscribe(() => updateClaims()) ?? (() => {});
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
        unsubscribeKeybindingRegistry();
        unsubscribeScopeStore();
        unsubscribeFocus();
        unsubscribeCommandCenter();
        unsubscribeOverlays();
        updateClaims = () => {};
        updateOverlayKeys = () => {};
        claimsPlainEnter = false;
        if (lastOverlayKey !== null && lastOverlayKey !== "") {
          source.setOverlayKeys([]);
        }
        if (lastClaimedKey !== null && lastClaimedKey !== "") {
          source.setClaimedShortcuts([]);
        }
        lastOverlayKey = null;
        lastClaimedKey = null;
      };
    },
  };
}
