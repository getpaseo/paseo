import { useEffect, useRef, useSyncExternalStore } from "react";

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

/** Whether the dialog is still on screen: open, or fading out. */
export function useIsDialogPresent({
  visible,
  enabled = true,
  onFadedOut,
}: {
  visible: boolean;
  enabled?: boolean;
  onFadedOut?: () => void;
}): boolean {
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

  return visible || held;
}
