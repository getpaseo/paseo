import type { InitialStreamPlacement } from "@/agent-stream/view";

export interface HistoryPresentationInput {
  placement: InitialStreamPlacement;
  isInitialHistoryLoading: boolean;
  hasDraft: boolean;
  showHistorySyncError: boolean;
  /** Offline or failed before any history arrived: nothing is coming to place. */
  isHistoryUnavailable: boolean;
  showHistorySyncOverlay: boolean;
  isRevealed: boolean;
}

export interface HistoryPresentationState {
  isAwaitingPlacement: boolean;
  /** The chat's history, or that it has none, can be read. */
  isHistoryShown: boolean;
  showInitialHistoryOverlay: boolean;
}

/**
 * Decides whether a chat pane hides behind an initial-fill overlay or lets the list paint
 * immediately on Commit 1.
 */
export function resolveHistoryPresentation(
  input: HistoryPresentationInput,
): HistoryPresentationState {
  const waitsForPlacement =
    input.placement.waitsForPlacement &&
    !input.hasDraft &&
    !input.showHistorySyncError &&
    !input.isHistoryUnavailable;
  const isAwaitingPlacement =
    (waitsForPlacement || input.isInitialHistoryLoading) && !input.isRevealed;
  const showInitialHistoryOverlay =
    isAwaitingPlacement && (!input.placement.canPaintCachedRows || input.isInitialHistoryLoading);
  const isHistoryShown =
    !input.isHistoryUnavailable && !showInitialHistoryOverlay && !input.showHistorySyncOverlay;

  return { isAwaitingPlacement, isHistoryShown, showInitialHistoryOverlay };
}
