import type { SyncResponseMeta, SyncUpdatePayload } from "@getpaseo/protocol/sync/descriptor";

/**
 * Folds a resource's wire shapes into the state callers read. Every method returns a new state, or
 * the same state when nothing changed, and never mutates its input.
 */
export interface SyncReducer<TSnapshot, TDelta, TLive, TState> {
  applySnapshot(snapshot: TSnapshot, meta: SyncResponseMeta): TState;
  applyDelta(state: TState, delta: TDelta, meta: SyncResponseMeta): TState;
  applyLive(state: TState, event: TLive, frame: SyncUpdatePayload<TLive>): TState;
  /** Prepends a `before` page. Resources without backward paging omit it. */
  applyOlderPage?(state: TState, page: TSnapshot, meta: SyncResponseMeta): TState;
  /**
   * Encodes state back into a wire snapshot so persistence stores plain JSON instead of runtime
   * structures. When present, `SyncedStoreRegistry` persists its output and restores via
   * `applySnapshot`.
   */
  toSnapshot?(state: TState): TSnapshot;
}
