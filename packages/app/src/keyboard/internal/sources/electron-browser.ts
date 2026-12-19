import type { KeyCombo } from "../../shortcut-string";
import type { KeyboardShortcutInput } from "../key-event";
import type { EffectiveKeybinding, RegistryChordState } from "../keybinding-registry";
import { evaluateWhen, toWhenClauses } from "../when";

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
  bindings: readonly EffectiveKeybinding[];
  chordState?: RegistryChordState;
  isMac: boolean;
  usesDesktopBindings: boolean;
}

export function shouldPublishBrowserShortcutPolicy(input: {
  isBrowserInput: boolean;
  nextChordState: RegistryChordState;
  previousChordState: RegistryChordState;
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

/** `false` when the binding never fires in a text field, so the pane forwards it only outside one. */
function editableGuard(binding: EffectiveKeybinding): false | undefined {
  return toWhenClauses(binding.when).every((clause) => clause.editable === false)
    ? false
    : undefined;
}

function canCrossBrowserBoundary(binding: EffectiveKeybinding, isMac: boolean): boolean {
  const isWorkspaceHistory =
    binding.actionId === "paseo/workspace.history.back" ||
    binding.actionId === "paseo/workspace.history.forward";
  return binding.parsedChord.every((combo) => {
    const prefix = prefixFromCombo(combo, isMac, editableGuard(binding), binding.holdRelease);
    return (
      prefix !== null && (isWorkspaceHistory || !isBrowserNativeNavigationPrefix(prefix, isMac))
    );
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

  const step = input.chordState?.step ?? 0;
  const candidateIds = new Set(input.chordState?.candidateIds ?? []);
  const candidates =
    step > 0 ? input.bindings.filter((binding) => candidateIds.has(binding.id)) : input.bindings;

  for (const binding of candidates) {
    if (!evaluateWhen(binding.when, context, [])) {
      continue;
    }
    if (!canCrossBrowserBoundary(binding, input.isMac)) {
      continue;
    }
    const combo = binding.parsedChord[step];
    if (!combo) {
      continue;
    }
    const prefix = prefixFromCombo(combo, input.isMac, editableGuard(binding), binding.holdRelease);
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

export function buildBrowserKeyboardPolicy(
  input: BrowserShortcutPolicyInput,
): BrowserKeyboardPolicy {
  const idlePrefixes = buildBrowserShortcutPrefixes({ ...input, chordState: undefined });
  const prefixes =
    input.chordState && input.chordState.step > 0
      ? buildBrowserShortcutPrefixes(input)
      : idlePrefixes;
  const menuPrefixes = [...idlePrefixes];
  if (!input.isMac) {
    const closeWindowGuard: BrowserShortcutPrefix = {
      alt: false,
      code: "KeyW",
      control: true,
      key: "w",
      meta: false,
      shift: false,
    };
    if (!menuPrefixes.some((prefix) => prefixKey(prefix) === prefixKey(closeWindowGuard))) {
      menuPrefixes.push(closeWindowGuard);
    }
  }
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
