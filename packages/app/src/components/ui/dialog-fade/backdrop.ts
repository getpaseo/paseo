import { useId, useLayoutEffect, useSyncExternalStore } from "react";

/**
 * What one dialog's dim layer does. Only one dialog dims the screen at a time, so a second dialog
 * never darkens it twice and a dialog handing over to another never lets it lighten between them.
 */
export interface Dim {
  /** Whether this dialog's dim layer is up. */
  shown: boolean;
  /** Whether it eases there. It moves at once when the dim passes to another dialog. */
  animated: boolean;
}

const SHOWN_ANIMATED: Dim = { shown: true, animated: true };
const SHOWN_AT_ONCE: Dim = { shown: true, animated: false };
const HIDDEN_ANIMATED: Dim = { shown: false, animated: true };
const HIDDEN_AT_ONCE: Dim = { shown: false, animated: false };

export interface DialogBackdrop {
  /** A dialog is on screen, open or fading out. Returns the call that takes it off. */
  join(id: string): () => void;
  setClosing(id: string, closing: boolean): void;
  dimOf(id: string): Dim;
  subscribe(listener: () => void): () => void;
}

interface Entry {
  id: string;
  closing: boolean;
  dim: Dim;
}

/**
 * Decides which dialog holds the dim. The newest dialog that is not closing holds it. When every
 * dialog is closing, the one that held it keeps it and fades it out. The dim eases in and out only
 * when the screen goes from undimmed to dimmed or back. When it passes from one dialog to another,
 * the old layer goes and the new one lands in the same step.
 */
export function createDialogBackdrop(): DialogBackdrop {
  const entries: Entry[] = [];
  const listeners = new Set<() => void>();
  let holder: string | null = null;

  function settle({ holderLeft = false } = {}) {
    const previous = entries.find((entry) => entry.id === holder);
    const open = entries.filter((entry) => !entry.closing);
    const next = open.at(-1) ?? previous ?? entries.at(-1);
    const handedOver = (previous !== undefined || holderLeft) && next !== previous;
    holder = next?.id ?? null;
    let changed = false;
    for (const entry of entries) {
      const shown = entry === next && !entry.closing;
      // A dialog that already shows what it should keeps its dim, unless it is the one the dim
      // just left, whose fade must stop at once.
      if (entry.dim.shown === shown && !(handedOver && entry === previous)) continue;
      entry.dim = pickDim(shown, !handedOver);
      changed = true;
    }
    if (changed) for (const listener of listeners) listener();
  }

  return {
    join(id) {
      entries.push({ id, closing: false, dim: HIDDEN_AT_ONCE });
      settle();
      return () => {
        const index = entries.findIndex((entry) => entry.id === id);
        if (index < 0) return;
        const holderLeft = holder === id;
        entries.splice(index, 1);
        settle({ holderLeft });
      };
    },
    setClosing(id, closing) {
      const entry = entries.find((candidate) => candidate.id === id);
      if (!entry || entry.closing === closing) return;
      entry.closing = closing;
      settle();
    },
    dimOf: (id) => entries.find((entry) => entry.id === id)?.dim ?? SHOWN_ANIMATED,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

function pickDim(shown: boolean, animated: boolean): Dim {
  if (shown) return animated ? SHOWN_ANIMATED : SHOWN_AT_ONCE;
  return animated ? HIDDEN_ANIMATED : HIDDEN_AT_ONCE;
}

// Dialogs stack across the whole app, wherever their hosts sit, so they share one backdrop.
const appBackdrop = createDialogBackdrop();

/** The dim layer of the calling dialog. Takes effect before the dialog's first paint. */
export function useDialogDim({ closing }: { closing: boolean }): Dim {
  const id = useId();
  useLayoutEffect(() => appBackdrop.join(id), [id]);
  useLayoutEffect(() => appBackdrop.setClosing(id, closing), [id, closing]);
  return useSyncExternalStore(
    appBackdrop.subscribe,
    () => appBackdrop.dimOf(id),
    () => SHOWN_ANIMATED,
  );
}
