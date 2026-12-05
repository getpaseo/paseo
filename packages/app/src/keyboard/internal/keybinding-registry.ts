import type { MessageInputKeyboardActionKind } from "@/keyboard/actions";
import {
  matchesCombo,
  parseBindingChord,
  parseDigit,
  UNASSIGNED_COMBO,
  type KeyboardShortcutInput,
  type ParsedShortcutBinding,
  type ShortcutOverrides,
} from "@/keyboard/keyboard-shortcuts";
import { isModifierKeyCode, isPrintableKeyCombo, type KeyCombo } from "@/keyboard/shortcut-string";
import type { ShortcutKey } from "@/utils/format-shortcut";
import { actionRegistry, type ActionRegistry } from "./action-registry";
import {
  actionScopeStore,
  isWhenArray,
  toWhenClauses,
  whenClausesOverlap,
  type ActionScopeStore,
  type When,
  type WhenClause,
} from "./action-scope-store";

export type KeybindingPayloadDef =
  | { type: "index" }
  | { type: "delta"; delta: 1 | -1 }
  | { type: "message-input"; kind: MessageInputKeyboardActionKind };

export interface KeybindingHelp {
  id: string;
  section: string;
  label: string;
  defaultDisplayKeys?: ShortcutKey[];
  note?: string;
}

export interface KeybindingInput {
  id: string;
  actionId: string;
  combo: string;
  when?: When;
  repeat?: false;
  preventDefault?: boolean;
  stopPropagation?: boolean;
  payload?: KeybindingPayloadDef | unknown;
  help?: KeybindingHelp;
}

export interface EffectiveKeybinding {
  readonly id: string;
  readonly actionId: string;
  readonly combo: string;
  readonly defaultCombo: string;
  readonly parsedChord: readonly KeyCombo[];
  readonly when?: When;
  readonly repeat?: false;
  readonly preventDefault: boolean;
  readonly stopPropagation: boolean;
  readonly payload?: KeybindingPayloadDef | unknown;
  readonly help?: KeybindingHelp;
  readonly isOverridden: boolean;
  readonly registeredAt: number;
}

export interface RegistryChordState {
  readonly step: number;
  readonly candidateIds: readonly string[];
}

export interface KeybindingDispatchResult {
  readonly handled: boolean;
  readonly chordPending: boolean;
  readonly preventDefault: boolean;
  readonly stopPropagation: boolean;
  readonly binding: EffectiveKeybinding | null;
}

export interface ConflictQueryOptions {
  mac?: boolean;
  desktop?: boolean;
}

export interface KeybindingConflictCandidate {
  id?: string;
  actionId?: string;
  combo: string;
  when?: When;
  isOverride?: boolean;
}

export interface KeybindingConflict {
  readonly binding: EffectiveKeybinding;
  readonly conflictingBinding: EffectiveKeybinding;
  readonly combo: string;
  readonly kind: "exact" | "prefix";
}

export interface KeybindingRegistryOptions {
  scopeStore?: ActionScopeStore;
  actionRegistry?: ActionRegistry;
  initialOverrides?: ShortcutOverrides;
  chordTimeoutMs?: number;
}

export interface KeybindingRegistry {
  registerBinding(binding: KeybindingInput): () => void;
  registerBindings(bindings: readonly KeybindingInput[]): () => void;
  setOverrides(overrides: ShortcutOverrides): void;
  getOverrides(): ShortcutOverrides;
  getBindings(): readonly EffectiveKeybinding[];
  getBinding(id: string): EffectiveKeybinding | null;
  getChordState(): RegistryChordState;
  resetChord(): void;
  dispatchKeyDown(
    event: KeyboardShortcutInput,
    options?: { hostId?: string | null; surfaceId?: string | null },
  ): KeybindingDispatchResult;
  getConflicts(options?: ConflictQueryOptions): readonly KeybindingConflict[];
  findConflictsForBinding(
    target: string | KeybindingConflictCandidate,
    options?: ConflictQueryOptions,
  ): readonly KeybindingConflict[];
  subscribe(listener: () => void): () => void;
  dispose(): void;
}

interface StoredKeybinding {
  readonly input: KeybindingInput;
  readonly defaultChord: readonly KeyCombo[];
  readonly registeredAt: number;
}

const DEFAULT_CHORD_TIMEOUT_MS = 1500;
const EMPTY_CHORD_STATE: RegistryChordState = { step: 0, candidateIds: [] };

function applyPrintableGuardsToClause(clause: WhenClause): WhenClause {
  if (clause.editable === false && clause.terminal === false && clause.commandCenter === false) {
    return clause;
  }
  return {
    ...clause,
    editable: false,
    terminal: false,
    commandCenter: false,
  };
}

function withEditableFalseForPrintable(
  when: When | undefined,
  parsedChord: readonly KeyCombo[],
): When | undefined {
  const firstCombo = parsedChord[0];
  if (!firstCombo || !isPrintableKeyCombo(firstCombo)) {
    return when;
  }
  if (when === undefined) {
    return { editable: false, terminal: false, commandCenter: false };
  }
  if (isWhenArray(when)) {
    return when.map(applyPrintableGuardsToClause);
  }
  return applyPrintableGuardsToClause(when);
}

function combosMatchExactly(left: KeyCombo, right: KeyCombo): boolean {
  return (
    left.code === right.code &&
    left.key === right.key &&
    left.shiftedKey === right.shiftedKey &&
    Boolean(left.codeFallback) === Boolean(right.codeFallback) &&
    Boolean(left.meta) === Boolean(right.meta) &&
    Boolean(left.ctrl) === Boolean(right.ctrl) &&
    Boolean(left.alt) === Boolean(right.alt) &&
    Boolean(left.shift) === Boolean(right.shift) &&
    Boolean(left.mod) === Boolean(right.mod)
  );
}

function stripEditableFalse(clause: WhenClause): WhenClause {
  if (clause.editable !== false) {
    return clause;
  }
  const { editable: _editable, ...rest } = clause;
  return rest;
}

function resolveOverriddenWhen(
  when: When | undefined,
  parsedChord: readonly KeyCombo[],
): When | undefined {
  const firstCombo = parsedChord[0];
  if (firstCombo && isPrintableKeyCombo(firstCombo)) {
    return withEditableFalseForPrintable(when, parsedChord);
  }
  if (when === undefined) {
    return undefined;
  }
  if (isWhenArray(when)) {
    return when.map(stripEditableFalse);
  }
  return stripEditableFalse(when);
}

function parseChordWithRepeat(combo: string, repeat: false | undefined): KeyCombo[] {
  const parsedChord = parseBindingChord(combo);
  const lastCombo = parsedChord.at(-1);
  if (repeat === false && lastCombo) {
    lastCombo.repeat = false;
  }
  return parsedChord;
}

function buildEffectiveBinding(input: {
  stored: StoredKeybinding;
  combo: string;
  parsedChord: readonly KeyCombo[];
  when: When | undefined;
  help: KeybindingHelp | undefined;
  isOverridden: boolean;
}): EffectiveKeybinding {
  const { stored, combo, parsedChord, when, help, isOverridden } = input;
  const { input: source, registeredAt } = stored;
  return {
    id: source.id,
    actionId: source.actionId,
    combo,
    defaultCombo: source.combo,
    parsedChord,
    ...(when !== undefined ? { when } : {}),
    ...(source.repeat !== undefined ? { repeat: source.repeat } : {}),
    preventDefault: source.preventDefault ?? true,
    stopPropagation: source.stopPropagation ?? true,
    ...(source.payload !== undefined ? { payload: source.payload } : {}),
    ...(help !== undefined ? { help } : {}),
    isOverridden,
    registeredAt,
  };
}

function stripDefaultDisplayKeys(help: KeybindingHelp | undefined): KeybindingHelp | undefined {
  if (!help?.defaultDisplayKeys) {
    return help;
  }
  const { defaultDisplayKeys: _dropped, ...rest } = help;
  return rest;
}

function resolveEffectiveBinding(
  stored: StoredKeybinding,
  overrides: ShortcutOverrides,
): EffectiveKeybinding {
  const { input, defaultChord } = stored;
  const override = overrides[input.id];

  if (override === UNASSIGNED_COMBO || override === "") {
    return buildEffectiveBinding({
      stored,
      combo: "",
      parsedChord: [],
      when: input.when,
      help: input.help,
      isOverridden: true,
    });
  }

  if (typeof override === "string") {
    try {
      const parsedChord = parseChordWithRepeat(override, input.repeat);
      return buildEffectiveBinding({
        stored,
        combo: override,
        parsedChord,
        when: resolveOverriddenWhen(input.when, parsedChord),
        help: stripDefaultDisplayKeys(input.help),
        isOverridden: true,
      });
    } catch {
      // Unparseable persisted overrides fall back to the default binding.
    }
  }

  return buildEffectiveBinding({
    stored,
    combo: input.combo,
    parsedChord: defaultChord,
    when: withEditableFalseForPrintable(input.when, defaultChord),
    help: input.help,
    isOverridden: false,
  });
}

function isPayloadDef(value: unknown): value is KeybindingPayloadDef {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    (value.type === "index" || value.type === "delta" || value.type === "message-input")
  );
}

function resolveEventPayload(
  payload: KeybindingPayloadDef | unknown,
  event: KeyboardShortcutInput,
): unknown {
  if (payload === undefined) {
    return undefined;
  }
  if (!isPayloadDef(payload)) {
    return payload;
  }
  switch (payload.type) {
    case "index": {
      const index = parseDigit(event);
      return index ? { index } : null;
    }
    case "delta":
      return { delta: payload.delta };
    case "message-input":
      return { kind: payload.kind };
  }
}

function acceptedComboKeys(combo: KeyCombo): Set<string> | null {
  if (combo.key === undefined) {
    return null;
  }
  const keys = new Set<string>([combo.key.toLowerCase()]);
  if (combo.shift === true && combo.shiftedKey !== undefined) {
    keys.add(combo.shiftedKey.toLowerCase());
  }
  return keys;
}

function comboUsesCodeFallback(combo: KeyCombo): boolean {
  return combo.key === undefined || combo.alt === true || combo.codeFallback === true;
}

function modifiersMatchOnPlatform(left: KeyCombo, right: KeyCombo, mac: boolean): boolean {
  const leftMeta = Boolean(left.meta || (mac && left.mod));
  const rightMeta = Boolean(right.meta || (mac && right.mod));
  if (leftMeta !== rightMeta) return false;

  const leftCtrl = Boolean(left.ctrl || (!mac && left.mod));
  const rightCtrl = Boolean(right.ctrl || (!mac && right.mod));
  if (leftCtrl !== rightCtrl) return false;

  return Boolean(left.alt) === Boolean(right.alt) && Boolean(left.shift) === Boolean(right.shift);
}

function isDigitWildcardOverlap(leftCode: string, rightCode: string): boolean {
  if (leftCode === "Digit" && rightCode === "Digit") return true;
  if (leftCode === "Digit" && /^Digit[1-9]$/.test(rightCode)) return true;
  return rightCode === "Digit" && /^Digit[1-9]$/.test(leftCode);
}

function comboKeysOverlap(left: KeyCombo, right: KeyCombo): boolean {
  if (comboUsesCodeFallback(left) || comboUsesCodeFallback(right)) {
    return true;
  }

  const leftKeys = acceptedComboKeys(left);
  const rightKeys = acceptedComboKeys(right);
  if (!leftKeys || !rightKeys) {
    return true;
  }
  for (const key of leftKeys) {
    if (rightKeys.has(key)) {
      return true;
    }
  }
  return false;
}

function combosOverlapOnPlatform(left: KeyCombo, right: KeyCombo, mac: boolean): boolean {
  if (!modifiersMatchOnPlatform(left, right, mac)) return false;
  if (isDigitWildcardOverlap(left.code, right.code)) return true;
  if (left.code !== right.code) return false;
  return comboKeysOverlap(left, right);
}

function chordsConflictKind(
  left: readonly KeyCombo[],
  right: readonly KeyCombo[],
  mac: boolean,
): "exact" | "prefix" | null {
  if (left.length === 0 || right.length === 0) {
    return null;
  }
  const minLen = Math.min(left.length, right.length);
  for (let i = 0; i < minLen; i += 1) {
    if (!combosOverlapOnPlatform(left[i], right[i], mac)) {
      return null;
    }
  }
  return left.length === right.length ? "exact" : "prefix";
}

function constrainWhenForPlatform(
  when: When | undefined,
  mac: boolean,
  desktop: boolean | undefined,
): When | undefined {
  const clauses = toWhenClauses(when);
  const constrained: WhenClause[] = [];

  for (const clause of clauses) {
    if (clause.mac !== undefined && clause.mac !== mac) {
      continue;
    }
    if (desktop !== undefined && clause.desktop !== undefined && clause.desktop !== desktop) {
      continue;
    }
    constrained.push({
      ...clause,
      mac,
      ...(desktop !== undefined ? { desktop } : {}),
    });
  }

  return constrained;
}

function detectBindingConflict(
  left: EffectiveKeybinding,
  right: EffectiveKeybinding,
  options?: ConflictQueryOptions,
): KeybindingConflict | null {
  if (left.id === right.id || left.parsedChord.length === 0 || right.parsedChord.length === 0) {
    return null;
  }
  const platforms = options?.mac !== undefined ? [options.mac] : [true, false];
  for (const mac of platforms) {
    const kind = chordsConflictKind(left.parsedChord, right.parsedChord, mac);
    if (!kind) continue;

    const leftWhen = constrainWhenForPlatform(left.when, mac, options?.desktop);
    const rightWhen = constrainWhenForPlatform(right.when, mac, options?.desktop);
    if (whenClausesOverlap(leftWhen, rightWhen)) {
      return {
        binding: left,
        conflictingBinding: right,
        combo: left.combo,
        kind,
      };
    }
  }
  return null;
}

/**
 * Converts a legacy `ParsedShortcutBinding` from `keyboard-shortcuts.ts`
 * into a `KeybindingInput` so existing default bindings preserve their IDs
 * and `ShortcutOverrideStore` overrides.
 */
export function fromLegacyShortcutBinding(binding: ParsedShortcutBinding): KeybindingInput {
  const when: WhenClause | undefined = binding.when
    ? {
        ...(binding.when.mac !== undefined ? { mac: binding.when.mac } : {}),
        ...(binding.when.desktopBindings !== undefined
          ? { desktop: binding.when.desktopBindings }
          : {}),
        ...(binding.when.editable !== undefined ? { editable: binding.when.editable } : {}),
        ...(binding.when.terminal !== undefined ? { terminal: binding.when.terminal } : {}),
        ...(binding.when.commandCenter !== undefined
          ? { commandCenter: binding.when.commandCenter }
          : {}),
        ...(binding.when.focusScope !== undefined ? { focusScope: binding.when.focusScope } : {}),
      }
    : undefined;

  return {
    id: binding.id,
    actionId: binding.action,
    combo: binding.combo,
    ...(when !== undefined ? { when } : {}),
    ...(binding.repeat !== undefined ? { repeat: binding.repeat } : {}),
    ...(binding.preventDefault !== undefined ? { preventDefault: binding.preventDefault } : {}),
    ...(binding.stopPropagation !== undefined ? { stopPropagation: binding.stopPropagation } : {}),
    ...(binding.payload !== undefined ? { payload: binding.payload } : {}),
    ...(binding.help !== undefined ? { help: binding.help } : {}),
  };
}

/**
 * Runtime-mutable keybinding registry merged with user shortcut overrides,
 * specificity precedence, handler fall-through, and static conflict detection.
 */
export function createKeybindingRegistry(
  options: KeybindingRegistryOptions = {},
): KeybindingRegistry {
  const scopeStore = options.scopeStore ?? actionScopeStore;
  const actions = options.actionRegistry ?? actionRegistry;
  const chordTimeoutMs = options.chordTimeoutMs ?? DEFAULT_CHORD_TIMEOUT_MS;

  const storedById = new Map<string, StoredKeybinding>();
  const effectiveById = new Map<string, EffectiveKeybinding>();
  const listeners = new Set<() => void>();

  let overrides: ShortcutOverrides = { ...options.initialOverrides };
  let effectiveList: readonly EffectiveKeybinding[] = [];
  let chordState: RegistryChordState = EMPTY_CHORD_STATE;
  let chordTimer: ReturnType<typeof setTimeout> | null = null;
  let nextRegistrationOrder = 1;

  function notify(): void {
    for (const listener of listeners) {
      listener();
    }
  }

  function clearTimer(): void {
    if (chordTimer !== null) {
      clearTimeout(chordTimer);
      chordTimer = null;
    }
  }

  function resetChordInternal(shouldNotify: boolean): void {
    clearTimer();
    if (chordState.step === 0 && chordState.candidateIds.length === 0) {
      return;
    }
    chordState = EMPTY_CHORD_STATE;
    if (shouldNotify) {
      notify();
    }
  }

  function isPendingChordCandidateValid(
    prevEffectiveById: ReadonlyMap<string, EffectiveKeybinding>,
    id: string,
  ): boolean {
    const prev = prevEffectiveById.get(id);
    const next = effectiveById.get(id);
    if (!prev || !next) {
      return false;
    }
    if (prev.registeredAt !== next.registeredAt) {
      return false;
    }
    if (next.parsedChord.length <= chordState.step) {
      return false;
    }
    for (let i = 0; i < chordState.step; i += 1) {
      const prevCombo = prev.parsedChord[i];
      const nextCombo = next.parsedChord[i];
      if (!prevCombo || !nextCombo || !combosMatchExactly(prevCombo, nextCombo)) {
        return false;
      }
    }
    return true;
  }

  function rebuildEffectiveBindings(): void {
    const prevEffectiveById = new Map(effectiveById);
    effectiveById.clear();
    const next: EffectiveKeybinding[] = [];
    for (const stored of storedById.values()) {
      const effective = resolveEffectiveBinding(stored, overrides);
      effectiveById.set(effective.id, effective);
      next.push(effective);
    }
    effectiveList = next;

    if (chordState.step > 0) {
      const remainingIds = chordState.candidateIds.filter((id) =>
        isPendingChordCandidateValid(prevEffectiveById, id),
      );
      if (remainingIds.length === 0) {
        resetChordInternal(false);
      } else if (remainingIds.length !== chordState.candidateIds.length) {
        chordState = { step: chordState.step, candidateIds: remainingIds };
      }
    }
  }

  function storeBindingEntry(binding: KeybindingInput): StoredKeybinding {
    const defaultChord = parseChordWithRepeat(binding.combo, binding.repeat);
    const entry: StoredKeybinding = {
      input: binding,
      defaultChord,
      registeredAt: nextRegistrationOrder++,
    };
    storedById.set(binding.id, entry);
    return entry;
  }

  function removeBindingEntries(entries: readonly StoredKeybinding[]): void {
    let removed = false;
    for (const entry of entries) {
      if (storedById.get(entry.input.id) === entry) {
        storedById.delete(entry.input.id);
        removed = true;
      }
    }
    if (!removed) {
      return;
    }
    rebuildEffectiveBindings();
    notify();
  }

  function sortCandidatesByPrecedence(candidates: EffectiveKeybinding[]): EffectiveKeybinding[] {
    return candidates.sort((left, right) => {
      const leftSpecificity = scopeStore.getSpecificity(left.when);
      const rightSpecificity = scopeStore.getSpecificity(right.when);
      if (leftSpecificity !== rightSpecificity) {
        return rightSpecificity - leftSpecificity;
      }
      return right.registeredAt - left.registeredAt;
    });
  }

  function tryDispatchCandidates(
    candidates: EffectiveKeybinding[],
    event: KeyboardShortcutInput,
    dispatchOptions?: { hostId?: string | null; surfaceId?: string | null },
  ): EffectiveKeybinding | null {
    const ordered = sortCandidatesByPrecedence(candidates);
    for (const binding of ordered) {
      const payload = resolveEventPayload(binding.payload, event);
      const handled = actions.dispatch(binding.actionId, {
        payload,
        hostId: dispatchOptions?.hostId,
        surfaceId: dispatchOptions?.surfaceId,
      });
      if (handled) {
        return binding;
      }
    }
    return null;
  }

  function isChordCandidateActionEligible(
    binding: EffectiveKeybinding,
    dispatchOptions?: { hostId?: string | null; surfaceId?: string | null },
  ): boolean {
    return actions.canDispatch(binding.actionId, {
      hostId: dispatchOptions?.hostId,
      surfaceId: dispatchOptions?.surfaceId,
    });
  }

  function startOrAdvanceChord(step: number, candidateIds: readonly string[]): void {
    clearTimer();
    chordState = { step, candidateIds };
    chordTimer = setTimeout(() => {
      resetChordInternal(true);
    }, chordTimeoutMs);
    notify();
  }

  return {
    registerBinding(binding: KeybindingInput): () => void {
      const entry = storeBindingEntry(binding);
      rebuildEffectiveBindings();
      notify();

      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        removeBindingEntries([entry]);
      };
    },

    registerBindings(bindings: readonly KeybindingInput[]): () => void {
      if (bindings.length === 0) {
        return () => {};
      }
      // Parse every chord before mutating storedById so an invalid binding
      // cannot leave partial orphan entries in the registry.
      const parsedChords = bindings.map((binding) =>
        parseChordWithRepeat(binding.combo, binding.repeat),
      );
      const entries = bindings.map((binding, index) => {
        const entry: StoredKeybinding = {
          input: binding,
          defaultChord: parsedChords[index],
          registeredAt: nextRegistrationOrder++,
        };
        storedById.set(binding.id, entry);
        return entry;
      });
      rebuildEffectiveBindings();
      notify();

      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        removeBindingEntries(entries);
      };
    },

    setOverrides(nextOverrides: ShortcutOverrides): void {
      overrides = { ...nextOverrides };
      rebuildEffectiveBindings();
      notify();
    },

    getOverrides(): ShortcutOverrides {
      return overrides;
    },

    getBindings(): readonly EffectiveKeybinding[] {
      return effectiveList;
    },

    getBinding(id: string): EffectiveKeybinding | null {
      return effectiveById.get(id) ?? null;
    },

    getChordState(): RegistryChordState {
      return chordState;
    },

    resetChord(): void {
      resetChordInternal(true);
    },

    dispatchKeyDown(
      event: KeyboardShortcutInput,
      dispatchOptions?: { hostId?: string | null; surfaceId?: string | null },
    ): KeybindingDispatchResult {
      if (isModifierKeyCode(event.code)) {
        return {
          handled: false,
          chordPending: chordState.step > 0,
          preventDefault: false,
          stopPropagation: false,
          binding: null,
        };
      }

      const isMac = scopeStore.getContext().mac;

      if (chordState.step === 0) {
        const chordCandidates: EffectiveKeybinding[] = [];
        const singleCandidates: EffectiveKeybinding[] = [];

        for (const binding of effectiveList) {
          const firstCombo = binding.parsedChord[0];
          if (!firstCombo) continue;
          if (!matchesCombo(firstCombo, event, isMac)) continue;
          if (!scopeStore.evaluate(binding.when)) continue;

          if (binding.parsedChord.length > 1) {
            if (isChordCandidateActionEligible(binding, dispatchOptions)) {
              chordCandidates.push(binding);
            }
          } else {
            singleCandidates.push(binding);
          }
        }

        if (chordCandidates.length > 0) {
          startOrAdvanceChord(
            1,
            chordCandidates.map((binding) => binding.id),
          );
          return {
            handled: false,
            chordPending: true,
            preventDefault: true,
            stopPropagation: true,
            binding: null,
          };
        }

        const matched = tryDispatchCandidates(singleCandidates, event, dispatchOptions);
        return matched
          ? {
              handled: true,
              chordPending: false,
              preventDefault: matched.preventDefault,
              stopPropagation: matched.stopPropagation,
              binding: matched,
            }
          : {
              handled: false,
              chordPending: false,
              preventDefault: false,
              stopPropagation: false,
              binding: null,
            };
      }

      const completedCandidates: EffectiveKeybinding[] = [];
      const advancingCandidates: EffectiveKeybinding[] = [];

      for (const id of chordState.candidateIds) {
        const binding = effectiveById.get(id);
        if (!binding) continue;
        const combo = binding.parsedChord[chordState.step];
        if (!combo) continue;
        if (!matchesCombo(combo, event, isMac)) continue;
        if (!scopeStore.evaluate(binding.when)) continue;

        if (chordState.step + 1 === binding.parsedChord.length) {
          completedCandidates.push(binding);
        } else {
          advancingCandidates.push(binding);
        }
      }

      const matched = tryDispatchCandidates(completedCandidates, event, dispatchOptions);
      if (matched) {
        resetChordInternal(true);
        return {
          handled: true,
          chordPending: false,
          preventDefault: matched.preventDefault,
          stopPropagation: matched.stopPropagation,
          binding: matched,
        };
      }

      if (advancingCandidates.length > 0) {
        startOrAdvanceChord(
          chordState.step + 1,
          advancingCandidates.map((binding) => binding.id),
        );
        return {
          handled: false,
          chordPending: true,
          preventDefault: true,
          stopPropagation: true,
          binding: null,
        };
      }

      resetChordInternal(true);
      return {
        handled: false,
        chordPending: false,
        preventDefault: false,
        stopPropagation: false,
        binding: null,
      };
    },

    getConflicts(queryOptions?: ConflictQueryOptions): readonly KeybindingConflict[] {
      const conflicts: KeybindingConflict[] = [];
      for (let i = 0; i < effectiveList.length; i += 1) {
        const left = effectiveList[i];
        for (let j = i + 1; j < effectiveList.length; j += 1) {
          const right = effectiveList[j];
          const conflict = detectBindingConflict(left, right, queryOptions);
          if (conflict) {
            conflicts.push(conflict);
          }
        }
      }
      return conflicts;
    },

    findConflictsForBinding(
      target: string | KeybindingConflictCandidate,
      queryOptions?: ConflictQueryOptions,
    ): readonly KeybindingConflict[] {
      let subject: EffectiveKeybinding;
      if (typeof target === "string") {
        const existing = effectiveById.get(target);
        if (!existing) return [];
        subject = existing;
      } else {
        if (target.combo === "") return [];
        let parsedChord: KeyCombo[];
        try {
          parsedChord = parseBindingChord(target.combo);
        } catch {
          return [];
        }
        const stored = target.id !== undefined ? storedById.get(target.id) : undefined;
        const isOverride = target.isOverride === true || stored !== undefined;
        const baseWhen = target.when ?? stored?.input.when;
        const effectiveWhen = isOverride
          ? resolveOverriddenWhen(baseWhen, parsedChord)
          : withEditableFalseForPrintable(baseWhen, parsedChord);
        subject = {
          id: target.id ?? "__candidate__",
          actionId: target.actionId ?? "__candidate__",
          combo: target.combo,
          defaultCombo: stored?.input.combo ?? target.combo,
          parsedChord,
          ...(effectiveWhen !== undefined ? { when: effectiveWhen } : {}),
          preventDefault: true,
          stopPropagation: true,
          isOverridden: isOverride,
          registeredAt: 0,
        };
      }

      const conflicts: KeybindingConflict[] = [];
      for (const candidate of effectiveList) {
        const conflict = detectBindingConflict(subject, candidate, queryOptions);
        if (conflict) {
          conflicts.push(conflict);
        }
      }
      return conflicts;
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    dispose(): void {
      resetChordInternal(false);
    },
  };
}

export const keybindingRegistry = createKeybindingRegistry();
