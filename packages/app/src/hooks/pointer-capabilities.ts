import { createContext, useContext, useSyncExternalStore } from "react";
import { isWeb } from "@/constants/platform";

const FINE_POINTER_QUERY = "(hover: hover) and (pointer: fine)";
const ANY_FINE_POINTER_QUERY = "(any-hover: hover) and (any-pointer: fine)";
const TOUCH_SCREEN_QUERY = "(any-pointer: coarse)";
const TOUCH_PRIMARY_POINTER_QUERY = "(pointer: coarse)";

export interface PointerCapabilities {
  /** A mouse-like pointer drives the UI. */
  finePointer: boolean;
  /** A touch screen is available, possibly next to a mouse on hybrid devices. */
  touchScreen: boolean;
}

type MatchMedia = (query: string) => MediaQueryList;
type PointerInput = "fine" | "touch";

export interface PointerCapabilitiesSource {
  getSnapshot: () => PointerCapabilities;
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
  let stopWatching: (() => void) | undefined;

  function notify() {
    for (const listener of listeners) listener();
  }

  function onDevicesChanged() {
    lastInput = undefined;
    observedTouch = false;
    notify();
  }

  function onInput(input: PointerInput) {
    if (input === lastInput) return;
    lastInput = input;
    if (input === "touch") observedTouch = true;
    notify();
  }

  return {
    hasTouchPrimaryPointer: () => touchPrimaryPointerQuery.matches,
    getSnapshot() {
      const touchScreen =
        observedTouch || touchScreenQuery.matches || (browser?.navigator.maxTouchPoints ?? 0) > 0;
      // Chromium can keep reporting no pointer after a desktop starts without its mouse.
      const finePointer = lastInput
        ? lastInput === "fine"
        : finePointerQuery.matches || anyFinePointerQuery.matches || !touchScreen;
      if (snapshot.finePointer !== finePointer || snapshot.touchScreen !== touchScreen) {
        snapshot = { finePointer, touchScreen };
      }
      return snapshot;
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
        onDevicesChanged();
      };
    },
  };
}

function watchPointerInput(browser: Window, onInput: (input: PointerInput) => void) {
  const pressed = new Set<number>();
  let pending: number | undefined;
  function cancel() {
    if (pending === undefined) return;
    browser.clearTimeout(pending);
    pending = undefined;
  }
  function onPress(event: PointerEvent) {
    cancel();
    pressed.add(event.pointerId);
  }
  function onHover(event: PointerEvent) {
    if (event.buttons !== 0 || (event.pointerType !== "mouse" && event.pointerType !== "pen"))
      return;
    if (pressed.size) {
      pressed.delete(event.pointerId);
      if (pressed.size) return;
    }
    cancel();
    onInput("fine");
  }
  function onRelease(event: PointerEvent) {
    pressed.delete(event.pointerId);
    if (pressed.size) return;
    const { pointerType } = event;
    if (pointerType !== "mouse" && pointerType !== "touch") return;
    // Switching handles replaces the gesture target. Let the drag and its click finish first.
    cancel();
    pending = browser.setTimeout(() => {
      pending = undefined;
      onInput(pointerType === "mouse" ? "fine" : "touch");
    }, 0);
  }
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  browser.addEventListener("pointerdown", onPress, options);
  browser.addEventListener("pointermove", onHover, options);
  browser.addEventListener("pointerup", onRelease, options);
  browser.addEventListener("pointercancel", onRelease, options);
  browser.addEventListener("blur", () => pressed.clear(), { signal: controller.signal });
  return () => {
    cancel();
    controller.abort();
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
