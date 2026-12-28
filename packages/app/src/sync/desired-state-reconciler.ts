/**
 * Configuration for {@link createDesiredStateReconciler}.
 */
export interface DesiredStateReconcilerOptions<TState, TMeta = void> {
  getObserved: (key: string) => TState | undefined;
  isEqual?: (desired: TState, observed: TState) => boolean;
  getDispatchDelayMs?: (key: string, desired: TState, meta: TMeta | undefined) => number;
  apply: (key: string, target: TState, meta: TMeta | undefined) => Promise<void>;
  applyBatch?: (
    entries: ReadonlyArray<{ key: string; target: TState; meta: TMeta | undefined }>,
  ) => Promise<ReadonlyMap<string, unknown>>;
  shouldHoldOnError?: (error: unknown, key: string) => boolean;
  recoverOnError?: (
    error: unknown,
    key: string,
    target: TState,
    meta: TMeta | undefined,
  ) => Promise<void> | undefined;
  onError?: (key: string, desired: TState, error: unknown, meta: TMeta | undefined) => void;
  onConverged?: (key: string, state: TState, meta: TMeta | undefined) => void;
}

/**
 * Snapshot of an active desired-state overlay entry.
 */
export interface DesiredStateEntry<TState, TMeta = void> {
  readonly desired: TState;
  readonly generation: number;
  readonly phase: "scheduled" | "in_flight";
  readonly inFlightTarget: TState | null;
  readonly meta: TMeta | undefined;
}

/**
 * Coordinates optimistic desired-state transitions with single-flight per key,
 * bounded toggle convergence, grace-window coalescing, and transport-error hold.
 */
export interface DesiredStateReconciler<TState, TMeta = void> {
  setDesired(key: string, desired: TState, options?: { immediate?: boolean; meta?: TMeta }): number;
  setDesiredBatch(
    entries: ReadonlyArray<{ key: string; desired: TState; meta?: TMeta }>,
    options?: { immediate?: boolean },
  ): void;
  onObservedChange(key: string): void;
  clearWhere(predicate: (key: string) => boolean): void;
  getEntry(key: string): DesiredStateEntry<TState, TMeta> | undefined;
  getSnapshot(): ReadonlyMap<string, DesiredStateEntry<TState, TMeta>>;
  flush(predicate?: (key: string) => boolean): void;
  whenSettled(key: string): Promise<void>;
  subscribe(listener: () => void): () => void;
  dispose(): void;
}

interface InternalEntry<TState, TMeta> {
  desired: TState;
  generation: number;
  phase: "scheduled" | "in_flight";
  inFlightTarget: TState | null;
  meta: TMeta | undefined;
  immediate: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  /** True when the last RPC succeeded for `desired` and we are awaiting observed catch-up. */
  awaitingObserved: boolean;
  /** True when the last RPC failed with a transient transport error and awaits reconnect/flush. */
  heldOnError: boolean;
  /** True when an in-flight RPC timed out after desired changed; local observed may lag server state. */
  uncertainObserved: boolean;
  recoveryState: "none" | "recovering" | "ready_retry" | "retried";
}

interface PendingDispatch<TState, TMeta> {
  entry: InternalEntry<TState, TMeta>;
  key: string;
  target: TState;
  generation: number;
  meta: TMeta | undefined;
}

function defaultIsEqual<TState>(desired: TState, observed: TState): boolean {
  return Object.is(desired, observed);
}

function toPublicEntry<TState, TMeta>(
  entry: InternalEntry<TState, TMeta>,
): DesiredStateEntry<TState, TMeta> {
  return {
    desired: entry.desired,
    generation: entry.generation,
    phase: entry.phase,
    inFlightTarget: entry.inFlightTarget,
    meta: entry.meta,
  };
}

/**
 * Creates a pure, single-flight desired-state reconciler.
 */
export function createDesiredStateReconciler<TState, TMeta = void>(
  options: DesiredStateReconcilerOptions<TState, TMeta>,
): DesiredStateReconciler<TState, TMeta> {
  const isEqual = options.isEqual ?? defaultIsEqual;
  const entries = new Map<string, InternalEntry<TState, TMeta>>();
  const settledWaiters = new Map<string, Array<() => void>>();
  const listeners = new Set<() => void>();

  let nextGeneration = 0;
  let disposed = false;
  let batchDepth = 0;
  let notifyPending = false;
  let recoveryFlushScheduled = false;
  let cachedSnapshot: ReadonlyMap<string, DesiredStateEntry<TState, TMeta>> = new Map();
  let snapshotDirty = false;

  function clearTimer(entry: InternalEntry<TState, TMeta>): void {
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  function resolveWaiters(key: string): void {
    const waiters = settledWaiters.get(key);
    if (!waiters) return;
    settledWaiters.delete(key);
    for (const resolve of waiters) {
      resolve();
    }
  }

  function rebuildSnapshot(): ReadonlyMap<string, DesiredStateEntry<TState, TMeta>> {
    if (!snapshotDirty) return cachedSnapshot;
    const next = new Map<string, DesiredStateEntry<TState, TMeta>>();
    for (const [key, entry] of entries) {
      next.set(key, toPublicEntry(entry));
    }
    cachedSnapshot = next;
    snapshotDirty = false;
    return cachedSnapshot;
  }

  function emitChange(): void {
    snapshotDirty = true;
    if (batchDepth > 0) {
      notifyPending = true;
      return;
    }
    notifyPending = false;
    rebuildSnapshot();
    for (const listener of listeners) {
      listener();
    }
  }

  function runWithBatchedNotifications(fn: () => void): void {
    batchDepth += 1;
    try {
      fn();
    } finally {
      batchDepth -= 1;
      if (batchDepth === 0 && notifyPending) {
        emitChange();
      }
    }
  }

  function matchesObserved(key: string, target: TState): boolean {
    const observed = options.getObserved(key);
    return observed !== undefined && isEqual(target, observed);
  }

  function canConvergeFromObserved(key: string, entry: InternalEntry<TState, TMeta>): boolean {
    return !entry.uncertainObserved && matchesObserved(key, entry.desired);
  }

  function convergeEntry(key: string, entry: InternalEntry<TState, TMeta>): void {
    clearTimer(entry);
    entries.delete(key);
    emitChange();
    resolveWaiters(key);
    options.onConverged?.(key, entry.desired, entry.meta);
  }

  function failEntry(key: string, error: unknown, target: TState, meta: TMeta | undefined): void {
    const entry = entries.get(key);
    if (entry) {
      clearTimer(entry);
      entries.delete(key);
    }
    emitChange();
    resolveWaiters(key);
    options.onError?.(key, target, error, meta);
  }

  function scheduleTimer(key: string, entry: InternalEntry<TState, TMeta>, delayMs: number): void {
    clearTimer(entry);
    entry.phase = "scheduled";
    entry.inFlightTarget = null;
    entry.awaitingObserved = false;
    entry.heldOnError = false;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (disposed || entries.get(key) !== entry) return;
      if (canConvergeFromObserved(key, entry)) {
        convergeEntry(key, entry);
        return;
      }
      dispatchSingle({
        entry,
        key,
        target: entry.desired,
        generation: entry.generation,
        meta: entry.meta,
      });
    }, delayMs);
    emitChange();
  }

  function scheduleOrDispatchAfterInFlight(key: string, entry: InternalEntry<TState, TMeta>): void {
    if (canConvergeFromObserved(key, entry)) {
      convergeEntry(key, entry);
      return;
    }
    const delayMs = entry.immediate
      ? 0
      : Math.max(0, options.getDispatchDelayMs?.(key, entry.desired, entry.meta) ?? 0);
    if (delayMs > 0) {
      scheduleTimer(key, entry, delayMs);
      return;
    }
    dispatchSingle({
      entry,
      key,
      target: entry.desired,
      generation: entry.generation,
      meta: entry.meta,
    });
  }

  function settleAttemptSuccess(item: PendingDispatch<TState, TMeta>): void {
    const entry = entries.get(item.key);
    if (disposed || entry !== item.entry) return;

    if (entry.generation === item.generation || isEqual(entry.desired, item.target)) {
      entry.uncertainObserved = false;
      entry.recoveryState = "none";
      if (matchesObserved(item.key, entry.desired)) {
        convergeEntry(item.key, entry);
        return;
      }
      // The RPC succeeded for the current target, so hold the overlay until observed catches up.
      clearTimer(entry);
      entry.phase = "scheduled";
      entry.inFlightTarget = null;
      entry.awaitingObserved = true;
      entry.heldOnError = false;
      emitChange();
      return;
    }

    if (!matchesObserved(item.key, item.target)) {
      entry.uncertainObserved = true;
    }
    scheduleOrDispatchAfterInFlight(item.key, entry);
  }

  function flushRecoveryRetries(): void {
    recoveryFlushScheduled = false;
    if (disposed) return;
    const ready: Array<PendingDispatch<TState, TMeta>> = [];
    runWithBatchedNotifications(() => {
      for (const [key, entry] of Array.from(entries.entries())) {
        if (entry.phase !== "scheduled" || entry.recoveryState !== "ready_retry") continue;
        clearTimer(entry);
        if (canConvergeFromObserved(key, entry)) {
          convergeEntry(key, entry);
          continue;
        }
        entry.recoveryState = "retried";
        ready.push({
          entry,
          key,
          target: entry.desired,
          generation: entry.generation,
          meta: entry.meta,
        });
      }
      if (ready.length === 0) return;
      if (ready.length > 1 && options.applyBatch) {
        dispatchBatch(ready);
        return;
      }
      for (const item of ready) {
        dispatchSingle(item);
      }
    });
  }

  function scheduleRecoveryFlush(): void {
    if (recoveryFlushScheduled) return;
    recoveryFlushScheduled = true;
    queueMicrotask(flushRecoveryRetries);
  }

  function settleAttemptError(item: PendingDispatch<TState, TMeta>, error: unknown): void {
    const entry = entries.get(item.key);
    if (disposed || entry !== item.entry) return;

    const recovery =
      entry.recoveryState === "none" && entry.generation === item.generation
        ? options.recoverOnError?.(error, item.key, item.target, item.meta)
        : undefined;

    if (recovery) {
      clearTimer(entry);
      entry.phase = "scheduled";
      entry.inFlightTarget = null;
      entry.awaitingObserved = false;
      entry.heldOnError = true;
      entry.recoveryState = "recovering";
      emitChange();

      void (async () => {
        await recovery.catch(() => undefined);
        if (disposed || entries.get(item.key) !== entry || entry.generation !== item.generation) {
          return;
        }
        if (entry.phase !== "scheduled" || entry.recoveryState !== "recovering") {
          return;
        }
        if (canConvergeFromObserved(item.key, entry)) {
          convergeEntry(item.key, entry);
          return;
        }
        if (options.shouldHoldOnError?.(error, item.key)) {
          entry.recoveryState = "none";
          return;
        }
        entry.recoveryState = "ready_retry";
        scheduleRecoveryFlush();
      })();
      return;
    }

    if (options.shouldHoldOnError?.(error, item.key)) {
      if (!isEqual(entry.desired, item.target)) {
        entry.uncertainObserved = true;
        entry.recoveryState = "none";
        scheduleOrDispatchAfterInFlight(item.key, entry);
        return;
      }
      if (canConvergeFromObserved(item.key, entry)) {
        convergeEntry(item.key, entry);
        return;
      }
      clearTimer(entry);
      entry.phase = "scheduled";
      entry.inFlightTarget = null;
      entry.awaitingObserved = false;
      entry.heldOnError = true;
      entry.recoveryState = "none";
      emitChange();
      return;
    }

    if (entry.generation === item.generation) {
      failEntry(item.key, error, item.target, item.meta);
      return;
    }

    scheduleOrDispatchAfterInFlight(item.key, entry);
  }

  function markInFlight(item: PendingDispatch<TState, TMeta>): void {
    const entry = entries.get(item.key);
    if (!entry || entry !== item.entry) return;
    clearTimer(entry);
    entry.phase = "in_flight";
    entry.inFlightTarget = item.target;
    entry.awaitingObserved = false;
    entry.heldOnError = false;
  }

  async function runSingleAttempt(item: PendingDispatch<TState, TMeta>): Promise<void> {
    try {
      await options.apply(item.key, item.target, item.meta);
      settleAttemptSuccess(item);
    } catch (error) {
      settleAttemptError(item, error);
    }
  }

  function dispatchSingle(item: PendingDispatch<TState, TMeta>): void {
    markInFlight(item);
    emitChange();
    void runSingleAttempt(item);
  }

  async function runBatchAttempt(
    items: ReadonlyArray<PendingDispatch<TState, TMeta>>,
  ): Promise<void> {
    if (!options.applyBatch || items.length === 0) return;
    try {
      const failedKeys = await options.applyBatch(
        items.map(({ key, target, meta }) => ({ key, target, meta })),
      );
      runWithBatchedNotifications(() => {
        for (const item of items) {
          if (failedKeys.has(item.key)) {
            settleAttemptError(item, failedKeys.get(item.key));
          } else {
            settleAttemptSuccess(item);
          }
        }
      });
    } catch (error) {
      runWithBatchedNotifications(() => {
        for (const item of items) {
          settleAttemptError(item, error);
        }
      });
    }
  }

  function dispatchBatch(items: ReadonlyArray<PendingDispatch<TState, TMeta>>): void {
    if (!options.applyBatch || items.length === 0) return;
    for (const item of items) {
      markInFlight(item);
    }
    emitChange();
    void runBatchAttempt(items);
  }

  function applyEntryUpdate(
    key: string,
    desired: TState,
    meta: TMeta | undefined,
    immediate: boolean,
  ): { generation: number; dispatch: PendingDispatch<TState, TMeta> | null } {
    const generation = ++nextGeneration;
    const existing = entries.get(key);

    if (existing?.phase === "in_flight") {
      existing.desired = desired;
      existing.generation = generation;
      existing.meta = meta;
      existing.immediate = immediate;
      existing.awaitingObserved = false;
      existing.heldOnError = false;
      existing.recoveryState = "none";
      emitChange();
      return { generation, dispatch: null };
    }

    const uncertainObserved = Boolean(
      existing?.uncertainObserved ||
      (existing?.awaitingObserved && !isEqual(desired, existing.desired)),
    );

    if (!uncertainObserved && matchesObserved(key, desired)) {
      if (existing) {
        existing.desired = desired;
        existing.generation = generation;
        existing.meta = meta;
        existing.immediate = immediate;
        convergeEntry(key, existing);
      }
      return { generation, dispatch: null };
    }

    const entry: InternalEntry<TState, TMeta> = existing ?? {
      desired,
      generation,
      phase: "scheduled",
      inFlightTarget: null,
      meta,
      immediate,
      timer: null,
      awaitingObserved: false,
      heldOnError: false,
      uncertainObserved: false,
      recoveryState: "none",
    };
    clearTimer(entry);
    entry.desired = desired;
    entry.generation = generation;
    entry.meta = meta;
    entry.immediate = immediate;
    entry.phase = "scheduled";
    entry.inFlightTarget = null;
    entry.awaitingObserved = false;
    entry.heldOnError = false;
    entry.uncertainObserved = uncertainObserved;
    entry.recoveryState = "none";
    entries.set(key, entry);

    const delayMs = immediate
      ? 0
      : Math.max(0, options.getDispatchDelayMs?.(key, desired, meta) ?? 0);
    if (delayMs > 0) {
      scheduleTimer(key, entry, delayMs);
      return { generation, dispatch: null };
    }

    return {
      generation,
      dispatch: { entry, key, target: desired, generation, meta },
    };
  }

  return {
    setDesired(key, desired, setOptions) {
      if (disposed) return 0;
      const result = applyEntryUpdate(
        key,
        desired,
        setOptions?.meta,
        setOptions?.immediate === true,
      );
      if (result.dispatch) {
        dispatchSingle(result.dispatch);
      }
      return result.generation;
    },

    setDesiredBatch(batchEntries, batchOptions) {
      if (disposed || batchEntries.length === 0) return;
      // Deduplicate keeping the latest desired state per key.
      const deduped = new Map<string, { key: string; desired: TState; meta?: TMeta }>();
      for (const item of batchEntries) {
        deduped.set(item.key, item);
      }

      const immediateItems: Array<PendingDispatch<TState, TMeta>> = [];
      runWithBatchedNotifications(() => {
        for (const item of deduped.values()) {
          const updated = applyEntryUpdate(
            item.key,
            item.desired,
            item.meta,
            batchOptions?.immediate === true,
          );
          if (updated.dispatch) {
            immediateItems.push(updated.dispatch);
          }
        }
        if (immediateItems.length === 0) return;
        if (options.applyBatch) {
          dispatchBatch(immediateItems);
          return;
        }
        for (const item of immediateItems) {
          dispatchSingle(item);
        }
      });
    },

    onObservedChange(key) {
      if (disposed) return;
      const entry = entries.get(key);
      if (!entry || entry.phase === "in_flight") return;
      if (canConvergeFromObserved(key, entry)) {
        convergeEntry(key, entry);
      }
    },

    clearWhere(predicate) {
      if (disposed) return;
      let removedAny = false;
      const removedKeys: string[] = [];
      for (const [key, entry] of Array.from(entries.entries())) {
        if (!predicate(key)) continue;
        clearTimer(entry);
        entries.delete(key);
        removedKeys.push(key);
        removedAny = true;
      }
      if (!removedAny) return;
      emitChange();
      for (const key of removedKeys) {
        resolveWaiters(key);
      }
    },

    getEntry(key) {
      const entry = entries.get(key);
      return entry ? toPublicEntry(entry) : undefined;
    },

    getSnapshot() {
      return rebuildSnapshot();
    },

    flush(predicate) {
      if (disposed) return;
      const ready: Array<PendingDispatch<TState, TMeta>> = [];
      runWithBatchedNotifications(() => {
        for (const [key, entry] of Array.from(entries.entries())) {
          if (predicate && !predicate(key)) continue;
          if (entry.phase !== "scheduled" || entry.awaitingObserved) continue;
          clearTimer(entry);
          entry.recoveryState = "none";
          if (canConvergeFromObserved(key, entry)) {
            convergeEntry(key, entry);
            continue;
          }
          ready.push({
            entry,
            key,
            target: entry.desired,
            generation: entry.generation,
            meta: entry.meta,
          });
        }
        if (ready.length === 0) return;
        if (ready.length > 1 && options.applyBatch) {
          dispatchBatch(ready);
          return;
        }
        for (const item of ready) {
          dispatchSingle(item);
        }
      });
    },

    whenSettled(key) {
      if (disposed || !entries.has(key)) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        const list = settledWaiters.get(key) ?? [];
        list.push(resolve);
        settledWaiters.set(key, list);
      });
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      for (const entry of entries.values()) {
        clearTimer(entry);
      }
      const keys = Array.from(entries.keys());
      entries.clear();
      cachedSnapshot = new Map();
      snapshotDirty = false;
      for (const key of keys) {
        resolveWaiters(key);
      }
      for (const key of Array.from(settledWaiters.keys())) {
        resolveWaiters(key);
      }
      listeners.clear();
    },
  };
}
