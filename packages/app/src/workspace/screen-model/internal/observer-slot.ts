/**
 * The one observation a model works from: the latest screen to observe. A screen's release only
 * clears the slot while that screen is still the observer, so a newer screen's observation
 * survives the older screen unmounting.
 */
export interface ObserverSlot<T> {
  /** The latest observation, or null when no screen observes. */
  current(): T | null;
  /** Makes `observation` the current one. Returns the release for that observation. */
  observe(observation: T): () => void;
  clear(): void;
}

export function createObserverSlot<T>(): ObserverSlot<T> {
  let registration: { observation: T } | null = null;
  return {
    current: () => registration?.observation ?? null,
    observe(observation) {
      const own = { observation };
      registration = own;
      return () => {
        if (registration === own) {
          registration = null;
        }
      };
    },
    clear() {
      registration = null;
    },
  };
}
