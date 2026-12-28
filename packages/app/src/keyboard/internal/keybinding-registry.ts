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

// --- Static conflicts & index helpers ---

const DIGIT_1_TO_9_CODES = [
  "Digit1",
  "Digit2",
  "Digit3",
  "Digit4",
  "Digit5",
  "Digit6",
  "Digit7",
  "Digit8",
  "Digit9",
] as const;

const MOD_MASK_COUNT = 16;
const SCOPE_PARTITION_THRESHOLD = 16;
const UNICODE_LETTER_RE = /^\p{Letter}$/u;

function comboModMask(combo: KeyCombo, mac: boolean): number {
  const { meta, ctrl } = resolveModifiers(combo, mac);
  return (meta ? 8 : 0) | (ctrl ? 4 : 0) | (combo.alt ? 2 : 0) | (combo.shift ? 1 : 0);
}

function eventModMask(event: KeyboardShortcutInput): number {
  return (
    (event.metaKey ? 8 : 0) |
    (event.ctrlKey ? 4 : 0) |
    (event.altKey ? 2 : 0) |
    (event.shiftKey ? 1 : 0)
  );
}

function isDigit1To9Code(code: string): boolean {
  if (code.length !== 6 || !code.startsWith("Digit")) return false;
  const ch = code.charCodeAt(5);
  return ch >= 49 && ch <= 57;
}

function isAsciiLowerLetter(value: string): boolean {
  if (value.length !== 1) return false;
  const ch = value.charCodeAt(0);
  return ch >= 97 && ch <= 122;
}

function isNonAsciiLetter(rawKey: string, lowerKey: string): boolean {
  if (rawKey.length === 0) return false;
  if (rawKey.length === 1 && rawKey.charCodeAt(0) < 128) return false;
  return !isAsciiLowerLetter(lowerKey) && UNICODE_LETTER_RE.test(rawKey);
}

function comboMatchesByKey(combo: KeyCombo, eventKey: string): boolean {
  return (
    eventKey === combo.key ||
    (combo.shift === true && combo.shiftedKey !== undefined && eventKey === combo.shiftedKey)
  );
}

function whenCanMatchMac(when: When | undefined, mac: boolean): boolean {
  if (when === undefined) return true;
  if (!isClauseList(when)) {
    return when.mac === undefined || when.mac === mac;
  }
  for (let i = 0; i < when.length; i += 1) {
    const clause = when[i];
    if (clause.mac === undefined || clause.mac === mac) return true;
  }
  return false;
}

function singleScopeOf(when: When | undefined): string | null {
  if (when === undefined || isClauseList(when)) return null;
  return typeof when.scope === "string" ? when.scope : null;
}

function pushToMapList<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const existing = map.get(key);
  if (existing === undefined) {
    map.set(key, [value]);
  } else {
    existing.push(value);
  }
}

function usesCodeFallback(combo: KeyCombo): boolean {
  return combo.key === undefined || combo.alt === true || combo.codeFallback === true;
}

function modifiersMatchOnPlatform(left: KeyCombo, right: KeyCombo, mac: boolean): boolean {
  return comboModMask(left, mac) === comboModMask(right, mac);
}

function isDigitWildcardOverlap(leftCode: string, rightCode: string): boolean {
  if (leftCode === "Digit") {
    return rightCode === "Digit" || isDigit1To9Code(rightCode);
  }
  return rightCode === "Digit" && isDigit1To9Code(leftCode);
}

function keysOverlap(left: KeyCombo, right: KeyCombo): boolean {
  if (usesCodeFallback(left) || usesCodeFallback(right)) {
    return true;
  }
  const leftKey = left.key;
  const rightKey = right.key;
  if (leftKey === undefined || rightKey === undefined) {
    return true;
  }
  const l1 = leftKey.toLowerCase();
  const r1 = rightKey.toLowerCase();
  if (l1 === r1) return true;
  const l2 =
    left.shift === true && left.shiftedKey !== undefined ? left.shiftedKey.toLowerCase() : null;
  const r2 =
    right.shift === true && right.shiftedKey !== undefined ? right.shiftedKey.toLowerCase() : null;
  if (l2 !== null && l2 === r1) return true;
  if (r2 !== null && (l1 === r2 || (l2 !== null && l2 === r2))) return true;
  return false;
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

function detectConflictForPlatform(
  left: EffectiveKeybinding,
  right: EffectiveKeybinding,
  mac: boolean,
  desktop: boolean | undefined,
): KeybindingConflict | null {
  if (left.id === right.id || left.silent || right.silent) {
    return null;
  }
  const leftScope = singleScopeOf(left.when);
  if (leftScope !== null) {
    const rightScope = singleScopeOf(right.when);
    if (rightScope !== null && leftScope !== rightScope) {
      return null;
    }
  }
  const kind = chordConflictKind(left.parsedChord, right.parsedChord, mac);
  if (!kind) return null;
  const leftWhen = whenOnPlatform(left.when, mac, desktop);
  const rightWhen = whenOnPlatform(right.when, mac, desktop);
  if (whenClausesOverlap(leftWhen, rightWhen)) {
    return { binding: left, conflictingBinding: right, combo: left.combo, kind };
  }
  return null;
}

function detectConflict(
  left: EffectiveKeybinding,
  right: EffectiveKeybinding,
  options: ConflictQueryOptions | undefined,
): KeybindingConflict | null {
  if (left.id === right.id || left.silent || right.silent) {
    return null;
  }
  if (options?.mac !== undefined) {
    return detectConflictForPlatform(left, right, options.mac, options.desktop);
  }
  return (
    detectConflictForPlatform(left, right, true, options?.desktop) ??
    detectConflictForPlatform(left, right, false, options?.desktop)
  );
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

interface ModMaskDispatchBucket {
  byKey: Map<string, EffectiveKeybinding[]> | null;
  codeOnly: Map<string, EffectiveKeybinding[]> | null;
  codeFallback: Map<string, EffectiveKeybinding[]> | null;
  letterByCode: Map<string, EffectiveKeybinding[]> | null;
  digit: EffectiveKeybinding[] | null;
}

type DispatchIndex = readonly [
  Array<ModMaskDispatchBucket | null>,
  Array<ModMaskDispatchBucket | null>,
];

type ConflictIndex = readonly [
  Array<Map<string, EffectiveKeybinding[]> | null>,
  Array<Map<string, EffectiveKeybinding[]> | null>,
];

function createEmptyDispatchIndex(): DispatchIndex {
  return [
    Array.from({ length: MOD_MASK_COUNT }, () => null),
    Array.from({ length: MOD_MASK_COUNT }, () => null),
  ];
}

function createEmptyConflictIndex(): ConflictIndex {
  return [
    Array.from({ length: MOD_MASK_COUNT }, () => null),
    Array.from({ length: MOD_MASK_COUNT }, () => null),
  ];
}

function createDispatchBucket(): ModMaskDispatchBucket {
  return {
    byKey: null,
    codeOnly: null,
    codeFallback: null,
    letterByCode: null,
    digit: null,
  };
}

function collectBucketConflicts(
  list: readonly EffectiveKeybinding[],
  mac: boolean,
  desktop: boolean | undefined,
  conflicts: KeybindingConflict[],
  seenPairs: Set<string> | null,
  recordPairs: boolean,
): void {
  const checkPair = (left: EffectiveKeybinding, right: EffectiveKeybinding) => {
    if (seenPairs !== null && !recordPairs) {
      if (seenPairs.has(`${left.registeredAt}:${right.registeredAt}`)) return;
    }
    const conflict = detectConflictForPlatform(left, right, mac, desktop);
    if (conflict) {
      if (recordPairs && seenPairs !== null) {
        seenPairs.add(`${left.registeredAt}:${right.registeredAt}`);
      }
      conflicts.push(conflict);
    }
  };

  if (list.length <= SCOPE_PARTITION_THRESHOLD) {
    for (let i = 0; i < list.length; i += 1) {
      const left = list[i];
      for (let j = i + 1; j < list.length; j += 1) {
        checkPair(left, list[j]);
      }
    }
    return;
  }

  const unscoped: EffectiveKeybinding[] = [];
  const byScope = new Map<string, EffectiveKeybinding[]>();
  for (let i = 0; i < list.length; i += 1) {
    const binding = list[i];
    const scope = singleScopeOf(binding.when);
    if (scope === null) {
      unscoped.push(binding);
    } else {
      pushToMapList(byScope, scope, binding);
    }
  }

  for (let i = 0; i < unscoped.length; i += 1) {
    const left = unscoped[i];
    for (let j = i + 1; j < unscoped.length; j += 1) {
      checkPair(left, unscoped[j]);
    }
  }

  for (const group of byScope.values()) {
    for (let i = 0; i < group.length; i += 1) {
      const left = group[i];
      for (let j = i + 1; j < group.length; j += 1) {
        checkPair(left, group[j]);
      }
    }
    for (let i = 0; i < unscoped.length; i += 1) {
      const u = unscoped[i];
      for (let j = 0; j < group.length; j += 1) {
        const s = group[j];
        if (u.registeredAt < s.registeredAt) {
          checkPair(u, s);
        } else {
          checkPair(s, u);
        }
      }
    }
  }
}

function recordConflictPair(
  left: EffectiveKeybinding,
  right: EffectiveKeybinding,
  mac: boolean,
  desktop: boolean | undefined,
  conflicts: KeybindingConflict[],
  seenPairs: Set<string> | null,
  recordPairs: boolean,
): void {
  if (seenPairs !== null && !recordPairs) {
    if (seenPairs.has(`${left.registeredAt}:${right.registeredAt}`)) return;
  }
  const conflict = detectConflictForPlatform(left, right, mac, desktop);
  if (!conflict) return;
  if (recordPairs && seenPairs !== null) {
    seenPairs.add(`${left.registeredAt}:${right.registeredAt}`);
  }
  conflicts.push(conflict);
}

function collectCrossBucketConflicts(
  wildcardBucket: readonly EffectiveKeybinding[],
  digitBucket: readonly EffectiveKeybinding[],
  mac: boolean,
  desktop: boolean | undefined,
  conflicts: KeybindingConflict[],
  seenPairs: Set<string> | null,
  recordPairs: boolean,
): void {
  for (let i = 0; i < wildcardBucket.length; i += 1) {
    const d = wildcardBucket[i];
    for (let j = 0; j < digitBucket.length; j += 1) {
      const n = digitBucket[j];
      const left = d.registeredAt < n.registeredAt ? d : n;
      const right = d.registeredAt < n.registeredAt ? n : d;
      recordConflictPair(left, right, mac, desktop, conflicts, seenPairs, recordPairs);
    }
  }
}

function collectMaskConflicts(
  byCode: Map<string, EffectiveKeybinding[]>,
  mac: boolean,
  desktop: boolean | undefined,
  conflicts: KeybindingConflict[],
  seenPairs: Set<string> | null,
  recordPairs: boolean,
): void {
  for (const [code, bucket] of byCode) {
    if (bucket.length > 1) {
      collectBucketConflicts(bucket, mac, desktop, conflicts, seenPairs, recordPairs);
    }
    if (code !== "Digit") continue;
    for (let dIdx = 0; dIdx < DIGIT_1_TO_9_CODES.length; dIdx += 1) {
      const digitBucket = byCode.get(DIGIT_1_TO_9_CODES[dIdx]);
      if (!digitBucket) continue;
      collectCrossBucketConflicts(
        bucket,
        digitBucket,
        mac,
        desktop,
        conflicts,
        seenPairs,
        recordPairs,
      );
    }
  }
}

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

  // Lazy indexes invalidated by rebuild().
  let dispatchIndex: DispatchIndex | null = null;
  let conflictIndex: ConflictIndex | null = null;
  let displayByActionId: Map<string, EffectiveKeybinding[]> | null = null;
  let displayBindingCache:
    | [
        Map<string, EffectiveKeybinding | null>,
        Map<string, EffectiveKeybinding | null>,
        Map<string, EffectiveKeybinding | null>,
        Map<string, EffectiveKeybinding | null>,
      ]
    | null = null;

  function invalidateIndexes(): void {
    dispatchIndex = null;
    conflictIndex = null;
    displayByActionId = null;
    displayBindingCache = null;
  }

  function indexStep0Binding(
    bucket: ModMaskDispatchBucket,
    step0: KeyCombo,
    binding: EffectiveKeybinding,
  ): void {
    if (step0.code === "Digit") {
      if (bucket.digit === null) {
        bucket.digit = [binding];
      } else {
        bucket.digit.push(binding);
      }
      return;
    }
    if (step0.key === undefined) {
      bucket.codeOnly ??= new Map();
      pushToMapList(bucket.codeOnly, step0.code, binding);
      return;
    }
    bucket.byKey ??= new Map();
    pushToMapList(bucket.byKey, step0.key, binding);
    if (step0.shift === true && step0.shiftedKey !== undefined && step0.shiftedKey !== step0.key) {
      pushToMapList(bucket.byKey, step0.shiftedKey, binding);
    }
    if (step0.alt === true || step0.codeFallback === true) {
      bucket.codeFallback ??= new Map();
      pushToMapList(bucket.codeFallback, step0.code, binding);
    } else if (isAsciiLowerLetter(step0.key)) {
      bucket.letterByCode ??= new Map();
      pushToMapList(bucket.letterByCode, step0.code, binding);
    }
  }

  function ensureDispatchIndex(): DispatchIndex {
    if (dispatchIndex !== null) return dispatchIndex;
    const index = createEmptyDispatchIndex();
    for (let i = 0; i < effectiveList.length; i += 1) {
      const binding = effectiveList[i];
      const step0 = binding.parsedChord[0];
      if (!step0) continue;
      for (let p = 0; p < 2; p += 1) {
        const mac = p === 1;
        if (!whenCanMatchMac(binding.when, mac)) continue;
        const mask = comboModMask(step0, mac);
        let bucket = index[p][mask];
        if (bucket === null) {
          bucket = createDispatchBucket();
          index[p][mask] = bucket;
        }
        indexStep0Binding(bucket, step0, binding);
      }
    }
    dispatchIndex = index;
    return index;
  }

  function ensureConflictIndex(): ConflictIndex {
    if (conflictIndex !== null) return conflictIndex;
    const index = createEmptyConflictIndex();
    for (let i = 0; i < effectiveList.length; i += 1) {
      const binding = effectiveList[i];
      const step0 = binding.parsedChord[0];
      if (!step0) continue;
      for (let p = 0; p < 2; p += 1) {
        const mac = p === 1;
        if (!whenCanMatchMac(binding.when, mac)) continue;
        const mask = comboModMask(step0, mac);
        let byCode = index[p][mask];
        if (byCode === null) {
          byCode = new Map();
          index[p][mask] = byCode;
        }
        pushToMapList(byCode, step0.code, binding);
      }
    }
    conflictIndex = index;
    return index;
  }

  function ensureDisplayIndex(): void {
    if (displayByActionId !== null) return;
    const map = new Map<string, EffectiveKeybinding[]>();
    for (let i = 0; i < effectiveList.length; i += 1) {
      const binding = effectiveList[i];
      if (binding.silent || binding.parsedChord.length === 0) continue;
      pushToMapList(map, binding.actionId, binding);
    }
    displayByActionId = map;
    displayBindingCache = [new Map(), new Map(), new Map(), new Map()];
  }

  function findConflictsForSubject(
    subject: EffectiveKeybinding,
    queryOptions: ConflictQueryOptions | undefined,
  ): KeybindingConflict[] {
    const step0 = subject.parsedChord[0];
    if (!step0) return [];
    const index = ensureConflictIndex();

    const collectCandidates = (
      mac: boolean,
    ): { list: readonly EffectiveKeybinding[]; multiBucket: boolean } | null => {
      if (!whenCanMatchMac(subject.when, mac)) return null;
      const byCode = index[mac ? 1 : 0][comboModMask(step0, mac)];
      if (byCode === null) return null;
      if (step0.code === "Digit") {
        const merged: EffectiveKeybinding[] = [];
        let bucketCount = 0;
        const exact = byCode.get("Digit");
        if (exact) {
          merged.push(...exact);
          bucketCount += 1;
        }
        for (let i = 0; i < DIGIT_1_TO_9_CODES.length; i += 1) {
          const list = byCode.get(DIGIT_1_TO_9_CODES[i]);
          if (list) {
            merged.push(...list);
            bucketCount += 1;
          }
        }
        return merged.length > 0 ? { list: merged, multiBucket: bucketCount > 1 } : null;
      }
      if (isDigit1To9Code(step0.code)) {
        const exact = byCode.get(step0.code);
        const wildcard = byCode.get("Digit");
        if (!exact && !wildcard) return null;
        if (!exact) return { list: wildcard!, multiBucket: false };
        if (!wildcard) return { list: exact, multiBucket: false };
        return { list: [...exact, ...wildcard], multiBucket: true };
      }
      const list = byCode.get(step0.code);
      return list ? { list, multiBucket: false } : null;
    };

    if (queryOptions?.mac !== undefined) {
      const collected = collectCandidates(queryOptions.mac);
      if (collected === null) return [];
      const conflicts: KeybindingConflict[] = [];
      const { list, multiBucket } = collected;
      for (let i = 0; i < list.length; i += 1) {
        const conflict = detectConflictForPlatform(
          subject,
          list[i],
          queryOptions.mac,
          queryOptions.desktop,
        );
        if (conflict) conflicts.push(conflict);
      }
      if (multiBucket && conflicts.length > 1) {
        conflicts.sort(
          (left, right) =>
            left.conflictingBinding.registeredAt - right.conflictingBinding.registeredAt,
        );
      }
      return conflicts;
    }

    const macCollected = collectCandidates(true);
    const nonMacCollected = collectCandidates(false);
    if (macCollected === null && nonMacCollected === null) return [];

    const seen = new Set<EffectiveKeybinding>();
    const conflicts: KeybindingConflict[] = [];
    const visit = (list: readonly EffectiveKeybinding[] | undefined) => {
      if (!list) return;
      for (let i = 0; i < list.length; i += 1) {
        const candidate = list[i];
        if (seen.has(candidate)) continue;
        seen.add(candidate);
        const conflict = detectConflict(subject, candidate, queryOptions);
        if (conflict) conflicts.push(conflict);
      }
    };
    visit(macCollected?.list);
    visit(nonMacCollected?.list);
    if (conflicts.length > 1) {
      conflicts.sort(
        (left, right) =>
          left.conflictingBinding.registeredAt - right.conflictingBinding.registeredAt,
      );
    }
    return conflicts;
  }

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
    const previousById = chordState.step > 0 ? new Map(effectiveById) : null;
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
    invalidateIndexes();

    if (previousById !== null) {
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

  function appendStep0Candidates(
    list: readonly EffectiveKeybinding[] | undefined,
    skipKeyMatches: boolean,
    eventKey: string,
    event: KeyboardShortcutInput,
    context: KeyboardShortcutContext,
    activeScopes: readonly string[],
    hasActiveScopes: boolean,
    candidates: Array<RankedBinding & { completes: boolean }>,
  ): void {
    if (list === undefined) return;
    for (let i = 0; i < list.length; i += 1) {
      const binding = list[i];
      const combo = binding.parsedChord[0];
      if (skipKeyMatches && comboMatchesByKey(combo, eventKey)) continue;
      if (combo.repeat === false && event.repeat) continue;
      if (!hasActiveScopes && singleScopeOf(binding.when) !== null) continue;
      const rank = rankWhen(binding.when, context, activeScopes);
      if (rank === null) continue;
      const completes = binding.parsedChord.length === 1;
      if (completes || actions.canDispatch(binding.actionId)) {
        candidates.push({ binding, rank, completes });
      }
    }
  }

  function collectStep0Candidates(
    event: KeyboardShortcutInput,
    context: KeyboardShortcutContext,
  ): Array<RankedBinding & { completes: boolean }> {
    const index = ensureDispatchIndex();
    const bucket = index[context.isMac ? 1 : 0][eventModMask(event)];
    if (bucket === null) {
      return [];
    }
    const eventKey = event.key.toLowerCase();
    const byKeyList = bucket.byKey?.get(eventKey);
    const codeOnlyList = bucket.codeOnly?.get(event.code);
    const codeFallbackList = bucket.codeFallback?.get(event.code);
    const letterByCodeList =
      bucket.letterByCode !== null && isNonAsciiLetter(event.key, eventKey)
        ? bucket.letterByCode.get(event.code)
        : undefined;
    const digitList =
      bucket.digit !== null && parseDigit(event) !== null ? bucket.digit : undefined;

    if (
      byKeyList === undefined &&
      codeOnlyList === undefined &&
      codeFallbackList === undefined &&
      letterByCodeList === undefined &&
      digitList === undefined
    ) {
      return [];
    }

    const activeScopes = scopes.getActiveScopes();
    const hasActiveScopes = activeScopes.length > 0;
    const candidates: Array<RankedBinding & { completes: boolean }> = [];
    appendStep0Candidates(
      byKeyList,
      false,
      eventKey,
      event,
      context,
      activeScopes,
      hasActiveScopes,
      candidates,
    );
    appendStep0Candidates(
      codeOnlyList,
      false,
      eventKey,
      event,
      context,
      activeScopes,
      hasActiveScopes,
      candidates,
    );
    appendStep0Candidates(
      codeFallbackList,
      true,
      eventKey,
      event,
      context,
      activeScopes,
      hasActiveScopes,
      candidates,
    );
    appendStep0Candidates(
      letterByCodeList,
      false,
      eventKey,
      event,
      context,
      activeScopes,
      hasActiveScopes,
      candidates,
    );
    appendStep0Candidates(
      digitList,
      false,
      eventKey,
      event,
      context,
      activeScopes,
      hasActiveScopes,
      candidates,
    );
    return candidates;
  }

  function collectChordCandidates(
    step: number,
    event: KeyboardShortcutInput,
    context: KeyboardShortcutContext,
  ): Array<RankedBinding & { completes: boolean }> {
    const activeScopes = scopes.getActiveScopes();
    const candidates: Array<RankedBinding & { completes: boolean }> = [];
    for (let i = 0; i < chordState.candidateIds.length; i += 1) {
      const binding = effectiveById.get(chordState.candidateIds[i]);
      if (!binding) continue;
      const combo = binding.parsedChord[step];
      if (!combo || !matchesCombo(combo, event, context.isMac)) continue;
      const rank = rankWhen(binding.when, context, activeScopes);
      if (rank === null) continue;
      const completes = binding.parsedChord.length === step + 1;
      candidates.push({ binding, rank, completes });
    }
    return candidates;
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
      ensureDisplayIndex();
      const platformKey = (platform.isMac ? 2 : 0) | (platform.usesDesktopBindings ? 1 : 0);
      const cache = displayBindingCache![platformKey];
      let binding = cache.get(actionId);
      if (binding === undefined) {
        const list = displayByActionId!.get(actionId);
        binding = null;
        if (list !== undefined) {
          for (let i = 0; i < list.length; i += 1) {
            if (whenMatchesPlatform(list[i].when, platform)) {
              binding = list[i];
              break;
            }
          }
        }
        cache.set(actionId, binding);
      }
      return binding ? chordStringToShortcutKeys(binding.combo) : null;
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
      const step = chordState.step;
      const candidates =
        step === 0
          ? collectStep0Candidates(event, context)
          : collectChordCandidates(step, event, context);

      if (candidates.length === 0) {
        if (clearChord()) notify();
        return UNHANDLED;
      }
      if (candidates.length > 1) {
        candidates.sort(byPrecedence);
      }

      // One order for every press: a binding the key completes runs, unless a chord the key
      // advances ranks ahead of it; a completing binding whose action declines passes the key on.
      for (let i = 0; i < candidates.length; i += 1) {
        const candidate = candidates[i];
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
      const index = ensureConflictIndex();
      const platforms = queryOptions?.mac !== undefined ? [queryOptions.mac] : [true, false];
      const desktop = queryOptions?.desktop;
      const seenPairs = platforms.length > 1 ? new Set<string>() : null;
      const conflicts: KeybindingConflict[] = [];

      for (let pIndex = 0; pIndex < platforms.length; pIndex += 1) {
        const mac = platforms[pIndex];
        const recordPairs = seenPairs !== null && pIndex === 0;
        const platformBuckets = index[mac ? 1 : 0];
        for (let mask = 0; mask < MOD_MASK_COUNT; mask += 1) {
          const byCode = platformBuckets[mask];
          if (byCode === null) continue;
          collectMaskConflicts(byCode, mac, desktop, conflicts, seenPairs, recordPairs);
        }
      }

      if (conflicts.length > 1) {
        conflicts.sort(
          (left, right) =>
            left.binding.registeredAt - right.binding.registeredAt ||
            left.conflictingBinding.registeredAt - right.conflictingBinding.registeredAt,
        );
      }
      return conflicts;
    },

    findConflictsForBinding(target, queryOptions) {
      const subject = subjectFor(target);
      if (subject === null) return [];
      return findConflictsForSubject(subject, queryOptions);
    },

    checkCapture(bindingId, combo, queryOptions) {
      const subject = subjectFor({ id: bindingId, combo, isOverride: true });
      if (subject === null) return { canFire: false, conflicts: [] };
      const platforms = queryOptions?.mac !== undefined ? [queryOptions.mac] : [true, false];
      const canFire = platforms.some((mac) =>
        whenCanHold(whenOnPlatform(subject.when, mac, queryOptions?.desktop)),
      );
      const conflicts = canFire ? findConflictsForSubject(subject, queryOptions) : [];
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
