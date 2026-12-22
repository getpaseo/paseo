export interface HistoryPresentationInput {
  isNative: boolean;
  hasSynchronousInitialPlacement: boolean;
  isInitialHistoryLoading: boolean;
  hasDraft: boolean;
  showHistorySyncError: boolean;
  showHistorySyncOverlay: boolean;
  isSwitchCovering: boolean;
  awaitsHostHistory: boolean;
  isRevealed: boolean;
}

export interface HistoryPresentationState {
  isInitialHistoryHidden: boolean;
  suppressInitialHide: boolean;
  showInitialHistoryOverlay: boolean;
  showsSyncStatus: boolean;
}

/**
 * Decides whether a chat pane hides behind an initial-fill overlay or lets the list paint
 * immediately on Commit 1.
 */
export function resolveHistoryPresentation(
  input: HistoryPresentationInput,
): HistoryPresentationState {
  // Native lists without synchronous Frame 1 end-pinning stay transparent until placed, even when
  // the replica is already warm. When native end-pinning paints bottom-aligned on Frame 1, cached
  // history renders immediately and only genuine initial fetches wait on visibility.
  const waitForVisibility =
    input.isNative && !input.hasSynchronousInitialPlacement
      ? !input.hasDraft && !input.showHistorySyncError
      : input.isInitialHistoryLoading;
  const isInitialHistoryHidden = waitForVisibility && !input.isRevealed;
  const suppressInitialHide =
    input.isSwitchCovering ||
    (input.hasSynchronousInitialPlacement &&
      !input.isInitialHistoryLoading &&
      !input.showHistorySyncOverlay);
  // Under a switch cover, placing local history needs no overlay: it would still be up for a frame
  // or two after the cover lifts.
  const showInitialHistoryOverlay =
    isInitialHistoryHidden && (!input.isSwitchCovering || input.awaitsHostHistory);
  const showsSyncStatus =
    !input.isSwitchCovering && !isInitialHistoryHidden && !input.showHistorySyncOverlay;

  return {
    isInitialHistoryHidden,
    suppressInitialHide,
    showInitialHistoryOverlay,
    showsSyncStatus,
  };
}
