import { useCallback, useInsertionEffect, useLayoutEffect, useRef } from "react";
import {
  useGpuiDesktopWindow,
  type GpuiDesktopWindowHandle,
  type GpuiSavedFocus,
} from "./gpui-desktop-window";
import type { ResolvedOverlayRegistration } from "./overlay-contract";
import { overlays, type OverlayEntry } from "./overlays";

interface FocusTarget {
  focus(): void;
}

export type { GpuiSavedFocus };
export type GpuiFocusWindow = Pick<GpuiDesktopWindowHandle, "saveFocus">;

function isFocusTarget(value: unknown): value is FocusTarget {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Partial<FocusTarget>).focus === "function"
  );
}

let restoringOverlayFocusCount = 0;

/**
 * True while a closing overlay is returning focus to its opener, so hover surfaces can tell
 * restored focus apart from the user moving onto them.
 */
export function isRestoringOverlayFocus(): boolean {
  return restoringOverlayFocusCount > 0;
}

export interface GpuiOverlayFocusSessionOptions {
  manageFocus: boolean;
  getWindow: () => GpuiFocusWindow | null;
  getRestoreTarget: () => FocusTarget | null;
}

export interface GpuiOverlayFocusSession {
  readonly manageFocus: boolean;
  capture(): void;
  release(options: {
    restoreFocus: boolean;
    wasTop: boolean;
    topAfterRemove: OverlayEntry | undefined;
  }): Promise<void>;
}

/**
 * Coordinates one overlay's focus snapshot with GPUI's native modal focus stack.
 *
 * Captures `{ takeModalRestore: true }` before the modal mounts in Fabric so automatic
 * modal-close restoration does not race with JavaScript's `restore()`, `discard()`, or an
 * explicit `restoreFocusRef`. Only restores focus when this overlay owned the top position
 * before removal and no other overlay took over on top after removal.
 */
export function createGpuiOverlayFocusSession(
  options: GpuiOverlayFocusSessionOptions,
): GpuiOverlayFocusSession {
  let saved: GpuiSavedFocus | null = null;

  return {
    manageFocus: options.manageFocus,

    capture() {
      if (!options.manageFocus || saved !== null) {
        return;
      }
      const window = options.getWindow();
      if (!window) {
        return;
      }
      saved = window.saveFocus({ takeModalRestore: true });
    },

    release({ restoreFocus, wasTop, topAfterRemove }) {
      const captured = saved;
      saved = null;
      if (!captured) {
        return Promise.resolve();
      }

      const shouldRestore =
        options.manageFocus && restoreFocus && wasTop && overlays.getTop() === topAfterRemove;
      if (!shouldRestore) {
        captured.discard();
        return Promise.resolve();
      }

      const explicitTarget = options.getRestoreTarget();
      if (explicitTarget) {
        captured.discard();
        restoringOverlayFocusCount += 1;
        try {
          explicitTarget.focus();
        } finally {
          restoringOverlayFocusCount -= 1;
        }
        return Promise.resolve();
      }

      if (!captured.hasTarget) {
        captured.discard();
        return Promise.resolve();
      }

      restoringOverlayFocusCount += 1;
      return Promise.resolve(captured.restore())
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => {
          restoringOverlayFocusCount -= 1;
        });
    },
  };
}

interface OverlayRemovalSnapshot {
  wasTop: boolean;
  topAfterRemove: OverlayEntry | undefined;
}

/**
 * Registers an overlay in the shared layer stack and coordinates focus save/restore
 * with GPUI's native modal focus stack (`paseo-43` `DesktopWindow.saveFocus`).
 */
export function useOverlayKeys(input: ResolvedOverlayRegistration) {
  const current = useRef(input);
  current.current = input;
  const focusWindow = useGpuiDesktopWindow();
  const focusWindowRef = useRef(focusWindow);
  focusWindowRef.current = focusWindow;
  const scopeRef = useRef<unknown>(null);
  const sessionRef = useRef<GpuiOverlayFocusSession | null>(null);
  const activeEntryRef = useRef<{ entry: OverlayEntry; remove: () => void } | null>(null);
  const lastRemovalRef = useRef<OverlayRemovalSnapshot>({
    wasTop: false,
    topAfterRemove: undefined,
  });

  const keysSignature = input.keys.join("\0");

  const ensureSession = useCallback(() => {
    if (sessionRef.current && sessionRef.current.manageFocus !== input.manageFocus) {
      const previous = sessionRef.current;
      sessionRef.current = null;
      void previous.release({
        restoreFocus: false,
        wasTop: false,
        topAfterRemove: overlays.getTop(),
      });
    }
    if (!sessionRef.current) {
      sessionRef.current = createGpuiOverlayFocusSession({
        manageFocus: input.manageFocus,
        getWindow: () => focusWindowRef.current,
        getRestoreTarget: () => {
          const target = current.current.restoreFocusRef?.current;
          return isFocusTarget(target) ? target : null;
        },
      });
    }
    return sessionRef.current;
  }, [input.manageFocus]);

  // Capture during insertion effect so:
  // 1. Abandoned/suspended renders never leak an uncommitted native modal-restore claim.
  // 2. Capture still executes before Fabric's root completes and mounts the `<Modal>` portal.
  useInsertionEffect(() => {
    if (!input.active || !input.manageFocus) {
      return;
    }
    ensureSession().capture();
  }, [ensureSession, input.active, input.manageFocus]);

  useLayoutEffect(() => {
    if (!input.active) {
      const activeEntry = activeEntryRef.current;
      activeEntryRef.current = null;
      if (activeEntry) {
        const wasTop = overlays.getTop() === activeEntry.entry;
        activeEntry.remove();
        lastRemovalRef.current = {
          wasTop,
          topAfterRemove: overlays.getTop(),
        };
      }
      const session = sessionRef.current;
      sessionRef.current = null;
      if (session) {
        void session.release({
          restoreFocus: true,
          ...lastRemovalRef.current,
        });
      }
      return;
    }

    const session = ensureSession();
    session.capture();
    const entry: OverlayEntry = {
      manageFocus: input.manageFocus,
      getLayer: () => current.current.layer,
      getKeys: () => current.current.keys,
      onKeyDown: (event) => current.current.onKeyDown(event),
    };
    const remove = overlays.register(entry);
    activeEntryRef.current = { entry, remove };

    return () => {
      const wasTop = overlays.getTop() === entry;
      if (activeEntryRef.current?.entry === entry) {
        activeEntryRef.current = null;
      }
      remove();
      lastRemovalRef.current = {
        wasTop,
        topAfterRemove: overlays.getTop(),
      };
    };
  }, [ensureSession, input.active, input.manageFocus]);

  // Re-publish effective keys (for example when an open sheet switches pages) without
  // re-registering or disturbing focus / stack order.
  useLayoutEffect(() => {
    if (!input.active) {
      return;
    }
    const activeEntry = activeEntryRef.current;
    if (activeEntry) {
      overlays.notifyKeysChanged(activeEntry.entry);
    }
  }, [input.active, keysSignature]);

  useLayoutEffect(() => {
    return () => {
      const session = sessionRef.current;
      sessionRef.current = null;
      if (!session) {
        return;
      }
      const removal = lastRemovalRef.current;
      // Defer restoration until after React's unmount commit finishes.
      queueMicrotask(() => {
        void session.release({ restoreFocus: true, ...removal });
      });
    };
  }, []);

  return useCallback((node: unknown) => {
    scopeRef.current = node;
  }, []);
}
