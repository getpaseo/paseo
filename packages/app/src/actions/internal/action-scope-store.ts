/** Active named scopes, outermost first. The last entry is the innermost scope. */
export type ActiveScopes = readonly string[];

/**
 * One mounted surface's activation of a named scope. Two panes showing the
 * same panel activate the same name separately, and a handler bound to one
 * activation never runs for the other.
 */
export interface ScopeActivation {
  readonly scope: string;
  /** Idempotent. A released activation stays inactive; activate again for a new one. */
  release(): void;
}

export interface ScopeActivationOptions {
  /** The activation of the surface this one is mounted in. */
  parent?: ScopeActivation | null;
  /**
   * An overlay, such as a dialog, menu or the Command Center. While it is the
   * latest open overlay, it hides every scope that is not mounted inside it.
   */
  covers?: boolean;
}

/**
 * The stack of named action scopes that mounted surfaces activate, such as
 * `"inbox/list"` under `"inbox/popover"`. The innermost active scope wins; no
 * weights or priorities. The latest open overlay hides the scopes beneath it.
 */
export interface ActionScopeStore {
  /** Pushes `scope` as the innermost scope. */
  activate(scope: string, options?: ScopeActivationOptions): ScopeActivation;
  /** Stable between changes, so it can back `useSyncExternalStore`. */
  getActiveScopes(): ActiveScopes;
  /**
   * How deep `activation` sits in the stack: 1 for the outermost, higher for
   * inner ones, `null` once released or while an overlay hides it.
   */
  depthOf(activation: ScopeActivation): number | null;
  subscribe(listener: () => void): () => void;
}

interface ActivationEntry {
  readonly activation: ScopeActivation;
  readonly parent: ScopeActivation | null;
  readonly covers: boolean;
}

function sameScopes(left: ActiveScopes, right: ActiveScopes): boolean {
  return left.length === right.length && left.every((scope, index) => scope === right[index]);
}

/**
 * A name activated more than once stays active until every activation is
 * released, and sits at the position of its innermost activation.
 */
function orderActiveScopes(activations: readonly ScopeActivation[]): ActiveScopes {
  const innermostIndex = new Map<string, number>();
  for (const [index, { scope }] of activations.entries()) {
    innermostIndex.set(scope, index);
  }
  return [...innermostIndex.entries()]
    .sort(([, left], [, right]) => left - right)
    .map(([scope]) => scope);
}

/** The activations no overlay hides: all of them, or the latest overlay and what it holds. */
function visibleActivations(entries: readonly ActivationEntry[]): ScopeActivation[] {
  const top = entries.findLast((entry) => entry.covers);
  if (!top) {
    return entries.map((entry) => entry.activation);
  }
  const byActivation = new Map(entries.map((entry) => [entry.activation, entry]));
  const isInsideTop = (entry: ActivationEntry): boolean => {
    let current: ActivationEntry | undefined = entry;
    while (current) {
      if (current === top) return true;
      current = current.parent ? byActivation.get(current.parent) : undefined;
    }
    return false;
  };
  return entries.filter(isInsideTop).map((entry) => entry.activation);
}

export function createActionScopeStore(): ActionScopeStore {
  const entries: ActivationEntry[] = [];
  const listeners = new Set<() => void>();
  let visible: ScopeActivation[] = [];
  let activeScopes: ActiveScopes = [];

  function commit(): void {
    visible = visibleActivations(entries);
    const next = orderActiveScopes(visible);
    if (sameScopes(activeScopes, next)) {
      return;
    }
    activeScopes = next;
    for (const listener of listeners) {
      listener();
    }
  }

  return {
    activate(scope, options = {}) {
      if (scope.trim().length === 0) {
        throw new Error("Action scope name must be non-empty");
      }
      const activation: ScopeActivation = {
        scope,
        release() {
          const index = entries.findIndex((entry) => entry.activation === activation);
          if (index === -1) {
            return;
          }
          entries.splice(index, 1);
          commit();
        },
      };
      entries.push({
        activation,
        parent: options.parent ?? null,
        covers: options.covers ?? false,
      });
      commit();
      return activation;
    },

    getActiveScopes() {
      return activeScopes;
    },

    depthOf(activation) {
      const index = visible.indexOf(activation);
      return index === -1 ? null : index + 1;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
