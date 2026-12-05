import {
  type ChordState,
  matchesKeyboardShortcutContext,
  type KeyboardShortcutInput,
  type ParsedShortcutBinding,
} from "../../keyboard-shortcuts";
import type { KeyCombo } from "../../shortcut-string";
import {
  evaluateWhen,
  evaluateWhenClause,
  isWhenArray,
  type ActionScopeSnapshot,
  type ActionScopeStore,
  type When,
} from "../action-scope-store";
import type { EffectiveKeybinding, KeybindingRegistry } from "../keybinding-registry";

export interface BrowserShortcutPrefix {
  alt: boolean;
  code: string;
  codeFallback?: true;
  control: boolean;
  editable?: false;
  holdRelease?: true;
  key?: string;
  meta: boolean;
  repeat?: false;
  shift: boolean;
  shiftedKey?: string;
}

export interface BrowserShortcutInput extends KeyboardShortcutInput {
  browserId: string;
  phase?: "up";
}

export interface BrowserKeyboardPolicy {
  menuPrefixes: BrowserShortcutPrefix[];
  prefixes: BrowserShortcutPrefix[];
}

interface BrowserShortcutPolicyInput {
  bindings: readonly ParsedShortcutBinding[];
  chordState?: ChordState;
  isMac: boolean;
  usesDesktopBindings: boolean;
}

export function shouldPublishBrowserShortcutPolicy(input: {
  isBrowserInput: boolean;
  nextChordState: ChordState;
  previousChordState: ChordState;
}): boolean {
  return (
    input.isBrowserInput || (input.previousChordState.step > 0 && input.nextChordState.step === 0)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseBrowserShortcutInput(value: unknown): BrowserShortcutInput | null {
  if (!isRecord(value)) {
    return null;
  }
  const { browserId, code, key } = value;
  if (typeof browserId !== "string" || browserId.length === 0) {
    return null;
  }
  if (typeof code !== "string" || typeof key !== "string") {
    return null;
  }
  if (
    typeof value.alt !== "boolean" ||
    typeof value.control !== "boolean" ||
    typeof value.meta !== "boolean" ||
    typeof value.shift !== "boolean" ||
    (value.repeat !== undefined && typeof value.repeat !== "boolean") ||
    (value.phase !== undefined && value.phase !== "down" && value.phase !== "up")
  ) {
    return null;
  }

  return {
    browserId,
    key,
    code,
    altKey: value.alt,
    ctrlKey: value.control,
    metaKey: value.meta,
    shiftKey: value.shift,
    repeat: value.repeat ?? false,
    ...(value.phase === "up" ? { phase: "up" as const } : {}),
  };
}

function prefixFromCombo(
  combo: KeyCombo,
  isMac: boolean,
  editable: false | undefined,
  holdRelease: boolean,
): BrowserShortcutPrefix | null {
  const prefix: BrowserShortcutPrefix = {
    alt: combo.alt === true,
    code: combo.code,
    control: combo.ctrl === true || (!isMac && combo.mod === true),
    meta: combo.meta === true || (isMac && combo.mod === true),
    shift: combo.shift === true,
  };
  if (combo.codeFallback === true) {
    prefix.codeFallback = true;
  }
  if (editable === false) {
    prefix.editable = false;
  }
  if (holdRelease) {
    prefix.holdRelease = true;
  }
  if (combo.key) {
    prefix.key = combo.key;
  }
  if (combo.repeat === false) {
    prefix.repeat = false;
  }
  if (combo.shiftedKey) {
    prefix.shiftedKey = combo.shiftedKey;
  }
  return prefix.meta || prefix.control || prefix.alt ? prefix : null;
}

function isBrowserNativeNavigationPrefix(prefix: BrowserShortcutPrefix, isMac: boolean): boolean {
  return (
    isMac &&
    prefix.meta &&
    !prefix.control &&
    !prefix.alt &&
    !prefix.shift &&
    (prefix.code === "BracketLeft" || prefix.code === "BracketRight")
  );
}

function canCrossBrowserBoundary(binding: ParsedShortcutBinding, isMac: boolean): boolean {
  const holdRelease = binding.action === "workspace.switcher.cycle";
  return binding.parsedChord.every((combo) => {
    const prefix = prefixFromCombo(combo, isMac, binding.when?.editable, holdRelease);
    return prefix !== null && !isBrowserNativeNavigationPrefix(prefix, isMac);
  });
}

function prefixKey(prefix: BrowserShortcutPrefix): string {
  return [
    prefix.code,
    prefix.key ?? "",
    prefix.shiftedKey ?? "",
    prefix.codeFallback ?? "",
    prefix.editable ?? "",
    prefix.control,
    prefix.meta,
    prefix.alt,
    prefix.shift,
    prefix.repeat ?? "",
  ].join(":");
}

function buildBrowserShortcutPrefixes(input: BrowserShortcutPolicyInput): BrowserShortcutPrefix[] {
  const prefixes = new Map<string, BrowserShortcutPrefix>();
  const context = {
    isMac: input.isMac,
    usesDesktopBindings: input.usesDesktopBindings,
    focusScope: "browser" as const,
    commandCenterOpen: false,
  };

  const candidates =
    input.chordState && input.chordState.step > 0
      ? input.chordState.candidateIndices
      : input.bindings.map((_, index) => index);
  const step = input.chordState?.step ?? 0;

  for (const index of candidates) {
    const binding = input.bindings[index];
    if (!binding) {
      continue;
    }
    if (!matchesKeyboardShortcutContext(binding.when, context)) {
      continue;
    }
    if (!canCrossBrowserBoundary(binding, input.isMac)) {
      continue;
    }
    const combo = binding.parsedChord[step];
    if (!combo) {
      continue;
    }
    const holdRelease = binding.action === "workspace.switcher.cycle";
    const prefix = prefixFromCombo(combo, input.isMac, binding.when?.editable, holdRelease);
    if (!prefix) {
      continue;
    }
    const key = prefixKey(prefix);
    const existing = prefixes.get(key);
    if (existing?.holdRelease) {
      prefix.holdRelease = true;
    }
    prefixes.set(key, prefix);
  }

  return [...prefixes.values()];
}

function isNonEditableInBrowserContext(
  when: When | undefined,
  snapshot: ActionScopeSnapshot,
): boolean {
  if (when === undefined) {
    return false;
  }
  if (!isWhenArray(when)) {
    return when.editable === false;
  }
  const matchingClauses = when.filter((clause) => evaluateWhenClause(clause, snapshot));
  return matchingClauses.length > 0 && matchingClauses.every((clause) => clause.editable === false);
}

function buildCloseWindowGuard(isMac: boolean): BrowserShortcutPrefix | null {
  if (isMac) {
    return null;
  }
  return {
    alt: false,
    code: "KeyW",
    control: true,
    key: "w",
    meta: false,
    shift: false,
  };
}

function canCrossBrowserChord(
  parsedChord: readonly KeyCombo[],
  isMac: boolean,
  editable: false | undefined,
  holdRelease: boolean,
): boolean {
  return parsedChord.every((combo) => {
    const prefix = prefixFromCombo(combo, isMac, editable, holdRelease);
    return prefix !== null && !isBrowserNativeNavigationPrefix(prefix, isMac);
  });
}

function appendCloseWindowGuard(
  menuPrefixes: BrowserShortcutPrefix[],
  isMac: boolean,
): BrowserShortcutPrefix[] {
  const closeWindowGuard = buildCloseWindowGuard(isMac);
  if (
    closeWindowGuard &&
    !menuPrefixes.some((prefix) => prefixKey(prefix) === prefixKey(closeWindowGuard))
  ) {
    menuPrefixes.push(closeWindowGuard);
  }
  return menuPrefixes;
}

export function buildBrowserKeyboardPolicy(
  input: BrowserShortcutPolicyInput,
): BrowserKeyboardPolicy {
  const idlePrefixes = buildBrowserShortcutPrefixes({ ...input, chordState: undefined });
  const prefixes =
    input.chordState && input.chordState.step > 0
      ? buildBrowserShortcutPrefixes(input)
      : idlePrefixes;
  const menuPrefixes = appendCloseWindowGuard([...idlePrefixes], input.isMac);
  return { menuPrefixes, prefixes };
}

/**
 * Builds the Electron guest shortcut policy from `KeybindingRegistry` and
 * `ActionScopeStore` while keeping the exact same prefix contract.
 */
export function buildBrowserKeyboardPolicyFromRegistry(input: {
  registry: KeybindingRegistry;
  scopeStore: ActionScopeStore;
  isMac: boolean;
  desktop: boolean;
}): BrowserKeyboardPolicy {
  const scopeSnapshot = input.scopeStore.getSnapshot();
  const evalSnapshot: ActionScopeSnapshot = {
    activeScopes: scopeSnapshot.activeScopes,
    context: {
      ...scopeSnapshot.context,
      mac: input.isMac,
      desktop: input.desktop,
      focusScope: "browser",
      commandCenter: false,
      editable: false,
      terminal: false,
    },
  };

  function collectPrefixes(bindings: readonly EffectiveKeybinding[], step: number) {
    const prefixes = new Map<string, BrowserShortcutPrefix>();
    for (const binding of bindings) {
      if (binding.preventDefault === false) continue;
      if (!evaluateWhen(binding.when, evalSnapshot)) continue;
      const editableGuard: false | undefined = isNonEditableInBrowserContext(
        binding.when,
        evalSnapshot,
      )
        ? false
        : undefined;
      const holdRelease = binding.actionId === "workspace.switcher.cycle";
      if (!canCrossBrowserChord(binding.parsedChord, input.isMac, editableGuard, holdRelease)) {
        continue;
      }
      const combo = binding.parsedChord[step];
      if (!combo) continue;
      const prefix = prefixFromCombo(combo, input.isMac, editableGuard, holdRelease);
      if (!prefix) continue;
      const key = prefixKey(prefix);
      const existing = prefixes.get(key);
      if (existing?.holdRelease) {
        prefix.holdRelease = true;
      }
      prefixes.set(key, prefix);
    }
    return [...prefixes.values()];
  }

  const allBindings = input.registry.getBindings();
  const idlePrefixes = collectPrefixes(allBindings, 0);
  const chordState = input.registry.getChordState();
  const prefixes =
    chordState.step > 0
      ? collectPrefixes(
          chordState.candidateIds.flatMap((id) => {
            const binding = input.registry.getBinding(id);
            return binding ? [binding] : [];
          }),
          chordState.step,
        )
      : idlePrefixes;
  const menuPrefixes = appendCloseWindowGuard([...idlePrefixes], input.isMac);
  return { menuPrefixes, prefixes };
}

interface ElectronBrowserKeySource {
  subscribe(handler: (payload: unknown) => void): (() => void) | Promise<() => void>;
  captureFocusRestore(browserId: string): void;
}
export function attachElectronBrowserSource(
  source: ElectronBrowserKeySource,
  handlers: import("./contract").KeyboardSourceHandlers,
): () => void {
  const subscription = source.subscribe((payload) => {
    const input = parseBrowserShortcutInput(payload);
    if (!input) return;
    const event = { ...input, preventDefault() {}, stopPropagation() {} };
    if (input.phase === "up") {
      handlers.keyUp(event);
      return;
    }
    handlers.keyDown({
      event,
      focusScope: "browser",
      captureFocusRestore: () => source.captureFocusRestore(input.browserId),
    });
  });
  return () => {
    if (typeof subscription === "function") subscription();
    else void subscription.then((dispose) => dispose());
  };
}
