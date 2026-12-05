/** Active named scopes, outermost first. The last entry is the innermost scope. */
export type ActiveScopes = readonly string[];

/**
 * The stack of named action scopes that mounted surfaces activate, such as
 * `"inbox/list"` under `"inbox/popover"`. The innermost active scope wins; no
 * weights or priorities.
 */
export interface ActionScopeStore {
  /** Pushes `scope` as the innermost scope. The returned release is idempotent. */
  activate(scope: string): () => void;
  /** Stable between changes, so it can back `useSyncExternalStore`. */
  getActiveScopes(): ActiveScopes;
  subscribe(listener: () => void): () => void;
}

function sameScopes(left: ActiveScopes, right: ActiveScopes): boolean {
  return left.length === right.length && left.every((scope, index) => scope === right[index]);
}

/**
 * A scope activated more than once stays active until every activation is
 * released, and sits at the position of its innermost activation.
 */
function orderActiveScopes(activations: readonly { scope: string }[]): ActiveScopes {
  const innermostIndex = new Map<string, number>();
  for (const [index, { scope }] of activations.entries()) {
    innermostIndex.set(scope, index);
  }
  return [...innermostIndex.entries()]
    .sort(([, left], [, right]) => left - right)
    .map(([scope]) => scope);
}

export function createActionScopeStore(): ActionScopeStore {
  const activations: Array<{ scope: string }> = [];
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
      const activation = { scope };
      activations.push(activation);
      commit();
      return () => {
        const index = activations.indexOf(activation);
        if (index === -1) {
          return;
        }
        activations.splice(index, 1);
        commit();
      };
    },

    getActiveScopes() {
      return activeScopes;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
