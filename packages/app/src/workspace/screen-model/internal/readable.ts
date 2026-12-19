/** State that outlives a render and tells subscribers when it changes. Fits `useSyncExternalStore`. */
export interface Readable<T> {
  getSnapshot(): T;
  subscribe(listener: () => void): () => void;
}
