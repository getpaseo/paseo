import type { ActiveScopes } from "@/actions";
import type { KeyboardFocusScope, KeyboardShortcutContext } from "./key-event";

const ALL_FOCUS_SCOPES: readonly KeyboardFocusScope[] = [
  "terminal",
  "message-input",
  "command-center",
  "editable",
  "browser",
  "other",
];

const EDITABLE_FOCUS_SCOPES: ReadonlySet<KeyboardFocusScope> = new Set([
  "message-input",
  "editable",
]);

/** Every field narrows the clause; an absent field matches anything. */
export interface WhenClause {
  mac?: boolean;
  desktop?: boolean;
  /** Focus is on a text control (`message-input` or `editable` focus scope). */
  editable?: boolean;
  /** Focus is on a terminal. */
  terminal?: boolean;
  commandCenter?: boolean;
  focusScope?: KeyboardFocusScope | readonly KeyboardFocusScope[];
  /** A named action scope that must be active, such as `"inbox/list"`. */
  scope?: string | readonly string[];
}

/** One clause, or clauses where any one matching is enough. */
export type When = WhenClause | readonly WhenClause[];

export function toWhenClauses(when: When | undefined): readonly WhenClause[] {
  if (when === undefined) {
    return [{}];
  }
  return isWhenArray(when) ? when : [when];
}

function isWhenArray(when: When): when is readonly WhenClause[] {
  return Array.isArray(when);
}

function toList<T extends string>(value: T | readonly T[]): readonly T[] {
  return typeof value === "string" ? [value] : value;
}

function matchesContext(clause: WhenClause, context: KeyboardShortcutContext): boolean {
  if (clause.mac !== undefined && clause.mac !== context.isMac) return false;
  if (clause.desktop !== undefined && clause.desktop !== context.usesDesktopBindings) return false;
  if (clause.commandCenter !== undefined && clause.commandCenter !== context.commandCenterOpen) {
    return false;
  }
  if (
    clause.editable !== undefined &&
    clause.editable !== EDITABLE_FOCUS_SCOPES.has(context.focusScope)
  ) {
    return false;
  }
  if (clause.terminal !== undefined && clause.terminal !== (context.focusScope === "terminal")) {
    return false;
  }
  if (clause.focusScope !== undefined && !toList(clause.focusScope).includes(context.focusScope)) {
    return false;
  }
  return true;
}

function rankClause(
  clause: WhenClause,
  context: KeyboardShortcutContext,
  scopes: ActiveScopes,
): number | null {
  if (!matchesContext(clause, context)) {
    return null;
  }
  if (clause.scope === undefined) {
    return 0;
  }
  let innermost = -1;
  for (const name of toList(clause.scope)) {
    innermost = Math.max(innermost, scopes.lastIndexOf(name));
  }
  return innermost === -1 ? null : innermost + 1;
}

/**
 * Matches `when` against the live keyboard context and the active scopes.
 *
 * Returns `null` when nothing matches. Otherwise returns the rank of the best
 * matching clause: `0` for a clause that names no scope, and one more than the
 * stack position of the innermost active scope it names. A higher rank means
 * a more deeply nested surface, so it takes precedence.
 */
export function rankWhen(
  when: When | undefined,
  context: KeyboardShortcutContext,
  scopes: ActiveScopes,
): number | null {
  let best: number | null = null;
  for (const clause of toWhenClauses(when)) {
    const rank = rankClause(clause, context, scopes);
    if (rank !== null && (best === null || rank > best)) {
      best = rank;
    }
  }
  return best;
}

/** The platform the app shows shortcut keys for. */
export interface DisplayPlatform {
  isMac: boolean;
  usesDesktopBindings: boolean;
}

/** Whether `when` can hold on `platform`, ignoring focus and scopes. */
export function whenMatchesPlatform(when: When | undefined, platform: DisplayPlatform): boolean {
  return toWhenClauses(when).some(
    (clause) =>
      (clause.mac === undefined || clause.mac === platform.isMac) &&
      (clause.desktop === undefined || clause.desktop === platform.usesDesktopBindings),
  );
}

export function evaluateWhen(
  when: When | undefined,
  context: KeyboardShortcutContext,
  scopes: ActiveScopes,
): boolean {
  return rankWhen(when, context, scopes) !== null;
}

function booleansOverlap(left: boolean | undefined, right: boolean | undefined): boolean {
  return left === undefined || right === undefined || left === right;
}

function scopesOverlap(
  left: string | readonly string[] | undefined,
  right: string | readonly string[] | undefined,
): boolean {
  if (left === undefined || right === undefined) {
    return true;
  }
  const rightList = toList(right);
  return toList(left).some((name) => rightList.includes(name));
}

function allowedFocusScopes(clause: WhenClause): Set<KeyboardFocusScope> {
  const allowed = new Set(
    clause.focusScope === undefined ? ALL_FOCUS_SCOPES : toList(clause.focusScope),
  );
  for (const focusScope of allowed) {
    const editable = EDITABLE_FOCUS_SCOPES.has(focusScope);
    const terminal = focusScope === "terminal";
    if (clause.editable !== undefined && clause.editable !== editable) {
      allowed.delete(focusScope);
    } else if (clause.terminal !== undefined && clause.terminal !== terminal) {
      allowed.delete(focusScope);
    }
  }
  return allowed;
}

function clausesOverlap(left: WhenClause, right: WhenClause): boolean {
  if (!booleansOverlap(left.mac, right.mac)) return false;
  if (!booleansOverlap(left.desktop, right.desktop)) return false;
  if (!booleansOverlap(left.commandCenter, right.commandCenter)) return false;
  if (!scopesOverlap(left.scope, right.scope)) return false;
  const rightFocus = allowedFocusScopes(right);
  return [...allowedFocusScopes(left)].some((focusScope) => rightFocus.has(focusScope));
}

/** Whether some focus state and platform state in `when` lets it hold. */
export function whenCanHold(when: When | undefined): boolean {
  return toWhenClauses(when).some((clause) => allowedFocusScopes(clause).size > 0);
}

/**
 * Whether two predicates can hold at the same time, for static conflict
 * warnings. Distinct named scopes count as disjoint: when both are active, the
 * runtime rank decides which one wins.
 */
export function whenClausesOverlap(left: When | undefined, right: When | undefined): boolean {
  const rightClauses = toWhenClauses(right);
  return toWhenClauses(left).some((leftClause) =>
    rightClauses.some((rightClause) => clausesOverlap(leftClause, rightClause)),
  );
}
