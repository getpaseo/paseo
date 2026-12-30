import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import type { ResolvedOverlayRegistration } from "./overlay-contract";
import { overlays, type OverlayEntry } from "./overlays";

interface FocusTarget {
  focus(): void;
}

export interface GpuiSavedFocus {
  readonly hasTarget: boolean;
  restore(): Promise<boolean>;
  discard(): void;
}

export interface GpuiFocusWindow {
  saveFocus(options?: { takeModalRestore?: boolean }): GpuiSavedFocus;
}

interface GpuiDesktopFocusModule {
  DesktopWindow: new (id: number) => GpuiFocusWindow;
  useDesktopWindowId: () => number;
}

function loadGpuiDesktopFocusModule(): GpuiDesktopFocusModule | null {
  try {
    // Only the GPUI Metro build installs `@react-native-gpui/core`.
    const desktop = require("@react-native-gpui/core/desktop") as Partial<GpuiDesktopFocusModule>;
    if (
      typeof desktop?.DesktopWindow === "function" &&
      typeof desktop?.useDesktopWindowId === "function"
    ) {
      return desktop as GpuiDesktopFocusModule;
    }
    return null;
  } catch {
    return null;
  }
}

const gpuiDesktop = loadGpuiDesktopFocusModule();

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
    topAfterRemove: OverlayEntry | undefined;
  }): Promise<void>;
}

/**
 * Coordinates one overlay's focus snapshot with GPUI's native modal focus stack.
 *
 * Captures `{ takeModalRestore: true }` before the modal mounts in Fabric so automatic
 * modal-close restoration does not race with JavaScript's `restore()`, `discard()`, or an
 * explicit `restoreFocusRef`.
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

    release({ restoreFocus, topAfterRemove }) {
      const captured = saved;
      saved = null;
      if (!captured) {
        return Promise.resolve();
      }

      const shouldRestore =
        options.manageFocus && restoreFocus && overlays.getTop() === topAfterRemove;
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

function useGpuiFocusWindow(): GpuiFocusWindow | null {
  const windowId = gpuiDesktop ? gpuiDesktop.useDesktopWindowId() : 0;
  return useMemo(() => (gpuiDesktop ? new gpuiDesktop.DesktopWindow(windowId) : null), [windowId]);
}

/**
 * Registers an overlay in the shared layer stack and coordinates focus save/restore
 * with GPUI's native modal focus stack (`paseo-43` `DesktopWindow.saveFocus`).
 */
export function useOverlayKeys(input: ResolvedOverlayRegistration) {
  const current = useRef(input);
  current.current = input;
  const focusWindow = useGpuiFocusWindow();
  const focusWindowRef = useRef(focusWindow);
  focusWindowRef.current = focusWindow;
  const scopeRef = useRef<unknown>(null);
  const sessionRef = useRef<GpuiOverlayFocusSession | null>(null);
  const removeRef = useRef<(() => void) | null>(null);
  const topAfterRemoveRef = useRef<OverlayEntry | undefined>(undefined);

  const ensureSession = useCallback(() => {
    if (sessionRef.current && sessionRef.current.manageFocus !== input.manageFocus) {
      const previous = sessionRef.current;
      sessionRef.current = null;
      void previous.release({ restoreFocus: false, topAfterRemove: overlays.getTop() });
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

  // Capture during render while active && manageFocus so the snapshot runs strictly
  // before Fabric mounts the overlay's `<Modal>` portal and shifts window focus.
  if (input.active && input.manageFocus) {
    ensureSession().capture();
  }

  useLayoutEffect(() => {
    if (!input.active) {
      const remove = removeRef.current;
      removeRef.current = null;
      if (remove) {
        remove();
        topAfterRemoveRef.current = overlays.getTop();
      }
      const session = sessionRef.current;
      sessionRef.current = null;
      if (session) {
        void session.release({
          restoreFocus: true,
          topAfterRemove: topAfterRemoveRef.current,
        });
      }
      return;
    }

    const session = ensureSession();
    session.capture();
    const remove = overlays.register({
      manageFocus: input.manageFocus,
      getLayer: () => current.current.layer,
      getKeys: () => current.current.keys,
      onKeyDown: (event) => current.current.onKeyDown(event),
    });
    removeRef.current = remove;

    return () => {
      if (removeRef.current === remove) {
        removeRef.current = null;
      }
      remove();
      topAfterRemoveRef.current = overlays.getTop();
    };
  }, [ensureSession, input.active, input.manageFocus]);

  useLayoutEffect(() => {
    return () => {
      const session = sessionRef.current;
      sessionRef.current = null;
      if (!session) {
        return;
      }
      const topAfterRemove = topAfterRemoveRef.current;
      // Defer restoration until after React's unmount commit finishes.
      queueMicrotask(() => {
        void session.release({ restoreFocus: true, topAfterRemove });
      });
    };
  }, []);

  return useCallback((node: unknown) => {
    scopeRef.current = node;
  }, []);
}
