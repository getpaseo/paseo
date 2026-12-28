import { useCallback, useLayoutEffect, useRef } from "react";
import { overlays, type OverlayEntry, type KeyboardInputEvent } from "./overlays";
import type { ResolvedOverlayRegistration } from "./overlay-contract";
type WebOverlayKeyHandler = (event: KeyboardInputEvent) => boolean;

/** A DOM element, or a component handle that knows how to focus itself (such as a text input). */
interface FocusTarget {
  focus(): void;
}

function isFocusTarget(value: unknown): value is FocusTarget {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Partial<FocusTarget>).focus === "function"
  );
}

function canRestoreFocusTo(target: FocusTarget): boolean {
  if (typeof document === "undefined") return false;
  return (
    typeof HTMLElement === "undefined" ||
    !(target instanceof HTMLElement) ||
    document.contains(target)
  );
}

function shouldRestoreFocusAfterRemoval(
  removedScope: HTMLElement | null,
  openerElement: Element | null,
  activeAtRemove: Element | null,
): boolean {
  if (typeof document === "undefined") return false;
  const current = document.activeElement;
  if (!current || current === document.body || current === document.documentElement) {
    return true;
  }
  if (removedScope?.contains(current)) {
    return true;
  }
  return openerElement !== null && current === openerElement && activeAtRemove === openerElement;
}

interface WebOverlayEntry {
  getLayer: () => number;
  getKeys: () => readonly string[];
  getScope: () => HTMLElement | null;
  getKeyHandler: () => WebOverlayKeyHandler;
  restoreFocus: FocusTarget | null;
  openerElement: Element | null;
  manageFocus: boolean;
  initialFocus: "first-control" | "container";
}

const MAX_FOCUS_TRAP_BOUNCES = 4;

interface ExternalFocusModal {
  overlay: WebOverlayEntry;
  modal: Element;
}

interface FocusTrapBurst {
  overlay: WebOverlayEntry;
  count: number;
}

const focusEntries = new WeakMap<OverlayEntry, WebOverlayEntry>();
const activeWebEntries = new Set<WebOverlayEntry>();
let webOverlayListenersAttached = false;
let webOverlayFocusCheckQueued = false;
let isEnforcingWebOverlayFocus = false;
let isRestoringWebOverlayFocus = false;
let yieldedExternalModal: ExternalFocusModal | null = null;
let focusTrapBurst: FocusTrapBurst | null = null;

/**
 * True while a closing overlay is returning focus to its opener, so hover surfaces can tell
 * restored focus apart from the user moving onto them.
 */
export function isRestoringOverlayFocus(): boolean {
  return isRestoringWebOverlayFocus;
}

interface RemoveWebOverlayOptions {
  restoreFocus?: boolean;
  deferFocusRestore?: boolean;
}

function getTopWebOverlay(): WebOverlayEntry | undefined {
  const top = overlays.getTop();
  return top ? focusEntries.get(top) : undefined;
}

function getFocusableElements(scope: HTMLElement): HTMLElement[] {
  const selector = [
    "a[href]",
    "button:not([disabled])",
    "input:not([disabled])",
    "select:not([disabled])",
    "textarea:not([disabled])",
    '[tabindex]:not([tabindex="-1"])',
  ].join(",");

  return Array.from(scope.querySelectorAll<HTMLElement>(selector)).filter(
    (element) =>
      element.tabIndex >= 0 &&
      element.getAttribute("aria-hidden") !== "true" &&
      !element.hasAttribute("hidden") &&
      element.getClientRects().length > 0,
  );
}

function isPlainTabKey(event: KeyboardInputEvent): boolean {
  return (
    event.key === "Tab" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing
  );
}

/**
 * What Tab cycles through. A listbox holds focus itself while the arrow keys move through its
 * options, so it comes first: a button inside it must not take focus, and Enter, on open.
 */
function getTabStops(scope: HTMLElement): HTMLElement[] {
  const focusable = getFocusableElements(scope);
  return scope.getAttribute("role") === "listbox" ? [scope, ...focusable] : focusable;
}

function focusFirstElement(scope: HTMLElement): void {
  const firstMenuItem = scope.querySelector<HTMLElement>(
    '[data-menu-item="true"]:not([data-menu-disabled="true"])',
  );
  const first = firstMenuItem ?? getTabStops(scope)[0];
  (first ?? scope).focus();
}

function clearExternalFocusYield(entry?: WebOverlayEntry): void {
  if (!entry || yieldedExternalModal?.overlay === entry) {
    yieldedExternalModal = null;
  }
  if (!entry || focusTrapBurst?.overlay === entry) {
    focusTrapBurst = null;
  }
}

function isRegisteredOverlayModal(modal: Element): boolean {
  for (const entry of activeWebEntries) {
    const scope = entry.getScope();
    if (scope && (modal === scope || modal.contains(scope) || scope.contains(modal))) {
      return true;
    }
  }
  return false;
}

function findExternalAriaModal(target: EventTarget | null): Element | null {
  if (typeof Element === "undefined" || !(target instanceof Element)) return null;
  const modal = target.closest('[aria-modal="true"], dialog[open]');
  if (!modal || isRegisteredOverlayModal(modal)) return null;
  return modal;
}

function shouldYieldWebOverlayFocus(entry: WebOverlayEntry, target: EventTarget | null): boolean {
  if (yieldedExternalModal?.overlay === entry) {
    const { modal } = yieldedExternalModal;
    if (
      typeof document !== "undefined" &&
      document.contains(modal) &&
      target instanceof Node &&
      modal.contains(target)
    ) {
      return true;
    }
    yieldedExternalModal = null;
  }
  return focusTrapBurst?.overlay === entry && focusTrapBurst.count >= MAX_FOCUS_TRAP_BOUNCES;
}

function recordFocusTrapAttempt(entry: WebOverlayEntry): void {
  if (focusTrapBurst?.overlay === entry) {
    focusTrapBurst.count += 1;
    return;
  }
  const burst: FocusTrapBurst = { overlay: entry, count: 1 };
  focusTrapBurst = burst;
  window.setTimeout(() => {
    if (focusTrapBurst === burst) {
      focusTrapBurst = null;
    }
  }, 0);
}

/**
 * Puts focus back on the tab stop that lost it, or else where the overlay opens it. Only a tab
 * stop goes back: the dialog card takes focus from a click on its text, and returning focus to it
 * would undo every Shift+Tab out of it.
 */
function focusWithinScope(
  entry: WebOverlayEntry,
  scope: HTMLElement,
  lostFrom: EventTarget | null,
): void {
  if (lostFrom instanceof HTMLElement && getTabStops(scope).includes(lostFrom)) {
    lostFrom.focus();
    if (document.activeElement === lostFrom) return;
  }
  if (entry.initialFocus === "container") scope.focus();
  else focusFirstElement(scope);
}

function enforceFocusWithinOverlay(
  entry: WebOverlayEntry,
  scope: HTMLElement,
  lostFrom: EventTarget | null = null,
): void {
  isEnforcingWebOverlayFocus = true;
  try {
    focusWithinScope(entry, scope, lostFrom);
  } finally {
    isEnforcingWebOverlayFocus = false;
  }
  if (scope.contains(document.activeElement)) {
    if (yieldedExternalModal?.overlay === entry) {
      yieldedExternalModal = null;
    }
    return;
  }
  // An active external focus trap (e.g. a plugin's react-native-web Modal) synchronously moved
  // focus back outside this scope; yield to that modal while it stays mounted and holds focus.
  const externalModal = findExternalAriaModal(document.activeElement);
  if (externalModal) {
    yieldedExternalModal = { overlay: entry, modal: externalModal };
  }
}

function handleWebOverlayFocus(event: FocusEvent): void {
  if (isEnforcingWebOverlayFocus) return;
  const top = getTopWebOverlay();
  const scope = top?.getScope();
  if (!top?.manageFocus || !scope) return;
  if (scope.contains(event.target as Node)) {
    clearExternalFocusYield(top);
    return;
  }
  if (shouldYieldWebOverlayFocus(top, event.target) || webOverlayFocusCheckQueued) return;

  const lostFrom = event.relatedTarget;
  // React can autofocus a child before its parent scope ref attaches. Defer
  // enforcement until the commit finishes so a newly mounted higher overlay
  // can register without the previous scope stealing the requested focus.
  webOverlayFocusCheckQueued = true;
  queueMicrotask(() => {
    try {
      const currentTop = getTopWebOverlay();
      const currentScope = currentTop?.getScope();
      if (
        !currentTop?.manageFocus ||
        !currentScope ||
        currentScope.contains(document.activeElement)
      ) {
        return;
      }
      if (shouldYieldWebOverlayFocus(currentTop, document.activeElement)) return;
      recordFocusTrapAttempt(currentTop);
      enforceFocusWithinOverlay(currentTop, currentScope, lostFrom);
    } finally {
      webOverlayFocusCheckQueued = false;
    }
  });
}

/**
 * Gives the top painted overlay first refusal on a key before app-wide shortcuts run.
 * The window listener below is the fallback for keys nobody routes through the shortcut engine.
 */
function dispatchOverlayEntry(entry: WebOverlayEntry, event: KeyboardInputEvent): boolean {
  // Composition keys belong to the active text field. A modal must not turn an
  // IME candidate confirmation into an overlay shortcut before the browser has
  // committed the composed text.
  if (event.isComposing || event.key === "Process") return false;

  const top = entry;
  const scope = entry.getScope();
  if (!scope) return top.getKeyHandler()(event);

  // An overlay that declares Tab owns it (the command center rotates its tabs); the focus trap
  // only moves focus for overlays that leave plain Tab navigation alone. Modified chords such as
  // Ctrl+Tab belong to shortcuts and must not wrap focus.
  if (top.manageFocus && isPlainTabKey(event) && !top.getKeys().includes("Tab")) {
    const tabStops = getTabStops(scope);
    const first = tabStops[0];
    const last = tabStops[tabStops.length - 1];
    const active = document.activeElement;
    const shouldWrapBackward = event.shiftKey && (!scope.contains(active) || active === first);
    const shouldWrapForward = !event.shiftKey && (!scope.contains(active) || active === last);
    if (shouldWrapBackward || shouldWrapForward) {
      event.preventDefault();
      event.stopPropagation();
      (shouldWrapBackward ? last : first)?.focus();
      if (!first) scope.focus();
      return true;
    }
  }

  if (!top.getKeyHandler()(event)) return false;
  event.stopPropagation();
  return true;
}

function handleWebOverlayKeyDown(event: KeyboardEvent): void {
  if (overlays.dispatch(event)) event.stopImmediatePropagation();
}

function attachWebOverlayListeners(): void {
  if (webOverlayListenersAttached) return;
  window.addEventListener("keydown", handleWebOverlayKeyDown, true);
  document.addEventListener("focusin", handleWebOverlayFocus, true);
  webOverlayListenersAttached = true;
}

function detachWebOverlayListeners(): void {
  if (!webOverlayListenersAttached || overlays.hasActive()) return;
  window.removeEventListener("keydown", handleWebOverlayKeyDown, true);
  document.removeEventListener("focusin", handleWebOverlayFocus, true);
  webOverlayListenersAttached = false;
}

function addWebOverlay(entry: WebOverlayEntry): (options?: RemoveWebOverlayOptions) => void {
  const registration: OverlayEntry = {
    manageFocus: entry.manageFocus,
    getLayer: entry.getLayer,
    getKeys: entry.getKeys,
    onKeyDown: (event) => dispatchOverlayEntry(entry, event),
  };
  focusEntries.set(registration, entry);
  activeWebEntries.add(entry);
  const remove = overlays.register(registration);
  attachWebOverlayListeners();

  const focusFrame = window.requestAnimationFrame(() => {
    const scope = entry.getScope();
    if (
      entry.manageFocus &&
      getTopWebOverlay() === entry &&
      scope &&
      !scope.contains(document.activeElement)
    ) {
      enforceFocusWithinOverlay(entry, scope);
    }
  });

  let removed = false;
  let removedScope: HTMLElement | null = null;
  let activeAtRemove: Element | null = null;
  let topAfterRemove: OverlayEntry | undefined;

  return (options) => {
    window.cancelAnimationFrame(focusFrame);
    if (!removed) {
      removed = true;
      removedScope = entry.getScope();
      activeAtRemove = typeof document !== "undefined" ? document.activeElement : null;
      activeWebEntries.delete(entry);
      clearExternalFocusYield(entry);
      remove();
      topAfterRemove = overlays.getTop();
      detachWebOverlayListeners();
    }
    if (
      !entry.manageFocus ||
      options?.restoreFocus === false ||
      !entry.restoreFocus ||
      !canRestoreFocusTo(entry.restoreFocus)
    ) {
      return;
    }

    const target = entry.restoreFocus;
    const restore = () => {
      if (
        overlays.getTop() === topAfterRemove &&
        shouldRestoreFocusAfterRemoval(removedScope, entry.openerElement, activeAtRemove) &&
        canRestoreFocusTo(target)
      ) {
        isRestoringWebOverlayFocus = true;
        try {
          target.focus();
        } finally {
          isRestoringWebOverlayFocus = false;
        }
      }
    };

    if (options?.deferFocusRestore) {
      // Unmount cleanups run during React's mutation commit phase while its DOM event
      // system is disabled, which drops synchronous focusin events (breaking onFocus
      // and onSelect on restored text inputs). Defer focus restoration until the commit ends.
      queueMicrotask(restore);
    } else {
      restore();
    }
  };
}

/**
 * Registers a focus scope in the same relative layer model used for painting.
 * Only the highest painted overlay receives keyboard input. By default, focus is trapped
 * there and restored to the opener when it closes; hover surfaces preserve focus instead.
 */
export function useOverlayKeys({
  active,
  layer,
  keys,
  onKeyDown,
  manageFocus,
  initialFocus = "first-control",
  restoreFocusRef: preferredRestoreFocusRef,
}: ResolvedOverlayRegistration) {
  const scopeRef = useRef<HTMLElement | null>(null);
  const keysRef = useRef(keys);
  keysRef.current = keys;
  const layerRef = useRef(layer);
  const keyHandlerRef = useRef(onKeyDown);
  const capturedFocusRef = useRef<Pick<WebOverlayEntry, "restoreFocus" | "openerElement"> | null>(
    null,
  );
  const removeEntryRef = useRef<((options?: RemoveWebOverlayOptions) => void) | null>(null);
  const detachedRemoveEntryRef = useRef<((options?: RemoveWebOverlayOptions) => void) | null>(null);
  const registeredRef = useRef(false);
  const activeRef = useRef(active);

  activeRef.current = active;
  layerRef.current = layer;
  keyHandlerRef.current = onKeyDown;
  // The registered entry owns its copy through focus restoration, even after scope detach.
  // A persistent trigger must not keep the previous workspace alive between openings.
  if (!active || !manageFocus) {
    capturedFocusRef.current = null;
  } else if (!capturedFocusRef.current && typeof document !== "undefined") {
    const activeElement =
      typeof HTMLElement !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const requestedRestoreTarget = preferredRestoreFocusRef?.current;
    capturedFocusRef.current = {
      openerElement: activeElement,
      restoreFocus: isFocusTarget(requestedRestoreTarget) ? requestedRestoreTarget : activeElement,
    };
  }

  const syncRegistration = useCallback(() => {
    const shouldRegister =
      activeRef.current && typeof window !== "undefined" && typeof document !== "undefined";
    if (!shouldRegister) {
      const shouldRestoreFocus = !activeRef.current;
      const removeEntry = removeEntryRef.current ?? detachedRemoveEntryRef.current;
      if (registeredRef.current || shouldRestoreFocus) {
        removeEntry?.({ restoreFocus: shouldRestoreFocus });
      }
      registeredRef.current = false;
      if (shouldRestoreFocus) {
        removeEntryRef.current = null;
        detachedRemoveEntryRef.current = null;
      }
      return;
    }
    if (registeredRef.current) return;

    detachedRemoveEntryRef.current = null;
    const entry: WebOverlayEntry = {
      getLayer: () => layerRef.current,
      getKeys: () => keysRef.current,
      getScope: () => scopeRef.current,
      getKeyHandler: () => keyHandlerRef.current,
      restoreFocus: capturedFocusRef.current?.restoreFocus ?? null,
      openerElement: capturedFocusRef.current?.openerElement ?? null,
      manageFocus,
      initialFocus,
    };
    removeEntryRef.current = addWebOverlay(entry);
    registeredRef.current = true;
  }, [initialFocus, manageFocus]);

  const setScope = useCallback(
    (node: unknown) => {
      const nextScope =
        typeof HTMLElement !== "undefined" && node instanceof HTMLElement ? node : null;
      if (!nextScope) {
        // Detach from the overlay stack before clearing scopeRef so removeEntry records
        // the departing scope. Focus restoration runs in the layout effect when active
        // flips false (after React re-enables DOM events and before passive effects run),
        // or in unmount cleanup if the host unmounts while active.
        const removeEntry = removeEntryRef.current;
        if (removeEntry) {
          removeEntry({ restoreFocus: false });
          detachedRemoveEntryRef.current = removeEntry;
          removeEntryRef.current = null;
          registeredRef.current = false;
        }
        scopeRef.current = null;
        return;
      }
      scopeRef.current = nextScope;
      // Host refs attach before descendant layout effects and autofocus. Register
      // here so the previous overlay cannot redirect that pending focus.
      syncRegistration();
    },
    [syncRegistration],
  );

  // Register and deactivate during the layout phase, when React's DOM event system is
  // enabled (so synchronous focus restoration delivers onFocus/onSelect) and before
  // passive effects run.
  useLayoutEffect(() => {
    syncRegistration();
  }, [active, syncRegistration]);

  // Unmount cleanup runs during React's mutation phase while DOM events are disabled,
  // so focus restoration on unmount-while-active defers to a microtask.
  useLayoutEffect(() => {
    return () => {
      const removeEntry = removeEntryRef.current ?? detachedRemoveEntryRef.current;
      removeEntry?.({ deferFocusRestore: true });
      removeEntryRef.current = null;
      detachedRemoveEntryRef.current = null;
      registeredRef.current = false;
    };
  }, []);

  return setScope;
}
