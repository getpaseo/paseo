export interface ScopedCounter {
  isActive(): boolean;
  track<Result>(operation: () => Promise<Result>): Promise<Result>;
}

/** Tracks overlapping async operations with an exception-safe refcount. */
export function createScopedCounter(): ScopedCounter {
  let count = 0;

  return {
    isActive() {
      return count > 0;
    },
    async track(operation) {
      count += 1;
      try {
        return await operation();
      } finally {
        count -= 1;
      }
    },
  };
}

export interface HostMutationTracker {
  has(serverId: string): boolean;
  track<Result>(serverIds: readonly string[], operation: () => Promise<Result>): Promise<Result>;
}

/** Tracks overlapping async host-level mutations per serverId with scoped refcounts. */
export function createHostMutationTracker(): HostMutationTracker {
  const counts = new Map<string, number>();

  return {
    has(serverId) {
      return (counts.get(serverId) ?? 0) > 0;
    },
    async track(serverIds, operation) {
      for (const serverId of serverIds) {
        counts.set(serverId, (counts.get(serverId) ?? 0) + 1);
      }
      try {
        return await operation();
      } finally {
        for (const serverId of serverIds) {
          const next = (counts.get(serverId) ?? 1) - 1;
          if (next <= 0) {
            counts.delete(serverId);
          } else {
            counts.set(serverId, next);
          }
        }
      }
    },
  };
}
