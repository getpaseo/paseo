/**
 * What one dialog's dim layer does. The dim of the dialog at the bottom of the stack never changes
 * hands, so a dialog opening over another does not make the screen lighter or darker between them.
 */
export interface Dim {
  /** Whether this dialog's dim layer is up. */
  shown: boolean;
  /** Whether it eases there. It moves at once when the dim has to land where another one left. */
  animated: boolean;
}

const SHOWN_ANIMATED: Dim = { shown: true, animated: true };
const SHOWN_AT_ONCE: Dim = { shown: true, animated: false };
const HIDDEN_ANIMATED: Dim = { shown: false, animated: true };

export interface DialogBackdrop {
  /** The dialog is on screen on its own account: open, or fading out. */
  show(id: string, state: { closing: boolean }): void;
  /** The dialog no longer needs the screen. It stays only while it holds the dim for others. */
  hide(id: string): void;
  /** The dialog is gone from the tree. */
  drop(id: string): void;
  /** The dialog is on screen only to hold the dim, with nothing of its own to show. */
  holds(id: string): boolean;
  /** The dialog is on screen for any reason, from `show` until it is released. */
  isOnScreen(id: string): boolean;
  dimOf(id: string): Dim;
  subscribe(listener: () => void): () => void;
}

interface Entry {
  id: string;
  closing: boolean;
  /** On screen on its own account, not just to hold the dim. */
  needed: boolean;
  dim: Dim;
}

/**
 * Decides what each dialog's dim does.
 *
 * The dialog that has been on screen longest owns the dim for the whole stack. It keeps it up
 * while any dialog in the stack is open, even after it has closed itself, so one dialog replacing
 * another never hands the dim over. A closed owner stays on screen, with nothing of its own showing,
 * until the others are gone, and then the dim fades out. A dialog opening over an open one adds a
 * dim of its own, as a stack of dialogs does; one replacing a closed one adds none.
 */
export function createDialogBackdrop(): DialogBackdrop {
  let entries: Entry[] = [];
  const listeners = new Set<() => void>();

  function find(id: string): Entry | undefined {
    return entries.find((entry) => entry.id === id);
  }

  /** Applies a change and tells listeners, once the dims and who stays on screen are worked out. */
  function commit(change: () => void) {
    const ownerBefore = entries[0];
    change();
    entries = withoutDialogsNotHeld(entries);
    const owner = entries[0];
    const ownerLeft = ownerBefore !== undefined && owner !== ownerBefore;
    const anyOpen = entries.some((entry) => !entry.closing);
    let openBelow = false;
    for (const entry of entries) {
      const shown = entry === owner ? anyOpen : !entry.closing && openBelow;
      openBelow ||= !entry.closing;
      if (entry.dim.shown === shown) continue;
      // The old owner's dim is gone, so the dim that replaces it lands at once.
      const landing = ownerLeft && entry === owner ? SHOWN_AT_ONCE : SHOWN_ANIMATED;
      entry.dim = shown ? landing : HIDDEN_ANIMATED;
    }
    for (const listener of listeners) listener();
  }

  return {
    show(id, { closing }) {
      commit(() => {
        const entry = find(id);
        if (entry) {
          entry.needed = true;
          entry.closing = closing;
          return;
        }
        entries.push({ id, closing, needed: true, dim: HIDDEN_ANIMATED });
      });
    },
    hide(id) {
      const entry = find(id);
      if (!entry?.needed) return;
      commit(() => {
        entry.needed = false;
        entry.closing = true;
      });
    },
    drop(id) {
      if (!find(id)) return;
      commit(() => {
        entries = entries.filter((entry) => entry.id !== id);
      });
    },
    holds(id) {
      const entry = find(id);
      return entry !== undefined && !entry.needed;
    },
    isOnScreen: (id) => find(id) !== undefined,
    dimOf: (id) => find(id)?.dim ?? HIDDEN_ANIMATED,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** A dialog that needs nothing of the screen leaves it, unless it is the owner and others remain. */
function withoutDialogsNotHeld(entries: Entry[]): Entry[] {
  let kept = entries;
  for (;;) {
    const next = kept.filter((entry, index) => entry.needed || (index === 0 && kept.length > 1));
    if (next.length === kept.length) return next;
    kept = next;
  }
}
