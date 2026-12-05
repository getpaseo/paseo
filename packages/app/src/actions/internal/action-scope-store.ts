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

/**
 * The stack of named action scopes that mounted surfaces activate, such as
 * `"inbox/list"` under `"inbox/popover"`. The innermost active scope wins; no
 * weights or priorities.
 */
export interface ActionScopeStore {
  /** Pushes `scope` as the innermost scope. */
  activate(scope: string): ScopeActivation;
  /** Stable between changes, so it can back `useSyncExternalStore`. */
  getActiveScopes(): ActiveScopes;
  /**
   * How deep `activation` sits in the stack: 1 for the outermost, higher for
   * inner ones, `null` once released.
   */
  depthOf(activation: ScopeActivation): number | null;
  subscribe(listener: () => void): () => void;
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

export function createActionScopeStore(): ActionScopeStore {
  const activations: ScopeActivation[] = [];
  const listeners = new Set<() => void>();
  let activeScopes: ActiveScopes = [];

  function commit(): void {
    const next = orderActiveScopes(activations);
    if (sameScopes(activeScopes, next)) {
      return;
    }
    activeScopes = next;
    for (const listener of listeners) {
      listener();
    }
  }

  return {
    activate(scope) {
      if (scope.trim().length === 0) {
        throw new Error("Action scope name must be non-empty");
      }
      const activation: ScopeActivation = {
        scope,
        release() {
          const index = activations.indexOf(activation);
          if (index === -1) {
            return;
          }
          activations.splice(index, 1);
          commit();
        },
      };
      activations.push(activation);
      commit();
      return activation;
    },

    getActiveScopes() {
      return activeScopes;
    },

    depthOf(activation) {
      const index = activations.indexOf(activation);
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
