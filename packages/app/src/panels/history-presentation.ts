import type { InitialEndPinMode } from "@/agent-stream/view";

export interface HistoryPresentationInput {
  isNative: boolean;
  initialEndPin: InitialEndPinMode;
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
  // Android pins in layout, but placement still gates deferred work. iOS must also
  // hide the rows until the JS scroll has settled. GPUI places synchronously.
  const waitsForPlacement =
    input.isNative &&
    input.initialEndPin !== "synchronous" &&
    !input.hasDraft &&
    !input.showHistorySyncError &&
    !input.isHistoryUnavailable;
  const isAwaitingPlacement =
    (waitsForPlacement || input.isInitialHistoryLoading) && !input.isRevealed;
  const showInitialHistoryOverlay =
    isAwaitingPlacement && (input.initialEndPin === "none" || input.isInitialHistoryLoading);
  const isHistoryShown =
    !input.isHistoryUnavailable && !showInitialHistoryOverlay && !input.showHistorySyncOverlay;

  return { isAwaitingPlacement, isHistoryShown, showInitialHistoryOverlay };
}
