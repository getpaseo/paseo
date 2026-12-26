import { useEffect, useId, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { createDialogBackdrop, type Dim } from "./backdrop";

/** How long a dialog takes to fade in or out. The fade views and the presence share it. */
export const DIALOG_FADE_MS = 160;

export interface PresenceClock {
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface DialogPresence {
  /** Applies what the owner wants now: open or closed, and whether this dialog owns its fade. */
  sync(input: { visible: boolean; enabled: boolean }): void;
  /** True while the dialog is held on screen, whatever `visible` says. */
  isHeld(): boolean;
  subscribe(listener: () => void): () => void;
  /** The owner is gone: cancels a pending fade and reports nothing. */
  dispose(): void;
}

/**
 * Holds a dialog on screen while it fades out, so a host that unmounts at once still shows the
 * fade. Once the fade ends it stops holding and `onFadedOut` runs once. Opening again mid-fade
 * cancels the pending removal.
 *
 * A dialog with `enabled: false` animates itself, as the compact sheet does: nothing is held and
 * nothing is reported. A dialog that turns `enabled: false` mid-fade finishes at once, and one that
 * turns it while still open is never reported gone.
 */
export function createDialogPresence({
  onFadedOut,
  clock = globalThis,
}: {
  onFadedOut?: () => void;
  clock?: PresenceClock;
}): DialogPresence {
  const listeners = new Set<() => void>();
  let held = false;
  let pendingFade: unknown = null;

  function setHeld(next: boolean) {
    if (held === next) return;
    held = next;
    for (const listener of listeners) listener();
  }

  function cancelFade() {
    if (pendingFade === null) return;
    clock.clearTimeout(pendingFade);
    pendingFade = null;
  }

  function finishFade() {
    cancelFade();
    setHeld(false);
    onFadedOut?.();
  }

  return {
    sync({ visible, enabled }) {
      if (visible) {
        cancelFade();
        setHeld(enabled);
        return;
      }
      if (!held) return;
      if (!enabled) {
        finishFade();
        return;
      }
      if (pendingFade !== null) return;
      pendingFade = clock.setTimeout(finishFade, DIALOG_FADE_MS);
    },
    isHeld: () => held,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      cancelFade();
      held = false;
    },
  };
}

// Dialogs stack across the whole app, wherever their hosts sit, so they share one backdrop.
const appBackdrop = createDialogBackdrop();

export interface DialogLifetime {
  /** The dialog is on screen: open, fading out, or held to keep the dim up for others. */
  present: boolean;
  /** Held with nothing of its own to show: it takes no input and shows no content. */
  inert: boolean;
  /** What this dialog's dim layer does. */
  dim: Dim;
}

/**
 * How long a dialog stays on screen and how its dim behaves. A dialog fades out before it leaves.
 * One that stays open under another keeps the dim up until the stack is empty, so a dialog
 * replacing another never lets the screen lighten between them; see `createDialogBackdrop`.
 */
export function useDialogLifetime({
  visible,
  enabled = true,
  onFadedOut,
}: {
  visible: boolean;
  enabled?: boolean;
  onFadedOut?: () => void;
}): DialogLifetime {
  const onFadedOutRef = useRef(onFadedOut);
  onFadedOutRef.current = onFadedOut;
  const presenceRef = useRef<DialogPresence | null>(null);
  presenceRef.current ??= createDialogPresence({ onFadedOut: () => onFadedOutRef.current?.() });
  const presence = presenceRef.current;

  const held = useSyncExternalStore(presence.subscribe, presence.isHeld, presence.isHeld);
  useEffect(() => {
    presence.sync({ visible, enabled });
  }, [presence, visible, enabled]);
  useEffect(() => presence.dispose, [presence]);

  const id = useId();
  const onScreen = visible || held;
  useLayoutEffect(() => {
    if (!enabled) {
      appBackdrop.drop(id);
      return;
    }
    if (onScreen) {
      appBackdrop.show(id, { closing: !visible });
      return;
    }
    appBackdrop.hide(id);
  }, [enabled, id, onScreen, visible]);
  useLayoutEffect(() => () => appBackdrop.drop(id), [id]);

  // The backdrop's record, not the presence, says when the dialog may leave. A dialog that has
  // just finished fading stays on the record until `hide` settles whether it is held, so a held
  // dialog is never unmounted and remounted between the two, which would replay its enter fade.
  const holding = useSyncExternalStore(
    appBackdrop.subscribe,
    () => appBackdrop.holds(id),
    () => false,
  );
  const onRecord = useSyncExternalStore(
    appBackdrop.subscribe,
    () => appBackdrop.isOnScreen(id),
    () => false,
  );
  const dim = useSyncExternalStore(
    appBackdrop.subscribe,
    () => appBackdrop.dimOf(id),
    () => appBackdrop.dimOf(id),
  );
  return { present: onScreen || onRecord, inert: holding && !onScreen, dim };
}
