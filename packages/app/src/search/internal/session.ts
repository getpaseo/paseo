import type {
  PlacedRow,
  SearchBatches,
  SearchError,
  SearchHit,
  SearchSession,
  SearchSnapshot,
  SearchSource,
} from "../index";

const DEFAULT_DEBOUNCE_MS = 200;

type StreamState = "waiting" | "running" | "ended";

/** One source's `later` or `older` stream within one ask. */
interface Stream<T> {
  state: StreamState;
  /** Batches that arrived before every earlier source's stream ended. */
  held: (readonly SearchHit<T>[])[];
}

interface SourceRun<T> {
  source: SearchSource<unknown, T>;
  later: SearchBatches<T> | undefined;
  laterStream: Stream<T>;
  olderPages: SearchBatches<T> | undefined;
  older: AsyncIterator<readonly SearchHit<T>[]> | undefined;
  olderEnded: boolean;
  /** The older page that failed last. The next `loadMore()` asks for it again. */
  olderError: SearchError | null;
}

/** Everything that belongs to one `ask`. A newer ask replaces it whole. */
interface Ask<T> {
  query: string;
  abort: AbortController;
  runs: SourceRun<T>[];
  /** Keys a source reported gone during this ask. They are not placed again. */
  gone: Set<string>;
  debounce: ReturnType<typeof setTimeout> | null;
  pulling: boolean;
  /** `loadMore()` was called while `later` streams were still running: the sources it named. */
  pullWhenSettled: Paged | null;
}

/** The sources a `loadMore()` pages. */
interface Paged {
  from?: readonly string[];
}

function pages(run: { source: { id: string } }, paged: Paged): boolean {
  return !paged.from || paged.from.includes(run.source.id);
}

const EMPTY_SNAPSHOT: SearchSnapshot<never> = {
  query: "",
  rows: [],
  pending: false,
  landed: false,
  hasMore: false,
  loadingMore: false,
  errors: [],
};

export function createSearchSession<TScope, T>(options: {
  /** Display order: `now` rows are laid out in it, `later` and `older` are released in it. */
  sources: readonly SearchSource<TScope, T>[];
  /** Delay before `later` is iterated after a changed, non-empty query. Default 200. */
  debounceMs?: number;
}): SearchSession<TScope, T> {
  const sources = options.sources as readonly SearchSource<unknown, T>[];
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const listeners = new Set<() => void>();
  let snapshot: SearchSnapshot<T> = EMPTY_SNAPSHOT;
  let rows: PlacedRow<T>[] = [];
  let errors: SearchError[] = [];
  let current: Ask<T> | null = null;
  let asked = false;
  /** Every source answered the open query once. */
  let landed = false;
  let closed = false;

  /** The open ask's input, so a source that changes can be asked it again. */
  let lastAsk: { query: string; scope: TScope } | null = null;

  const stopWatching = sources.flatMap((source) => [
    source.onGone?.(removeGone) ?? (() => {}),
    source.onChanged?.(askAgain) ?? (() => {}),
  ]);

  function publish() {
    const ask = current;
    const pending = ask ? ask.runs.some((run) => run.laterStream.state !== "ended") : false;
    landed ||= ask !== null && !pending;
    snapshot = {
      query: ask?.query ?? "",
      rows,
      pending,
      landed,
      hasMore: ask ? ask.runs.some((run) => run.older && !run.olderEnded) : false,
      loadingMore: ask?.pulling ?? false,
      errors,
    };
    for (const listener of listeners) listener();
  }

  /** Asks the open query again. Every placed row stays; only what is new lands below them. */
  function askAgain() {
    if (lastAsk) startAsk(lastAsk.query, lastAsk.scope, "keep placed rows");
  }

  function removeGone(key: string) {
    if (closed || !current) return;
    current.gone.add(key);
    const next = rows.filter((row) => row.key !== key);
    if (next.length === rows.length) return;
    rows = next;
    publish();
  }

  function place(run: SourceRun<T>, batch: readonly SearchHit<T>[], ask: Ask<T>): boolean {
    const placed = new Set(rows.map((row) => row.key));
    const added: PlacedRow<T>[] = [];
    for (const hit of batch) {
      if (placed.has(hit.key) || ask.gone.has(hit.key)) continue;
      placed.add(hit.key);
      added.push({ key: hit.key, value: hit.value, source: run.source.id, placed: "later" });
    }
    if (added.length === 0) return false;
    rows = [...rows, ...added];
    return true;
  }

  function fail(run: SourceRun<T>, error: unknown): SearchError {
    const message = error instanceof Error ? error.message : String(error);
    const failure = { source: run.source.id, message };
    errors = [...errors, failure];
    return failure;
  }

  function clearOlderError(run: SourceRun<T>) {
    if (!run.olderError) return;
    const cleared = run.olderError;
    errors = errors.filter((error) => error !== cleared);
    run.olderError = null;
  }

  /** Places held `later` batches of every source whose turn has come. */
  function releaseLater(ask: Ask<T>) {
    for (const run of ask.runs) {
      const stream = run.laterStream;
      for (const batch of stream.held.splice(0)) place(run, batch, ask);
      if (stream.state !== "ended") return;
    }
  }

  function isReleased(ask: Ask<T>, run: SourceRun<T>): boolean {
    for (const earlier of ask.runs) {
      if (earlier === run) return true;
      if (earlier.laterStream.state !== "ended") return false;
    }
    return true;
  }

  async function iterateLater(ask: Ask<T>, run: SourceRun<T>, later: SearchBatches<T>) {
    run.laterStream.state = "running";
    try {
      for await (const batch of later) {
        if (ask !== current) return;
        if (isReleased(ask, run)) {
          if (place(run, batch, ask)) publish();
        } else {
          run.laterStream.held.push(batch);
        }
      }
    } catch (error) {
      if (ask !== current) return;
      fail(run, error);
    }
    if (ask !== current) return;
    run.laterStream.state = "ended";
    releaseLater(ask);
    const paged = ask.pullWhenSettled;
    if (paged && !ask.runs.some((each) => each.laterStream.state !== "ended")) {
      ask.pullWhenSettled = null;
      void pullOlder(ask, paged);
    }
    publish();
  }

  function startLater(ask: Ask<T>) {
    ask.debounce = null;
    for (const run of ask.runs) {
      if (run.later) void iterateLater(ask, run, run.later);
    }
  }

  /** Pulls one batch from the first paged source whose `older` has not ended. */
  async function pullOlder(ask: Ask<T>, paged: Paged) {
    ask.pulling = true;
    publish();
    for (const run of ask.runs) {
      if (!run.older || run.olderEnded || !pages(run, paged)) continue;
      try {
        const next = await run.older.next();
        if (ask !== current) return;
        if (next.done) {
          run.olderEnded = true;
          continue;
        }
        place(run, next.value, ask);
        clearOlderError(run);
      } catch (error) {
        if (ask !== current) return;
        // The failed page stays next: a fresh iterator resumes at it on the next `loadMore()`.
        clearOlderError(run);
        run.olderError = fail(run, error);
        run.older = run.olderPages?.[Symbol.asyncIterator]();
      }
      break;
    }
    ask.pulling = false;
    publish();
  }

  /** Nothing typed lists each source afresh, so it carries nothing over. */
  function carriedRows(query: string, scope: unknown, nowKeys: ReadonlySet<string>) {
    if (!query.trim()) return [];
    const bySource = new Map(sources.map((source) => [source.id, source]));
    return rows.filter((row) => {
      if (row.placed !== "later" || nowKeys.has(row.key)) return false;
      const source = bySource.get(row.source);
      return source?.stillMatches(query, scope, row) ?? false;
    });
  }

  function cancel(ask: Ask<T>) {
    ask.abort.abort();
    if (ask.debounce) clearTimeout(ask.debounce);
    for (const run of ask.runs) void run.older?.return?.();
  }

  function startAsk(
    query: string,
    scope: TScope,
    placement: "carry still matching" | "keep placed rows",
  ) {
    if (closed) return;
    lastAsk = { query, scope };
    const previous = current;
    if (previous) cancel(previous);
    const abort = new AbortController();
    const next: Ask<T> = {
      query,
      abort,
      runs: [],
      gone: new Set(),
      debounce: null,
      pulling: false,
      pullWhenSettled: null,
    };
    const nowRows: PlacedRow<T>[] = [];
    const nowKeys = new Set<string>();
    for (const source of sources) {
      const answer = source.search(query, scope, abort.signal);
      for (const hit of answer.now) {
        if (nowKeys.has(hit.key)) continue;
        nowKeys.add(hit.key);
        nowRows.push({ key: hit.key, value: hit.value, source: source.id, placed: "now" });
      }
      next.runs.push({
        source,
        later: answer.later,
        laterStream: { state: answer.later ? "waiting" : "ended", held: [] },
        olderPages: answer.older,
        older: answer.older?.[Symbol.asyncIterator](),
        olderEnded: false,
        olderError: null,
      });
    }
    if (placement === "carry still matching") landed = false;
    if (placement === "keep placed rows") {
      const placed = new Set(rows.map((row) => row.key));
      rows = [...rows, ...nowRows.filter((row) => !placed.has(row.key))];
    } else {
      rows = [...nowRows, ...carriedRows(query, scope, nowKeys)];
    }
    errors = [];
    current = next;

    const debounced = asked && query.trim() !== "" && query !== previous?.query;
    asked = true;
    if (next.runs.some((run) => run.later)) {
      if (debounced) next.debounce = setTimeout(() => startLater(next), debounceMs);
      else startLater(next);
    }
    publish();
  }

  return {
    getSnapshot: () => snapshot,

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    ask(query, scope) {
      startAsk(query, scope, "carry still matching");
    },

    loadMore(from) {
      const ask = current;
      if (closed || !ask || ask.pulling) return;
      const paged: Paged = { from };
      if (!ask.runs.some((run) => run.older && !run.olderEnded && pages(run, paged))) return;
      if (ask.runs.some((run) => run.laterStream.state !== "ended")) {
        ask.pullWhenSettled = paged;
        return;
      }
      void pullOlder(ask, paged);
    },

    close() {
      if (closed) return;
      closed = true;
      if (current) cancel(current);
      for (const stop of stopWatching) stop();
      listeners.clear();
    },
  };
}
