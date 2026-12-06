export interface BottomSheetController {
  present(): void;
  dismiss(): void;
  close(): void;
  snapToIndex(index: number): void;
}

export interface BottomSheetVisibilityInput {
  visible: boolean;
  isEnabled?: boolean;
}

/**
 * The system Back press, as the tracker needs it.
 *
 * A sheet is presented through `@gorhom/portal`, which renders it into the app's own view tree
 * rather than a native modal window, so Android delivers Back to the navigator underneath it
 * unless something on top claims the press first.
 *
 * `subscribe` registers a listener and returns its removal. The listener returns `true` when it
 * claims the press. Listeners are offered the press newest-first, so a tracker holds its
 * subscription only while its sheet is on screen, and a stacked sheet answers before the one
 * below it.
 */
export interface BackPressSource {
  subscribe(onBackPress: () => boolean): () => void;
}

export interface BottomSheetVisibilityTracker {
  attachController(controller: BottomSheetController | null): void;
  syncDesired(input: BottomSheetVisibilityInput): void;
  handleSheetIndexChange(index: number): void;
  handleSheetClosed(): void;
  /** Whether the dismiss was accepted rather than vetoed by the owner. */
  handleSheetDismiss(): boolean;
}

type BottomSheetPhase = "closed" | "presenting" | "presented" | "dismissing";

export function createBottomSheetVisibilityTracker(opts: {
  onClose: () => void;
  backPress?: BackPressSource;
  /** Whether a user-driven close may complete now. Undefined selects automatic dismissal. */
  canClose?: () => boolean | undefined;
  /**
   * Offered the Back press before the sheet takes it as a close. Returns true when it handled
   * the press itself, such as stepping back a page inside the sheet.
   */
  onBack?: () => boolean;
}): BottomSheetVisibilityTracker {
  let controller: BottomSheetController | null = null;
  let visible = false;
  let isEnabled: boolean | undefined;
  let phase: BottomSheetPhase = "closed";
  let hasNotifiedClose = false;
  let releaseBackPress: (() => void) | null = null;

  function setPhase(next: BottomSheetPhase): void {
    phase = next;
    syncBackPress();
  }

  /** Holds the Back press for exactly the window the sheet is on screen, and no longer. */
  function syncBackPress(): void {
    const wantsBackPress = phase === "presented" && controller !== null;
    if (wantsBackPress === (releaseBackPress !== null)) return;
    if (!wantsBackPress) {
      releaseBackPress?.();
      releaseBackPress = null;
      return;
    }
    releaseBackPress =
      opts.backPress?.subscribe(() => {
        if (opts.onBack?.()) return true;
        const allowed = opts.canClose?.();
        if (allowed === true) controller?.close();
        else if (allowed === undefined) dismiss();
        return true;
      }) ?? null;
  }

  function present(): void {
    if (!controller || phase !== "closed") return;
    hasNotifiedClose = false;
    setPhase("presenting");
    controller.present();
  }

  function dismiss(): void {
    if (!controller || phase === "closed" || phase === "dismissing") return;
    setPhase("dismissing");
    controller.dismiss();
  }

  function canClose(): boolean {
    return opts.canClose?.() ?? true;
  }

  function notifyClose(): void {
    if (hasNotifiedClose) return;
    hasNotifiedClose = true;
    opts.onClose();
  }

  return {
    attachController(next) {
      controller = next;
      // A sheet that left the tree cannot answer, so it lets go of the press without changing
      // phase: the parent has not acknowledged the dismissal yet.
      syncBackPress();
      if (next && visible && isEnabled !== false) {
        present();
      }
    },
    syncDesired(next) {
      visible = next.visible;
      isEnabled = next.isEnabled;
      if (isEnabled === false) return;
      if (visible) {
        present();
        return;
      }
      if (phase === "dismissing") {
        setPhase("closed");
        hasNotifiedClose = false;
        return;
      }
      dismiss();
    },
    handleSheetIndexChange(index) {
      if (index !== -1) {
        // An open detent means the sheet is on screen, whatever the tracker last heard. An
        // interrupted open can report -1 first, and an owner that hid the sheet in that window
        // already moved the tracker to closed.
        setPhase("presented");
        // A dismiss sent before the sheet measured its layout is dropped, and the sheet still
        // finishes opening. The owner wants it hidden, so it goes again.
        if (!visible && isEnabled !== false) {
          dismiss();
        }
        return;
      }
      // Guarded sheets decide whether to dismiss from the settled-close signal.
      if (opts.canClose?.() !== undefined) return;
      if (phase === "presenting" || phase === "presented") {
        setPhase("dismissing");
      }
    },
    handleSheetClosed() {
      if (!controller || !visible || phase === "closed" || phase === "dismissing") return;
      if (canClose()) dismiss();
      else controller.snapToIndex(0);
    },
    handleSheetDismiss() {
      // Portal cleanup reports dismissal after the sheet leaves the tree. It is
      // presentation teardown, so the owner keeps its desired state.
      if (!controller) return true;
      if (visible && !canClose()) {
        // A close can race with a new pending operation. Re-present instead of
        // leaving the owner visible while the sheet tracker stays dismissed.
        setPhase("closed");
        present();
        return false;
      }
      if (visible) {
        setPhase("dismissing");
        notifyClose();
        return true;
      }
      setPhase("closed");
      hasNotifiedClose = false;
      return true;
    },
  };
}
