import type { ActionRegistry, ActionScopeStore } from "@/actions";
import { UNASSIGNED_COMBO, type ShortcutOverrides } from "../shortcut-override-store";
import {
  chordStringToShortcutKeys,
  isModifierKeyCode,
  isPrintableKeyCombo,
  type KeyCombo,
  resolveModifiers,
} from "../shortcut-string";
import type { ShortcutKey } from "@/utils/format-shortcut";
import {
  matchesCombo,
  parseBindingChord,
  parseDigit,
  type KeyboardShortcutContext,
  type KeyboardShortcutInput,
} from "./key-event";
import {
  rankWhen,
  toWhenClauses,
  whenCanHold,
  whenClausesOverlap,
  whenMatchesPlatform,
  type When,
  type WhenClause,
} from "./when";
import type { DisplayPlatform } from "./when";

export interface KeybindingInput {
  /** Stable id. `ShortcutOverrideStore` keys user rebinds by it. */
  id: string;
  actionId: string;
  combo: string;
  when?: When;
  /**
   * Optional `when` used only while the shipped default combo is active.
   * Overrides evaluate `when` instead, so guards tied to the default combo
   * (such as excluding non-Mac `Ctrl+J` from terminals) do not restrict rebinds.
   */
  defaultWhen?: When;
  /** Opaque registrant. Core registers with none (`null`). */
  owner?: string | null;
  repeat?: false;
  preventDefault?: boolean;
  stopPropagation?: boolean;
  /**
   * The action keeps going while the combo's modifier stays held, and
   * releasing it finishes the action, as Ctrl+Tab does in the workspace
   * switcher. Key sources that sit outside the app, such as the Electron
   * browser pane, forward the key-up for it.
   */
  holdRelease?: true;
  /**
   * Hidden fallback binding that stays out of badges, shortcut lists, and
   * conflict warnings. Yields to non-silent bindings on the same key and
   * disables itself while an overlapping non-silent binding for the same
   * action is overridden.
   */
  silent?: true;
}

export interface EffectiveKeybinding {
  readonly id: string;
  readonly actionId: string;
  readonly owner: string | null;
  readonly combo: string;
  readonly defaultCombo: string;
  readonly parsedChord: readonly KeyCombo[];
  readonly when?: When;
  readonly preventDefault: boolean;
  readonly stopPropagation: boolean;
  readonly holdRelease: boolean;
  readonly silent: boolean;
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
  /**
   * Optional `when` used only while the shipped default combo is active.
   * Overrides evaluate `when` instead, so guards tied to the default combo
   * (such as excluding non-Mac `Ctrl+J` from terminals) do not restrict rebinds.
   */
  defaultWhen?: When;
  isOverride?: boolean;
}

export interface KeybindingConflict {
  readonly binding: EffectiveKeybinding;
  readonly conflictingBinding: EffectiveKeybinding;
  readonly combo: string;
  readonly kind: "exact" | "prefix";
}

/** What Settings tells the user about a combo they captured for a binding. */
export interface CaptureCheck {
  /** `false` when no key press in any focus state can run the binding with this combo. */
  readonly canFire: boolean;
  /** The bindings that would share a key press with it. */
  readonly conflicts: readonly KeybindingConflict[];
}

export type { DisplayPlatform };

export interface KeybindingRegistryOptions {
  actions: ActionRegistry;
  scopes: ActionScopeStore;
  initialOverrides?: ShortcutOverrides;
  chordTimeoutMs?: number;
}

export interface KeybindingRegistry {
  registerBinding(binding: KeybindingInput): () => void;
  /** All or nothing: an invalid combo or duplicate id registers none of them. */
  registerBindings(bindings: readonly KeybindingInput[]): () => void;
  setOverrides(overrides: ShortcutOverrides): void;
  getOverrides(): ShortcutOverrides;
  getBindings(): readonly EffectiveKeybinding[];
  getBinding(id: string): EffectiveKeybinding | null;
  /** The keys a badge or menu shows for `actionId`, or `null` when it has none on this platform. */
  getDisplayKeys(actionId: string, platform: DisplayPlatform): ShortcutKey[][] | null;
  getChordState(): RegistryChordState;
  resetChord(): void;
  /** `context` is the live focus and platform state the key event came from. */
  dispatchKeyDown(
    event: KeyboardShortcutInput,
    context: KeyboardShortcutContext,
  ): KeybindingDispatchResult;
  getConflicts(options?: ConflictQueryOptions): readonly KeybindingConflict[];
  findConflictsForBinding(
    target: string | KeybindingConflictCandidate,
    options?: ConflictQueryOptions,
  ): readonly KeybindingConflict[];
  /** Previews `combo` as the user's choice for `bindingId`, with the guards `setOverrides` applies. */
  checkCapture(bindingId: string, combo: string, options?: ConflictQueryOptions): CaptureCheck;
  subscribe(listener: () => void): () => void;
  dispose(): void;
}

/**
 * The bindings for `actionId` that are visible on `platform` (non-silent,
 * including unassigned rows so Settings can still show and rebind them).
 */
export function visibleBindingsFor(
  bindings: readonly EffectiveKeybinding[],
  actionId: string,
  platform: DisplayPlatform,
): EffectiveKeybinding[] {
  return bindings.filter(
    (candidate) =>
      !candidate.silent &&
      candidate.actionId === actionId &&
      whenMatchesPlatform(candidate.when, platform),
  );
}

/**
 * The keys a badge shows for `actionId`: its first assigned visible binding on
 * `platform`, or `null` when it has none.
 */
export function displayKeysFor(
  bindings: readonly EffectiveKeybinding[],
  actionId: string,
  platform: DisplayPlatform,
): ShortcutKey[][] | null {
  const binding = visibleBindingsFor(bindings, actionId, platform).find(
    (candidate) => candidate.parsedChord.length > 0,
  );
  return binding ? chordStringToShortcutKeys(binding.combo) : null;
}

export class DuplicateKeybindingError extends Error {
  readonly bindingId: string;
  readonly owner: string | null;

  constructor(bindingId: string, owner: string | null) {
    super(`Keybinding "${bindingId}" is already registered by owner ${owner ?? "(none)"}`);
    this.name = "DuplicateKeybindingError";
    this.bindingId = bindingId;
    this.owner = owner;
  }
}

interface StoredKeybinding {
  readonly input: KeybindingInput;
  readonly owner: string | null;
  readonly defaultChord: readonly KeyCombo[];
  readonly registeredAt: number;
}

const DEFAULT_CHORD_TIMEOUT_MS = 1500;
const IDLE_CHORD_STATE: RegistryChordState = { step: 0, candidateIds: [] };
const UNHANDLED: KeybindingDispatchResult = {
  handled: false,
  chordPending: false,
  preventDefault: false,
  stopPropagation: false,
  binding: null,
};
const CHORD_PENDING: KeybindingDispatchResult = {
  handled: false,
  chordPending: true,
  preventDefault: true,
  stopPropagation: true,
  binding: null,
};

// --- Printable-key guard (D522) ---

const PRINTABLE_GUARD = { editable: false, terminal: false, commandCenter: false } as const;

function isClauseList(when: When): when is readonly WhenClause[] {
  return Array.isArray(when);
}

function mapWhen(when: When, map: (clause: WhenClause) => WhenClause): When {
  return isClauseList(when) ? when.map(map) : map(when);
}

/** An unmodified or Shift-only printable first key would type into text, so it never fires there. */
function guardPrintable(when: When | undefined, chord: readonly KeyCombo[]): When | undefined {
  const first = chord[0];
  if (!first || !isPrintableKeyCombo(first)) {
    return when;
  }
  if (when === undefined) {
    return { ...PRINTABLE_GUARD };
  }
  return mapWhen(when, (clause) => ({ ...clause, ...PRINTABLE_GUARD }));
}

/**
 * `editable: false` on a default describes its shipped combo, such as
 * Cmd+Shift+Arrow that also selects text. A rebind drops it, unless the new
 * combo is printable and the D522 guard applies.
 */
function whenForOverride(when: When | undefined, chord: readonly KeyCombo[]): When | undefined {
  if (chord[0] && isPrintableKeyCombo(chord[0])) {
    return guardPrintable(when, chord);
  }
  if (when === undefined) {
    return undefined;
  }
  return mapWhen(when, (clause) => {
    if (clause.editable !== false) return clause;
    const { editable: _editable, ...rest } = clause;
    return rest;
  });
}

// --- Effective bindings ---

function parseChord(combo: string, repeat: false | undefined): KeyCombo[] {
  const chord = parseBindingChord(combo);
  const last = chord.at(-1);
  if (repeat === false && last) {
    last.repeat = false;
  }
  return chord;
}

function buildEffective(
  stored: StoredKeybinding,
  resolved: {
    combo: string;
    parsedChord: readonly KeyCombo[];
    when: When | undefined;
    isOverridden: boolean;
  },
): EffectiveKeybinding {
  const { input } = stored;
  return {
    id: input.id,
    actionId: input.actionId,
    owner: stored.owner,
    combo: resolved.combo,
    defaultCombo: input.combo,
    parsedChord: resolved.parsedChord,
    ...(resolved.when !== undefined ? { when: resolved.when } : {}),
    preventDefault: input.preventDefault ?? true,
    stopPropagation: input.stopPropagation ?? true,
    holdRelease: input.holdRelease === true,
    silent: input.silent === true,
    isOverridden: resolved.isOverridden,
    registeredAt: stored.registeredAt,
  };
}

function effectiveWhen(
  input: { when?: When; defaultWhen?: When },
  chord: readonly KeyCombo[],
  isOverride: boolean,
): When | undefined {
  return isOverride
    ? whenForOverride(input.when, chord)
    : guardPrintable(input.defaultWhen ?? input.when, chord);
}

function resolveEffective(
  stored: StoredKeybinding,
  overrides: ShortcutOverrides,
): EffectiveKeybinding {
  const { input, defaultChord } = stored;
  const override = overrides[input.id];
  if (override === UNASSIGNED_COMBO || override === "") {
    return buildEffective(stored, {
      combo: "",
      parsedChord: [],
      when: input.when,
      isOverridden: true,
    });
  }
  if (typeof override === "string") {
    try {
      const parsedChord = parseChord(override, input.repeat);
      return buildEffective(stored, {
        combo: override,
        parsedChord,
        when: effectiveWhen(input, parsedChord, true),
        isOverridden: true,
      });
    } catch {
      // An unparseable stored override falls back to the default combo.
    }
  }
  return buildEffective(stored, {
    combo: input.combo,
    parsedChord: defaultChord,
    when: effectiveWhen(input, defaultChord, false),
    isOverridden: false,
  });
}

function combosEqual(left: KeyCombo, right: KeyCombo): boolean {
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

// --- Static conflicts ---

function acceptedKeys(combo: KeyCombo): Set<string> | null {
  if (combo.key === undefined) {
    return null;
  }
  const keys = new Set<string>([combo.key.toLowerCase()]);
  if (combo.shift === true && combo.shiftedKey !== undefined) {
    keys.add(combo.shiftedKey.toLowerCase());
  }
  return keys;
}

function usesCodeFallback(combo: KeyCombo): boolean {
  return combo.key === undefined || combo.alt === true || combo.codeFallback === true;
}

function modifiersMatchOnPlatform(left: KeyCombo, right: KeyCombo, mac: boolean): boolean {
  const leftModifiers = resolveModifiers(left, mac);
  const rightModifiers = resolveModifiers(right, mac);
  return (
    leftModifiers.meta === rightModifiers.meta &&
    leftModifiers.ctrl === rightModifiers.ctrl &&
    Boolean(left.alt) === Boolean(right.alt) &&
    Boolean(left.shift) === Boolean(right.shift)
  );
}

function isDigitWildcardOverlap(leftCode: string, rightCode: string): boolean {
  if (leftCode === "Digit" && rightCode === "Digit") return true;
  if (leftCode === "Digit" && /^Digit[1-9]$/.test(rightCode)) return true;
  return rightCode === "Digit" && /^Digit[1-9]$/.test(leftCode);
}

function keysOverlap(left: KeyCombo, right: KeyCombo): boolean {
  if (usesCodeFallback(left) || usesCodeFallback(right)) {
    return true;
  }
  const leftKeys = acceptedKeys(left);
  const rightKeys = acceptedKeys(right);
  if (!leftKeys || !rightKeys) {
    return true;
  }
  return [...leftKeys].some((key) => rightKeys.has(key));
}

function combosOverlap(left: KeyCombo, right: KeyCombo, mac: boolean): boolean {
  if (!modifiersMatchOnPlatform(left, right, mac)) return false;
  if (isDigitWildcardOverlap(left.code, right.code)) return true;
  return left.code === right.code && keysOverlap(left, right);
}

function chordConflictKind(
  left: readonly KeyCombo[],
  right: readonly KeyCombo[],
  mac: boolean,
): "exact" | "prefix" | null {
  if (left.length === 0 || right.length === 0) {
    return null;
  }
  const shared = Math.min(left.length, right.length);
  for (let index = 0; index < shared; index += 1) {
    if (!combosOverlap(left[index], right[index], mac)) {
      return null;
    }
  }
  return left.length === right.length ? "exact" : "prefix";
}

function whenOnPlatform(when: When | undefined, mac: boolean, desktop: boolean | undefined): When {
  const clauses: WhenClause[] = [];
  for (const clause of toWhenClauses(when)) {
    if (clause.mac !== undefined && clause.mac !== mac) continue;
    if (desktop !== undefined && clause.desktop !== undefined && clause.desktop !== desktop) {
      continue;
    }
    clauses.push({ ...clause, mac, ...(desktop !== undefined ? { desktop } : {}) });
  }
  return clauses;
}

function isSuppressedSilentAlias(
  candidate: EffectiveKeybinding,
  all: readonly EffectiveKeybinding[],
): boolean {
  if (!candidate.silent || candidate.isOverridden) {
    return false;
  }
  return all.some(
    (other) =>
      !other.silent &&
      other.isOverridden &&
      other.actionId === candidate.actionId &&
      whenClausesOverlap(candidate.when, other.when),
  );
}

function detectConflict(
  left: EffectiveKeybinding,
  right: EffectiveKeybinding,
  options: ConflictQueryOptions | undefined,
): KeybindingConflict | null {
  if (left.id === right.id || left.silent || right.silent) {
    return null;
  }
  for (const mac of options?.mac !== undefined ? [options.mac] : [true, false]) {
    const kind = chordConflictKind(left.parsedChord, right.parsedChord, mac);
    if (!kind) continue;
    const leftWhen = whenOnPlatform(left.when, mac, options?.desktop);
    const rightWhen = whenOnPlatform(right.when, mac, options?.desktop);
    if (whenClausesOverlap(leftWhen, rightWhen)) {
      return { binding: left, conflictingBinding: right, combo: left.combo, kind };
    }
  }
  return null;
}

export interface RankedBinding {
  binding: EffectiveKeybinding;
  rank: number;
}

/**
 * The innermost active scope first, then a user-set binding over a default, then the earliest.
 * Surfaces that read keys themselves order matches the same way (`createChordMatcher`).
 */
export function byPrecedence(left: RankedBinding, right: RankedBinding): number {
  return (
    right.rank - left.rank ||
    Number(right.binding.isOverridden) - Number(left.binding.isOverridden) ||
    Number(left.binding.silent) - Number(right.binding.silent) ||
    left.binding.registeredAt - right.binding.registeredAt
  );
}

// --- Registry ---

/**
 * Runtime keybindings merged with user overrides. A key press goes to the
 * matching bindings by rank: the innermost active scope first, then a
 * user-set binding over a default, then the earliest registered. Each binding dispatches its action through the
 * `ActionRegistry`; a binding whose action declines falls through to the next. A chord continues
 * on keys another binding completes only when the chord ranks first, so a plugin's default chord
 * cannot take a core key the user never changed.
 *
 * The same binding id may be registered once per host, such as one plugin
 * loaded from two hosts. The first registration is effective; when it
 * unregisters, the next one takes over.
 */
export function createKeybindingRegistry(options: KeybindingRegistryOptions): KeybindingRegistry {
  const { actions, scopes } = options;
  const chordTimeoutMs = options.chordTimeoutMs ?? DEFAULT_CHORD_TIMEOUT_MS;

  const registrationsById = new Map<string, StoredKeybinding[]>();
  const effectiveById = new Map<string, EffectiveKeybinding>();
  const listeners = new Set<() => void>();
  let overrides: ShortcutOverrides = { ...options.initialOverrides };
  let effectiveList: readonly EffectiveKeybinding[] = [];
  let chordState: RegistryChordState = IDLE_CHORD_STATE;
  let chordTimer: ReturnType<typeof setTimeout> | null = null;
  let nextOrder = 1;

  function notify(): void {
    for (const listener of listeners) {
      listener();
    }
  }

  function clearChord(): boolean {
    if (chordTimer !== null) {
      clearTimeout(chordTimer);
      chordTimer = null;
    }
    if (chordState === IDLE_CHORD_STATE) {
      return false;
    }
    chordState = IDLE_CHORD_STATE;
    return true;
  }

  function setChord(step: number, candidates: readonly EffectiveKeybinding[]): void {
    clearChord();
    chordState = { step, candidateIds: candidates.map((binding) => binding.id) };
    chordTimer = setTimeout(() => {
      if (clearChord()) notify();
    }, chordTimeoutMs);
    notify();
  }

  /** A pending candidate survives a rebuild only if its prefix and registration are unchanged. */
  function keepsPendingPrefix(previous: EffectiveKeybinding | undefined, id: string): boolean {
    const next = effectiveById.get(id);
    if (!previous || !next || previous.registeredAt !== next.registeredAt) return false;
    if (next.parsedChord.length <= chordState.step) return false;
    for (let index = 0; index < chordState.step; index += 1) {
      if (!combosEqual(previous.parsedChord[index], next.parsedChord[index])) return false;
    }
    return true;
  }

  function rebuild(): void {
    const previousById = new Map(effectiveById);
    effectiveById.clear();
    const resolved: EffectiveKeybinding[] = [];
    for (const registrations of registrationsById.values()) {
      const current = registrations[0];
      if (!current) continue;
      resolved.push(resolveEffective(current, overrides));
    }
    const next: EffectiveKeybinding[] = [];
    for (const effective of resolved) {
      const entry = isSuppressedSilentAlias(effective, resolved)
        ? { ...effective, combo: "", parsedChord: [] }
        : effective;
      effectiveById.set(entry.id, entry);
      next.push(entry);
    }
    effectiveList = next.sort((left, right) => left.registeredAt - right.registeredAt);

    if (chordState.step > 0) {
      const remaining = chordState.candidateIds.filter((id) =>
        keepsPendingPrefix(previousById.get(id), id),
      );
      if (remaining.length === 0) {
        clearChord();
      } else if (remaining.length !== chordState.candidateIds.length) {
        chordState = { step: chordState.step, candidateIds: remaining };
      }
    }
  }

  function prepare(bindings: readonly KeybindingInput[]): StoredKeybinding[] {
    const claimed = new Set<string>();
    return bindings.map((input) => {
      const owner = input.owner ?? null;
      const key = `${owner ?? ""}\u0000${input.id}`;
      const taken = registrationsById.get(input.id)?.some((entry) => entry.owner === owner);
      if (taken || claimed.has(key)) {
        throw new DuplicateKeybindingError(input.id, owner);
      }
      claimed.add(key);
      return {
        input,
        owner,
        defaultChord: parseChord(input.combo, input.repeat),
        registeredAt: nextOrder + claimed.size - 1,
      };
    });
  }

  function register(bindings: readonly KeybindingInput[]): () => void {
    if (bindings.length === 0) {
      return () => {};
    }
    const entries = prepare(bindings);
    nextOrder += entries.length;
    for (const entry of entries) {
      registrationsById.set(entry.input.id, [
        ...(registrationsById.get(entry.input.id) ?? []),
        entry,
      ]);
    }
    rebuild();
    notify();

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      for (const entry of entries) {
        const remaining = (registrationsById.get(entry.input.id) ?? []).filter(
          (candidate) => candidate !== entry,
        );
        if (remaining.length === 0) {
          registrationsById.delete(entry.input.id);
        } else {
          registrationsById.set(entry.input.id, remaining);
        }
      }
      rebuild();
      notify();
    };
  }

  /**
   * A binding declared with `Digit` passes the pressed digit as `index`, also
   * when an override narrows it to one literal digit: Settings saved captured
   * digits literally before it captured number groups as `Digit`.
   */
  function suppliesIndex(binding: EffectiveKeybinding): boolean {
    const declared = registrationsById.get(binding.id)?.[0]?.defaultChord ?? binding.parsedChord;
    return declared.some((combo) => combo.code === "Digit");
  }

  /** Dispatches `binding`'s action; whether the action took the key. */
  function dispatchBinding(binding: EffectiveKeybinding, event: KeyboardShortcutInput): boolean {
    const index = suppliesIndex(binding) ? (parseDigit(event) ?? undefined) : undefined;
    return actions.dispatch(binding.actionId, index !== undefined ? { index } : undefined);
  }

  function handledBy(binding: EffectiveKeybinding): KeybindingDispatchResult {
    return {
      handled: true,
      chordPending: false,
      preventDefault: binding.preventDefault,
      stopPropagation: binding.stopPropagation,
      binding,
    };
  }

  function resolveSubjectWhen(
    target: KeybindingConflictCandidate,
    parsedChord: readonly KeyCombo[],
    isOverride: boolean,
  ): When | undefined {
    const registered = target.id !== undefined ? registrationsById.get(target.id)?.[0] : undefined;
    return effectiveWhen(
      {
        when: target.when ?? registered?.input.when,
        defaultWhen: target.defaultWhen ?? registered?.input.defaultWhen,
      },
      parsedChord,
      isOverride,
    );
  }

  /** The binding a conflict query asks about, or `null` when there is nothing to compare. */
  function subjectFor(target: string | KeybindingConflictCandidate): EffectiveKeybinding | null {
    if (typeof target === "string") {
      return effectiveById.get(target) ?? null;
    }
    if (target.combo === "") return null;
    let parsedChord: KeyCombo[];
    try {
      parsedChord = parseBindingChord(target.combo);
    } catch {
      return null;
    }
    const existing = target.id !== undefined ? effectiveById.get(target.id) : undefined;
    const isOverride = target.isOverride === true || existing !== undefined;
    const when = resolveSubjectWhen(target, parsedChord, isOverride);
    return {
      id: target.id ?? "",
      actionId: target.actionId ?? existing?.actionId ?? "",
      owner: null,
      combo: target.combo,
      defaultCombo: existing?.defaultCombo ?? target.combo,
      parsedChord,
      ...(when !== undefined ? { when } : {}),
      preventDefault: true,
      stopPropagation: true,
      holdRelease: false,
      silent: false,
      isOverridden: isOverride,
      registeredAt: 0,
    };
  }

  return {
    registerBinding(binding) {
      return register([binding]);
    },

    registerBindings(bindings) {
      return register(bindings);
    },

    setOverrides(nextOverrides) {
      overrides = { ...nextOverrides };
      rebuild();
      notify();
    },

    getOverrides() {
      return overrides;
    },

    getBindings() {
      return effectiveList;
    },

    getBinding(id) {
      return effectiveById.get(id) ?? null;
    },

    getDisplayKeys(actionId, platform) {
      return displayKeysFor(effectiveList, actionId, platform);
    },

    getChordState() {
      return chordState;
    },

    resetChord() {
      if (clearChord()) notify();
    },

    dispatchKeyDown(event, context) {
      if (isModifierKeyCode(event.code)) {
        return chordState.step > 0 ? CHORD_PENDING : UNHANDLED;
      }
      const activeScopes = scopes.getActiveScopes();
      const step = chordState.step;
      const pool =
        step === 0
          ? effectiveList
          : chordState.candidateIds.flatMap((id) => effectiveById.get(id) ?? []);

      const candidates: Array<RankedBinding & { completes: boolean }> = [];
      for (const binding of pool) {
        const combo = binding.parsedChord[step];
        if (!combo || !matchesCombo(combo, event, context.isMac)) continue;
        const rank = rankWhen(binding.when, context, activeScopes);
        if (rank === null) continue;
        const completes = binding.parsedChord.length === step + 1;
        if (completes || step > 0 || actions.canDispatch(binding.actionId)) {
          candidates.push({ binding, rank, completes });
        }
      }

      // One order for every press: a binding the key completes runs, unless a chord the key
      // advances ranks ahead of it; a completing binding whose action declines passes the key on.
      for (const candidate of candidates.sort(byPrecedence)) {
        if (!candidate.completes) {
          setChord(
            step + 1,
            candidates.flatMap((entry) => (entry.completes ? [] : [entry.binding])),
          );
          return CHORD_PENDING;
        }
        if (dispatchBinding(candidate.binding, event)) {
          if (clearChord()) notify();
          return handledBy(candidate.binding);
        }
      }
      if (clearChord()) notify();
      return UNHANDLED;
    },

    getConflicts(queryOptions) {
      const conflicts: KeybindingConflict[] = [];
      for (let i = 0; i < effectiveList.length; i += 1) {
        for (let j = i + 1; j < effectiveList.length; j += 1) {
          const conflict = detectConflict(effectiveList[i], effectiveList[j], queryOptions);
          if (conflict) conflicts.push(conflict);
        }
      }
      return conflicts;
    },

    findConflictsForBinding(target, queryOptions) {
      const subject = subjectFor(target);
      if (subject === null) return [];
      return effectiveList.flatMap(
        (candidate) => detectConflict(subject, candidate, queryOptions) ?? [],
      );
    },

    checkCapture(bindingId, combo, queryOptions) {
      const subject = subjectFor({ id: bindingId, combo, isOverride: true });
      if (subject === null) return { canFire: false, conflicts: [] };
      const platforms = queryOptions?.mac !== undefined ? [queryOptions.mac] : [true, false];
      const canFire = platforms.some((mac) =>
        whenCanHold(whenOnPlatform(subject.when, mac, queryOptions?.desktop)),
      );
      const conflicts = canFire
        ? effectiveList.flatMap(
            (candidate) => detectConflict(subject, candidate, queryOptions) ?? [],
          )
        : [];
      return { canFire, conflicts };
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    dispose() {
      clearChord();
    },
  };
}
