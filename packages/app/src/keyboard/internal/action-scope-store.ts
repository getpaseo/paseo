import type { KeyboardFocusScope } from "@/keyboard/actions";

const ALL_FOCUS_SCOPES: readonly KeyboardFocusScope[] = [
  "terminal",
  "message-input",
  "command-center",
  "editable",
  "browser",
  "other",
];

export interface WhenClause {
  mac?: boolean;
  desktop?: boolean;
  editable?: boolean;
  terminal?: boolean;
  commandCenter?: boolean;
  overlayOpen?: boolean;
  focusScope?: KeyboardFocusScope | readonly KeyboardFocusScope[];
  scope?: string | readonly string[];
  hostId?: string;
  surfaceId?: string;
}

export type When = WhenClause | readonly WhenClause[];

export interface ActionScopeContext {
  mac: boolean;
  desktop: boolean;
  editable: boolean;
  terminal: boolean;
  commandCenter: boolean;
  focusScope: KeyboardFocusScope;
  overlayOpen: boolean;
  hostId: string | null;
  surfaceId: string | null;
}

export type ActionScopeContextPatch = Partial<ActionScopeContext>;

export interface ActionScopeSnapshot {
  readonly context: ActionScopeContext;
  readonly activeScopes: ReadonlySet<string>;
}

export interface ActionScopeStore {
  activate(scope: string): () => void;
  isActive(scope: string): boolean;
  getActiveScopes(): ReadonlySet<string>;
  setContext(patch: ActionScopeContextPatch): void;
  getContext(): ActionScopeContext;
  getSnapshot(): ActionScopeSnapshot;
  evaluate(when: When | undefined): boolean;
  getSpecificity(when: When | undefined): number;
  subscribe(listener: () => void): () => void;
}

const DEFAULT_CONTEXT: ActionScopeContext = {
  mac: false,
  desktop: false,
  editable: false,
  terminal: false,
  commandCenter: false,
  focusScope: "other",
  overlayOpen: false,
  hostId: null,
  surfaceId: null,
};

export function isWhenArray(when: When): when is readonly WhenClause[] {
  return Array.isArray(when);
}

export function toWhenClauses(when: When | undefined): readonly WhenClause[] {
  if (when === undefined) {
    return [{}];
  }
  return isWhenArray(when) ? when : [when];
}

function toStringSet(value: string | readonly string[]): Set<string> {
  return typeof value === "string" ? new Set([value]) : new Set(value);
}

function hasSetIntersection<T>(left: ReadonlySet<T>, right: ReadonlySet<T>): boolean {
  for (const item of left) {
    if (right.has(item)) {
      return true;
    }
  }
  return false;
}

function initialFocusScopeSet(
  focusScope: KeyboardFocusScope | readonly KeyboardFocusScope[] | undefined,
): Set<KeyboardFocusScope> {
  if (focusScope === undefined) {
    return new Set(ALL_FOCUS_SCOPES);
  }
  if (typeof focusScope === "string") {
    return new Set([focusScope]);
  }
  return new Set(focusScope);
}

function resolveAllowedFocusScopes(clause: WhenClause): Set<KeyboardFocusScope> {
  const allowed = initialFocusScopeSet(clause.focusScope);

  if (clause.terminal === true) {
    for (const scope of allowed) {
      if (scope !== "terminal") {
        allowed.delete(scope);
      }
    }
  } else if (clause.terminal === false) {
    allowed.delete("terminal");
  }

  if (clause.editable === false) {
    allowed.delete("message-input");
    allowed.delete("editable");
  } else if (clause.editable === true) {
    for (const scope of allowed) {
      if (scope !== "message-input" && scope !== "editable" && scope !== "command-center") {
        allowed.delete(scope);
      }
    }
  }

  if (clause.commandCenter === false) {
    allowed.delete("command-center");
  }

  return allowed;
}

function booleanFieldOverlaps(left: boolean | undefined, right: boolean | undefined): boolean {
  return left === undefined || right === undefined || left === right;
}

function stringFieldOverlaps(left: string | undefined, right: string | undefined): boolean {
  return left === undefined || right === undefined || left === right;
}

function scopeFieldOverlaps(
  left: string | readonly string[] | undefined,
  right: string | readonly string[] | undefined,
): boolean {
  if (left !== undefined) {
    const leftSet = toStringSet(left);
    if (leftSet.size === 0) return false;
    if (right === undefined) return true;
    return hasSetIntersection(leftSet, toStringSet(right));
  }
  if (right !== undefined) {
    return toStringSet(right).size > 0;
  }
  return true;
}

function whenClausesPairOverlaps(left: WhenClause, right: WhenClause): boolean {
  if (!booleanFieldOverlaps(left.mac, right.mac)) return false;
  if (!booleanFieldOverlaps(left.desktop, right.desktop)) return false;
  if (!booleanFieldOverlaps(left.editable, right.editable)) return false;
  if (!booleanFieldOverlaps(left.terminal, right.terminal)) return false;
  if (!booleanFieldOverlaps(left.commandCenter, right.commandCenter)) return false;
  if (!booleanFieldOverlaps(left.overlayOpen, right.overlayOpen)) return false;
  if (!stringFieldOverlaps(left.hostId, right.hostId)) return false;
  if (!stringFieldOverlaps(left.surfaceId, right.surfaceId)) return false;
  if (!scopeFieldOverlaps(left.scope, right.scope)) return false;

  const leftFocus = resolveAllowedFocusScopes(left);
  const rightFocus = resolveAllowedFocusScopes(right);
  return hasSetIntersection(leftFocus, rightFocus);
}

/**
 * Determines whether two `When` predicates can be satisfied at the same time.
 * Distinct named `scope` values (such as `"inbox/list1"` and `"inbox/list2"`)
 * are intentionally treated as disjoint UI contexts for static Settings
 * conflict warnings, while runtime specificity/precedence resolves any
 * simultaneous scope activations.
 */
export function whenClausesOverlap(left: When | undefined, right: When | undefined): boolean {
  const leftClauses = toWhenClauses(left);
  const rightClauses = toWhenClauses(right);
  for (const leftClause of leftClauses) {
    for (const rightClause of rightClauses) {
      if (whenClausesPairOverlaps(leftClause, rightClause)) {
        return true;
      }
    }
  }
  return false;
}

function evaluateScopeField(
  scope: string | readonly string[],
  activeScopes: ReadonlySet<string>,
): boolean {
  if (typeof scope === "string") {
    return activeScopes.has(scope);
  }
  return scope.some((name) => activeScopes.has(name));
}

function evaluateFocusScopeField(
  allowed: KeyboardFocusScope | readonly KeyboardFocusScope[],
  current: KeyboardFocusScope,
): boolean {
  if (typeof allowed === "string") {
    return current === allowed;
  }
  return allowed.includes(current);
}

function matchesContextBooleans(clause: WhenClause, context: ActionScopeContext): boolean {
  if (clause.mac !== undefined && clause.mac !== context.mac) return false;
  if (clause.desktop !== undefined && clause.desktop !== context.desktop) return false;
  if (clause.editable !== undefined && clause.editable !== context.editable) return false;
  if (clause.terminal !== undefined && clause.terminal !== context.terminal) return false;
  if (clause.commandCenter !== undefined && clause.commandCenter !== context.commandCenter) {
    return false;
  }
  if (clause.overlayOpen !== undefined && clause.overlayOpen !== context.overlayOpen) {
    return false;
  }
  return true;
}

export function evaluateWhenClause(clause: WhenClause, snapshot: ActionScopeSnapshot): boolean {
  const { context, activeScopes } = snapshot;
  if (!matchesContextBooleans(clause, context)) return false;
  if (clause.hostId !== undefined && clause.hostId !== context.hostId) return false;
  if (clause.surfaceId !== undefined && clause.surfaceId !== context.surfaceId) return false;
  if (
    clause.focusScope !== undefined &&
    !evaluateFocusScopeField(clause.focusScope, context.focusScope)
  ) {
    return false;
  }
  if (clause.scope !== undefined && !evaluateScopeField(clause.scope, activeScopes)) {
    return false;
  }
  return true;
}

export function evaluateWhen(when: When | undefined, snapshot: ActionScopeSnapshot): boolean {
  if (when === undefined) {
    return true;
  }
  if (!isWhenArray(when)) {
    return evaluateWhenClause(when, snapshot);
  }
  return when.some((clause) => evaluateWhenClause(clause, snapshot));
}

function getClauseSpecificity(clause: WhenClause): number {
  let score = 0;
  if (clause.overlayOpen === true) {
    score += 1000;
  } else if (clause.overlayOpen === false) {
    score += 4;
  }
  if (clause.scope !== undefined) {
    if (typeof clause.scope === "string") {
      score += 200;
    } else {
      if (clause.scope.length === 0) return -1;
      score += Math.max(120, 200 - (clause.scope.length - 1) * 10);
    }
  }
  if (clause.surfaceId !== undefined) score += 100;
  if (clause.hostId !== undefined) score += 50;
  if (clause.focusScope !== undefined) {
    if (typeof clause.focusScope === "string") {
      score += 30;
    } else {
      if (clause.focusScope.length === 0) return -1;
      score += Math.max(15, 30 - (clause.focusScope.length - 1) * 2);
    }
  }
  if (clause.editable !== undefined) score += 8;
  if (clause.terminal !== undefined) score += 8;
  if (clause.commandCenter !== undefined) score += 8;
  if (clause.mac !== undefined) score += 2;
  if (clause.desktop !== undefined) score += 2;
  return score;
}

export function getWhenSpecificity(when: When | undefined, snapshot?: ActionScopeSnapshot): number {
  if (when === undefined) {
    return 0;
  }
  const clauses = toWhenClauses(when);
  let best = -1;
  for (const clause of clauses) {
    if (snapshot && !evaluateWhenClause(clause, snapshot)) {
      continue;
    }
    const score = getClauseSpecificity(clause);
    if (score > best) {
      best = score;
    }
  }
  return best;
}

function resolveEditableFlag(
  current: boolean,
  patchValue: boolean | undefined,
  hasFocusScope: boolean,
  focusScope: KeyboardFocusScope,
): boolean {
  if (patchValue !== undefined) return patchValue;
  if (hasFocusScope) return focusScope === "message-input" || focusScope === "editable";
  return current;
}

function resolveTerminalFlag(
  current: boolean,
  patchValue: boolean | undefined,
  hasFocusScope: boolean,
  focusScope: KeyboardFocusScope,
): boolean {
  if (patchValue !== undefined) return patchValue;
  if (hasFocusScope) return focusScope === "terminal";
  return current;
}

function resolveCommandCenterFlag(
  currentValue: boolean,
  currentFocusScope: KeyboardFocusScope,
  patchValue: boolean | undefined,
  hasFocusScope: boolean,
  focusScope: KeyboardFocusScope,
): boolean {
  if (patchValue !== undefined) return patchValue;
  if (!hasFocusScope) return currentValue;
  if (focusScope === "command-center") return true;
  if (currentFocusScope === "command-center") return false;
  return currentValue;
}

function resolveNextContext(
  current: ActionScopeContext,
  patch: ActionScopeContextPatch,
): ActionScopeContext {
  const hasFocusScope = "focusScope" in patch && patch.focusScope !== undefined;
  const focusScope = patch.focusScope ?? current.focusScope;

  const editable = resolveEditableFlag(current.editable, patch.editable, hasFocusScope, focusScope);
  const terminal = resolveTerminalFlag(current.terminal, patch.terminal, hasFocusScope, focusScope);
  const commandCenter = resolveCommandCenterFlag(
    current.commandCenter,
    current.focusScope,
    patch.commandCenter,
    hasFocusScope,
    focusScope,
  );

  return {
    mac: patch.mac ?? current.mac,
    desktop: patch.desktop ?? current.desktop,
    editable,
    terminal,
    commandCenter,
    focusScope,
    overlayOpen: patch.overlayOpen ?? current.overlayOpen,
    hostId: "hostId" in patch && patch.hostId !== undefined ? patch.hostId : current.hostId,
    surfaceId:
      "surfaceId" in patch && patch.surfaceId !== undefined ? patch.surfaceId : current.surfaceId,
  };
}

function contextsEqual(left: ActionScopeContext, right: ActionScopeContext): boolean {
  return (
    left.mac === right.mac &&
    left.desktop === right.desktop &&
    left.editable === right.editable &&
    left.terminal === right.terminal &&
    left.commandCenter === right.commandCenter &&
    left.focusScope === right.focusScope &&
    left.overlayOpen === right.overlayOpen &&
    left.hostId === right.hostId &&
    left.surfaceId === right.surfaceId
  );
}

/**
 * Reactive store holding Paseo's built-in keyboard context and ref-counted
 * named action scopes (for example `"inbox/list1"`).
 */
export function createActionScopeStore(initialContext?: ActionScopeContextPatch): ActionScopeStore {
  const scopeCounts = new Map<string, number>();
  const listeners = new Set<() => void>();

  let context = resolveNextContext(DEFAULT_CONTEXT, initialContext ?? {});
  let activeScopes: ReadonlySet<string> = new Set();
  let snapshot: ActionScopeSnapshot = { context, activeScopes };

  function notify(): void {
    for (const listener of listeners) {
      listener();
    }
  }

  function commitSnapshot(nextContext: ActionScopeContext, nextScopes: ReadonlySet<string>): void {
    context = nextContext;
    activeScopes = nextScopes;
    snapshot = { context, activeScopes };
    notify();
  }

  return {
    activate(scope: string): () => void {
      if (scope.trim().length === 0) {
        throw new Error("Action scope name must be non-empty");
      }
      const prevCount = scopeCounts.get(scope) ?? 0;
      scopeCounts.set(scope, prevCount + 1);
      if (prevCount === 0) {
        commitSnapshot(context, new Set(scopeCounts.keys()));
      }

      let released = false;
      return () => {
        if (released) {
          return;
        }
        released = true;
        const currentCount = scopeCounts.get(scope) ?? 0;
        if (currentCount <= 1) {
          if (scopeCounts.delete(scope)) {
            commitSnapshot(context, new Set(scopeCounts.keys()));
          }
          return;
        }
        scopeCounts.set(scope, currentCount - 1);
      };
    },

    isActive(scope: string): boolean {
      return activeScopes.has(scope);
    },

    getActiveScopes(): ReadonlySet<string> {
      return activeScopes;
    },

    setContext(patch: ActionScopeContextPatch): void {
      const nextContext = resolveNextContext(context, patch);
      if (contextsEqual(context, nextContext)) {
        return;
      }
      commitSnapshot(nextContext, activeScopes);
    },

    getContext(): ActionScopeContext {
      return context;
    },

    getSnapshot(): ActionScopeSnapshot {
      return snapshot;
    },

    evaluate(when: When | undefined): boolean {
      return evaluateWhen(when, snapshot);
    },

    getSpecificity(when: When | undefined): number {
      return getWhenSpecificity(when, snapshot);
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export const actionScopeStore = createActionScopeStore();
