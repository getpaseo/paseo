/** State that outlives a render and tells subscribers when it changes. Fits `useSyncExternalStore`. */
export interface Readable<T> {
  getSnapshot(): T;
  subscribe(listener: () => void): () => void;
}

/** The listeners of a `Readable`. `notify` delivers to a copy, so a listener may unsubscribe while it runs. */
export interface Subscribers {
  subscribe(listener: () => void): () => void;
  notify(): void;
}

export function createSubscribers(): Subscribers {
  const listeners = new Set<() => void>();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    notify() {
      for (const listener of Array.from(listeners)) {
        listener();
      }
    },
  };
}
