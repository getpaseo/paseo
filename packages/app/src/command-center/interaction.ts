import {
  moveActiveResultId,
  preserveActiveResultId,
  type CommandCenterListProjection,
  type CommandCenterResult,
} from "./results";

interface Snapshot {
  query: string;
  /** The query whose rows are currently painted on screen; trails `query` during deferred renders. */
  projectedQuery: string;
  activeId: string | null;
  /** True only after real pointer motion since the last open, query edit, arrow key, or scope change. */
  pointerHoverEnabled: boolean;
}

interface ResultsInput {
  open: boolean;
  /** Identifies the current view (e.g. "tab:all", "sublist:files", "sublist:models"). */
  scopeKey: string;
  /** True when stale rows from the previous query remain shown while the next query loads. */
  deferSelectionWhileLoading: boolean;
  /**
   * True only while primary synchronous items (such as initial workspace hydration) are still
   * arriving and may legitimately prepend above row 0. False for secondary async sources (like
   * archived workspaces), so once a visible match is selected it stays locked against late arrivals.
   */
  followWhileLoading?: boolean;
  query: string;
  projection: CommandCenterListProjection;
  /** A source of this query's and view's results is still loading. */
  loading: boolean;
  /** Runs a queued confirmation once a deferred async query finishes loading. */
  onConfirm?(result: CommandCenterResult): void;
}

/**
 * Owns Command Center query, active selection, viewport reveals, Enter confirmation during async
 * search, and pointer-hover gating.
 *
 * Selection locks onto a visible row as soon as one is shown (unless `followWhileLoading` says the
 * primary list itself is still hydrating), so late secondary results or background status updates
 * never yank `activeId` out from under Enter. In deferred async views (such as `Search files`),
 * pressing Enter while the current query is still loading queues confirmation until that exact
 * query settles, unless cancelled by further typing, arrow keys, scope change, or close.
 */
export function createCommandCenterInteraction(scrollToOffset: (offset: number) => void) {
  let snapshot: Snapshot = {
    query: "",
    projectedQuery: "",
    activeId: null,
    pointerHoverEnabled: false,
  };
  const listeners = new Set<() => void>();
  let open = false;
  let scopeKey = "";
  let deferSelectionWhileLoading = false;
  let projection: CommandCenterListProjection | null = null;
  let projectionQuery: string | null = null;
  let lastInput: ResultsInput | null = null;
  let loading = false;
  let revealPending = false;
  let followingFirst = true;
  let confirmPending = false;
  let pendingMoves: Array<"next" | "previous"> = [];
  let offset = 0;
  let visibleLength = 0;

  function isProjectionCurrent(): boolean {
    return projection !== null && projectionQuery === snapshot.query;
  }

  function publish(next: Snapshot) {
    if (
      next.query === snapshot.query &&
      next.projectedQuery === snapshot.projectedQuery &&
      next.activeId === snapshot.activeId &&
      next.pointerHoverEnabled === snapshot.pointerHoverEnabled
    ) {
      return;
    }
    snapshot = next;
    for (const listener of listeners) listener();
  }

  function reveal() {
    if (!open || !revealPending || !isProjectionCurrent() || !projection || visibleLength <= 0) {
      return;
    }
    // Scoped async lists (such as file search) keep previous entries while the next query loads.
    if (deferSelectionWhileLoading && loading) return;
    if (!snapshot.activeId) {
      if (!loading) revealPending = false;
      return;
    }
    const index = projection.rowIndexByResultId.get(snapshot.activeId);
    if (index === undefined) return;
    const top = projection.offsets[index];
    const bottom = top + projection.rows[index].height;
    revealPending = false;
    let nextOffset = offset;
    if (top < offset) nextOffset = top;
    if (bottom > offset + visibleLength) nextOffset = bottom - visibleLength;
    nextOffset = Math.max(0, nextOffset);
    if (nextOffset === offset) return;
    offset = nextOffset;
    scrollToOffset(nextOffset);
  }

  function resetClosed() {
    projection = null;
    projectionQuery = null;
    lastInput = null;
    revealPending = false;
    confirmPending = false;
    pendingMoves = [];
    offset = 0;
    visibleLength = 0;
    publish({ query: "", projectedQuery: "", activeId: null, pointerHoverEnabled: false });
  }

  function settleProjection(input: ResultsInput, resetPointerHover = false) {
    if (!projection || (deferSelectionWhileLoading && loading)) return;
    let nextActiveId = followingFirst
      ? (projection.selectableResults[0]?.id ?? null)
      : preserveActiveResultId(snapshot.activeId, projection.selectableResults);
    if (pendingMoves.length > 0) {
      const queuedMoves = pendingMoves.splice(0);
      if (projection.selectableResults.length > 0) {
        for (const direction of queuedMoves) {
          nextActiveId = moveActiveResultId(nextActiveId, projection.selectableResults, direction);
        }
        followingFirst = false;
        revealPending = true;
      }
    }
    publish({
      ...snapshot,
      projectedQuery: input.query,
      activeId: nextActiveId,
      pointerHoverEnabled: resetPointerHover ? false : snapshot.pointerHoverEnabled,
    });
    if (!loading || (nextActiveId !== null && !input.followWhileLoading)) {
      followingFirst = false;
    }
    if (confirmPending && (!deferSelectionWhileLoading || !loading)) {
      confirmPending = false;
      const selected = projection.selectableResults.find((result) => result.id === nextActiveId);
      if (selected) input.onConfirm?.(selected);
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    update(input: ResultsInput) {
      const scopeChanged = open && input.open && scopeKey !== input.scopeKey;
      const resetSelection = input.open && (!open || scopeChanged);
      open = input.open;
      scopeKey = input.scopeKey;
      deferSelectionWhileLoading = input.deferSelectionWhileLoading;
      if (!open) {
        resetClosed();
        return;
      }
      if (resetSelection) {
        projection = null;
        projectionQuery = null;
        lastInput = null;
        revealPending = true;
        followingFirst = true;
        confirmPending = false;
        pendingMoves = [];
      }
      // A different tab or sub-list is a different list: start at its top, section label included.
      if (scopeChanged && offset !== 0) {
        offset = 0;
        scrollToOffset(0);
      }
      // A query command invalidates the old projection until React supplies its new results.
      if (input.query !== snapshot.query) {
        if (resetSelection) {
          publish({
            ...snapshot,
            projectedQuery: input.query,
            activeId: null,
            pointerHoverEnabled: false,
          });
        }
        return;
      }
      projection = input.projection;
      projectionQuery = input.query;
      lastInput = input;
      loading = input.loading;
      if (resetSelection && deferSelectionWhileLoading && loading) {
        publish({
          ...snapshot,
          projectedQuery: "",
          activeId: null,
          pointerHoverEnabled: false,
        });
        return;
      }
      settleProjection(input, resetSelection);
      reveal();
    },
    setQuery(query: string) {
      const previousQuery = snapshot.query;
      revealPending = true;
      followingFirst = true;
      confirmPending = false;
      pendingMoves = [];
      publish({
        ...snapshot,
        query,
        // Keep the previous active highlight on the still-mounted rows until the deferred
        // projection commits, unless stale async rows are waiting for a host search.
        activeId: deferSelectionWhileLoading ? null : snapshot.activeId,
        pointerHoverEnabled: false,
      });
      // When the query reverts before a deferred transition commits, the last committed projection
      // already matches `query` and React's deferred value will not re-fire `update`.
      if (
        previousQuery !== query &&
        !deferSelectionWhileLoading &&
        isProjectionCurrent() &&
        lastInput
      ) {
        settleProjection({ ...lastInput, query });
        reveal();
      }
    },
    move(direction: "next" | "previous"): boolean {
      if (!open) return false;
      const cancelledPendingConfirm = confirmPending;
      confirmPending = false;
      if (!isProjectionCurrent() && !deferSelectionWhileLoading) {
        pendingMoves.push(direction);
        return true;
      }
      if (
        !isProjectionCurrent() ||
        !projection ||
        (deferSelectionWhileLoading && loading) ||
        projection.selectableResults.length === 0
      ) {
        return cancelledPendingConfirm;
      }
      followingFirst = false;
      publish({
        ...snapshot,
        activeId: moveActiveResultId(snapshot.activeId, projection.selectableResults, direction),
        pointerHoverEnabled: false,
      });
      revealPending = true;
      reveal();
      return true;
    },
    confirm(onConfirm: (result: CommandCenterResult) => void): boolean {
      if (!open) return false;
      if (!isProjectionCurrent() || !projection || (deferSelectionWhileLoading && loading)) {
        confirmPending = true;
        return true;
      }
      const selected = projection.selectableResults.find(
        (result) => result.id === snapshot.activeId,
      );
      if (!selected) return false;
      confirmPending = false;
      onConfirm(selected);
      return true;
    },
    cancelConfirm() {
      confirmPending = false;
      pendingMoves = [];
    },
    pointerMoved() {
      if (!open || snapshot.pointerHoverEnabled) return;
      publish({ ...snapshot, pointerHoverEnabled: true });
    },
    layout(height: number) {
      visibleLength = height;
      reveal();
    },
    scrolled(nextOffset: number) {
      offset = nextOffset;
    },
    beginManualScroll() {
      revealPending = false;
    },
  };
}

export type CommandCenterInteraction = ReturnType<typeof createCommandCenterInteraction>;
