import { createContext, useContext, useSyncExternalStore } from "react";
import { isWeb } from "@/constants/platform";

const FINE_POINTER_QUERY = "(hover: hover) and (pointer: fine)";
const ANY_FINE_POINTER_QUERY = "(any-hover: hover) and (any-pointer: fine)";
const TOUCH_SCREEN_QUERY = "(any-pointer: coarse)";
const TOUCH_PRIMARY_POINTER_QUERY = "(pointer: coarse)";

export interface PointerCapabilities {
  /** Controls can rely on hovering, even if a desktop's mouse has yet to connect. */
  finePointer: boolean;
  /** A touch screen is available, possibly next to a mouse on hybrid devices. */
  touchScreen: boolean;
}

type MatchMedia = (query: string) => MediaQueryList;
type PointerInput = "fine" | "touch";

export interface PointerCapabilitiesSource {
  getSnapshot: () => PointerCapabilities;
  prefersFinePointer?: () => boolean;
  subscribe: (onChange: () => void) => () => void;
  hasTouchPrimaryPointer: () => boolean;
}

function fixedPointerCapabilities(touchScreen: boolean): PointerCapabilitiesSource {
  const snapshot = { finePointer: false, touchScreen };
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    hasTouchPrimaryPointer: () => touchScreen,
  };
}

export function createPointerCapabilitiesSource(
  matchMedia: MatchMedia | null,
  browser: Window | null = null,
): PointerCapabilitiesSource {
  if (!matchMedia) return fixedPointerCapabilities(false);

  const finePointerQuery = matchMedia(FINE_POINTER_QUERY);
  const anyFinePointerQuery = matchMedia(ANY_FINE_POINTER_QUERY);
  const touchScreenQuery = matchMedia(TOUCH_SCREEN_QUERY);
  const touchPrimaryPointerQuery = matchMedia(TOUCH_PRIMARY_POINTER_QUERY);
  const queries = [
    finePointerQuery,
    anyFinePointerQuery,
    touchScreenQuery,
    touchPrimaryPointerQuery,
  ];
  const listeners = new Set<() => void>();
  let snapshot: PointerCapabilities = { finePointer: false, touchScreen: false };
  let lastInput: PointerInput | undefined;
  let observedTouch = false;
  let observedFine = false;
  let stopWatching: (() => void) | undefined;

  function notify() {
    for (const listener of listeners) listener();
  }

  function onDevicesChanged() {
    lastInput = undefined;
    if (touchScreenQuery.matches) observedTouch = false;
    if (anyFinePointerQuery.matches) observedFine = false;
    notify();
  }

  function onInput(input: PointerInput) {
    if (input === lastInput) return;
    lastInput = input;
    if (input === "touch") observedTouch = !touchScreenQuery.matches;
    else observedFine = !anyFinePointerQuery.matches;
    notify();
  }

  function getSnapshot() {
    const touchScreen =
      observedTouch || touchScreenQuery.matches || (browser?.navigator.maxTouchPoints ?? 0) > 0;
    // Chromium can keep reporting no pointer after a desktop starts without its mouse.
    const finePointer =
      !touchPrimaryPointerQuery.matches &&
      (observedFine || finePointerQuery.matches || anyFinePointerQuery.matches || !touchScreen);
    if (snapshot.finePointer !== finePointer || snapshot.touchScreen !== touchScreen) {
      snapshot = { finePointer, touchScreen };
    }
    return snapshot;
  }

  return {
    hasTouchPrimaryPointer: () => touchPrimaryPointerQuery.matches,
    getSnapshot,
    prefersFinePointer() {
      return lastInput ? lastInput === "fine" : getSnapshot().finePointer;
    },
    subscribe(onChange) {
      listeners.add(onChange);
      if (listeners.size === 1) {
        for (const query of queries) query.addEventListener("change", onDevicesChanged);
        if (browser) stopWatching = watchPointerInput(browser, onInput);
      }
      return () => {
        listeners.delete(onChange);
        if (listeners.size !== 0) return;
        for (const query of queries) query.removeEventListener("change", onDevicesChanged);
        stopWatching?.();
        stopWatching = undefined;
      };
    },
  };
}

function watchPointerInput(browser: Window, onInput: (input: PointerInput) => void) {
  function onPointer(event: PointerEvent) {
    if (event.type === "pointermove") {
      if (event.buttons === 0 && (event.pointerType === "mouse" || event.pointerType === "pen")) {
        onInput("fine");
      }
    } else if (event.pointerType === "touch") {
      onInput("touch");
    } else if (event.pointerType === "mouse") {
      onInput("fine");
    }
  }
  browser.addEventListener("pointermove", onPointer, true);
  browser.addEventListener("pointerup", onPointer, true);
  return () => {
    browser.removeEventListener("pointermove", onPointer, true);
    browser.removeEventListener("pointerup", onPointer, true);
  };
}

export function createNativePointerCapabilitiesSource(): PointerCapabilitiesSource {
  return fixedPointerCapabilities(true);
}

const browser = isWeb && typeof window !== "undefined" ? window : null;
const defaultSource = isWeb
  ? createPointerCapabilitiesSource(browser?.matchMedia?.bind(browser) ?? null, browser)
  : createNativePointerCapabilitiesSource();
const PointerCapabilitiesContext = createContext<PointerCapabilitiesSource>(defaultSource);

/** Overrides the pointer capability source for subtrees under test. */
export const PointerCapabilitiesProvider = PointerCapabilitiesContext.Provider;

const SERVER_SNAPSHOT: PointerCapabilities = { finePointer: false, touchScreen: false };

function getServerSnapshot(): PointerCapabilities {
  return SERVER_SNAPSHOT;
}

export function usePointerCapabilities(): PointerCapabilities {
  const activeSource = useContext(PointerCapabilitiesContext);
  return useSyncExternalStore(activeSource.subscribe, activeSource.getSnapshot, getServerSnapshot);
}

/** A mouse can grab a tablet's resize handles without making other controls require hover. */
export function usePrefersFinePointer(): boolean {
  const source = useContext(PointerCapabilitiesContext);
  return useSyncExternalStore(
    source.subscribe,
    source.prefersFinePointer ?? (() => source.getSnapshot().finePointer),
    () => false,
  );
}

/** True when a mouse-like pointer drives the UI, read at call time. */
export function hasFinePointer(): boolean {
  return defaultSource.getSnapshot().finePointer;
}

function getServerTouchPrimaryPointer(): boolean {
  return false;
}

/**
 * Reactive hook returning true when touch is the device's primary input.
 * Updates when pointer capabilities change and honors `PointerCapabilitiesProvider` in tests.
 */
export function useIsTouchPrimaryPointer(): boolean {
  const activeSource = useContext(PointerCapabilitiesContext);
  return useSyncExternalStore(
    activeSource.subscribe,
    activeSource.hasTouchPrimaryPointer,
    getServerTouchPrimaryPointer,
  );
}

/**
 * True when touch is the primary input, read at call time. iPadOS keeps touch primary with a
 * trackpad attached; a laptop with a touch screen that its trackpad drives reports a fine primary
 * pointer.
 */
export function hasTouchPrimaryPointer(): boolean {
  return defaultSource.hasTouchPrimaryPointer();
}
