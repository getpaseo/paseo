/** One thing a search found. The same thing found twice has the same key. */
export interface SearchHit<T> {
  key: string;
  value: T;
}

export type SearchBatches<T> = AsyncIterable<readonly SearchHit<T>[]>;

export interface SearchAnswer<T> {
  /** What the source holds in memory, ranked. Returned in the caller's tick. May be empty. */
  now: readonly SearchHit<T>[];
  /** What it finds elsewhere, one batch per reply. Nothing is sent until the session iterates. */
  later?: SearchBatches<T>;
  /**
   * Further pages of the same answer. The session pulls one batch per `loadMore()`. After a page
   * fails, the next `loadMore()` iterates it afresh, which resumes at the page that failed.
   */
  older?: SearchBatches<T>;
}

export interface SearchSource<TScope, T> {
  readonly id: string;
  search(query: string, scope: TScope, signal: AbortSignal): SearchAnswer<T>;
  /**
   * Whether a late row placed under the previous query still belongs under this one. Asked only
   * for a typed query: nothing typed carries no row over.
   */
  stillMatches(query: string, scope: TScope, hit: SearchHit<T>): boolean;
  /** Keys that stopped qualifying while a list is open. */
  onGone?(listener: (key: string) => void): () => void;
  /**
   * The source would answer the open ask differently, as when one of its hosts comes online. The
   * session asks it again: every placed row stays, and only what is new lands below them.
   */
  onChanged?(listener: () => void): () => void;
}

export interface PlacedRow<T> {
  readonly key: string;
  /** The object the source returned. Never replaced while the row is placed. */
  readonly value: T;
  readonly source: string;
  /** `now`: placed with the keystroke. `later`: appended after it. */
  readonly placed: "now" | "later";
}

export interface SearchError {
  readonly source: string;
  readonly message: string;
}

export interface SearchSnapshot<T> {
  readonly query: string;
  readonly rows: readonly PlacedRow<T>[];
  /** A source has not finished. Empty `rows` is not "no matches" until this is false. */
  readonly pending: boolean;
  /**
   * Every source has answered this query once. Asking it again because a source changed keeps
   * it true, so a list that landed stays on screen while it is asked again.
   */
  readonly landed: boolean;
  /** `loadMore()` would ask a source for an older page. */
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  /** Sources that failed for this query. Their later rows are missing. */
  readonly errors: readonly SearchError[];
}

export interface SearchSession<TScope, T> {
  /** The same object until something changes. */
  getSnapshot(): SearchSnapshot<T>;
  subscribe(listener: () => void): () => void;
  /** Synchronous: on return the snapshot holds every source's `now` rows for this query. */
  ask(query: string, scope: TScope): void;
  /** Pages older rows from the first of `from` that has more; every source by default. */
  loadMore(from?: readonly string[]): void;
  close(): void;
}

export { createSearchSession } from "./internal/session";
