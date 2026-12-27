// Per-pane find-in-page and zoom over a single resident webview target.
//
// The functions here take the webview element (or an adapter with the same
// shape) explicitly and never resolve a module-global "current" webview:
// callers resolve the resident instance for their pane (see
// resident-webviews.ts) so find state and zoom can never leak across panes.
// Every entry point fails safe: a missing webview, a missing guest API, or a
// throwing guest method returns null / a no-op instead of throwing into the
// pane. Electron delivers match counts asynchronously through the webview's
// "found-in-page" event; subscribeFindInWebview surfaces them as state.

export interface BrowserFindState {
  activeMatchOrdinal: number;
  matches: number;
}

export interface BrowserFindOptions {
  forward?: boolean;
  /**
   * Electron semantics: `true` begins a new finding session (initial typed
   * query), `false` is a follow-up request that moves to the next/previous
   * match of the current session.
   */
  findNext?: boolean;
}

export interface BrowserFindZoomTarget {
  findInPage?: (text: string, options?: BrowserFindOptions) => number;
  stopFindInPage?: (action?: string) => void;
  getZoomLevel?: () => number;
  setZoomLevel?: (level: number) => void;
  addEventListener?: (type: string, listener: (event: unknown) => void) => void;
  removeEventListener?: (type: string, listener: (event: unknown) => void) => void;
}

const EMPTY_FIND_STATE: BrowserFindState = { activeMatchOrdinal: 0, matches: 0 };

function parseFindState(event: unknown): BrowserFindState {
  if (!event || typeof event !== "object") {
    return EMPTY_FIND_STATE;
  }
  const result = (event as { result?: unknown }).result;
  if (!result || typeof result !== "object") {
    return EMPTY_FIND_STATE;
  }
  const { activeMatchOrdinal, matches } = result as {
    activeMatchOrdinal?: unknown;
    matches?: unknown;
  };
  const matchCount =
    typeof matches === "number" && Number.isFinite(matches) ? Math.max(0, Math.floor(matches)) : 0;
  // With no matches there is no active match; the pane displays 0/0.
  let ordinal = 0;
  if (
    matchCount > 0 &&
    typeof activeMatchOrdinal === "number" &&
    Number.isFinite(activeMatchOrdinal)
  ) {
    ordinal = Math.max(0, Math.floor(activeMatchOrdinal));
  }
  return { activeMatchOrdinal: ordinal, matches: matchCount };
}

/**
 * Subscribes to a webview's "found-in-page" events. Returns an unsubscribe
 * function; a null target subscribes to nothing.
 */
export function subscribeFindInWebview(
  target: BrowserFindZoomTarget | null,
  listener: (state: BrowserFindState) => void,
): () => void {
  if (!target || typeof target.addEventListener !== "function") {
    return () => {};
  }
  const handler = (event: unknown) => {
    listener(parseFindState(event));
  };
  try {
    target.addEventListener("found-in-page", handler);
  } catch {
    return () => {};
  }
  return () => {
    try {
      target.removeEventListener?.("found-in-page", handler);
    } catch {
      // The guest may already be gone; unsubscribing must never throw.
    }
  };
}

/**
 * Starts a find on one webview and returns the Electron request id, or null
 * when there is nothing to search. An empty query clears highlighting
 * instead of searching, so the pane shows 0/0.
 */
export function startFindInWebview(
  target: BrowserFindZoomTarget | null,
  query: string,
  options?: BrowserFindOptions,
): number | null {
  if (!target) {
    return null;
  }
  if (query.trim().length === 0) {
    stopFindInWebview(target);
    return null;
  }
  if (typeof target.findInPage !== "function") {
    return null;
  }
  try {
    const requestId = target.findInPage(query, options);
    return typeof requestId === "number" && Number.isFinite(requestId) ? requestId : null;
  } catch {
    return null;
  }
}

/** Stops find highlighting on one webview only. Never throws. */
export function stopFindInWebview(target: BrowserFindZoomTarget | null): void {
  if (!target || typeof target.stopFindInPage !== "function") {
    return;
  }
  try {
    target.stopFindInPage("clearSelection");
  } catch {
    // A replaced or destroyed guest has nothing left to clear.
  }
}

// Standard Chromium zoom ladder, in percent. Electron's zoom level follows
// scale = 1.2 ^ level (see zoomPercentToLevel), so any rung converts exactly.
export const BROWSER_ZOOM_LADDER_PERCENT: readonly number[] = [
  25, 33, 50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400, 500,
];

export const BROWSER_ZOOM_MIN_PERCENT = BROWSER_ZOOM_LADDER_PERCENT[0];
export const BROWSER_ZOOM_MAX_PERCENT =
  BROWSER_ZOOM_LADDER_PERCENT[BROWSER_ZOOM_LADDER_PERCENT.length - 1];
export const BROWSER_ZOOM_DEFAULT_PERCENT = 100;

export function clampBrowserZoomPercent(percent: number): number {
  if (!Number.isFinite(percent)) {
    return BROWSER_ZOOM_DEFAULT_PERCENT;
  }
  return Math.min(
    BROWSER_ZOOM_MAX_PERCENT,
    Math.max(BROWSER_ZOOM_MIN_PERCENT, Math.round(percent)),
  );
}

/** Electron zoom level for a percent: level = ln(percent / 100) / ln(1.2). */
export function zoomPercentToLevel(percent: number): number {
  return Math.log(clampBrowserZoomPercent(percent) / 100) / Math.log(1.2);
}

/** Displayed percent for an Electron zoom level, clamped to the ladder range. */
export function zoomLevelToPercent(level: number): number {
  if (!Number.isFinite(level)) {
    return BROWSER_ZOOM_DEFAULT_PERCENT;
  }
  return clampBrowserZoomPercent(Math.round(100 * Math.pow(1.2, level)));
}

/**
 * One ladder rung up (direction 1) or down (-1) from `percent`. A percent
 * between rungs steps to the next rung in that direction.
 */
export function stepBrowserZoomPercent(percent: number, direction: 1 | -1): number {
  const current = clampBrowserZoomPercent(percent);
  if (direction === 1) {
    return BROWSER_ZOOM_LADDER_PERCENT.find((rung) => rung > current) ?? BROWSER_ZOOM_MAX_PERCENT;
  }
  for (let index = BROWSER_ZOOM_LADDER_PERCENT.length - 1; index >= 0; index--) {
    const rung = BROWSER_ZOOM_LADDER_PERCENT[index];
    if (rung < current) {
      return rung;
    }
  }
  return BROWSER_ZOOM_MIN_PERCENT;
}

/** Current zoom percent of one webview, or null when it cannot be read. */
export function getWebviewZoomPercent(target: BrowserFindZoomTarget | null): number | null {
  if (!target || typeof target.getZoomLevel !== "function") {
    return null;
  }
  try {
    return zoomLevelToPercent(target.getZoomLevel());
  } catch {
    return null;
  }
}

/**
 * Applies a zoom percent to one webview and returns the clamped percent, or
 * null when the webview cannot be commanded. Per-webContents isolation is
 * not a webview-element API: desktop main sets zoom mode "isolated" on the
 * guest WebContents at attach time (preparePaseoBrowserWebContents), so this
 * level stays on this pane's guest instead of propagating per origin.
 */
export function setWebviewZoomPercent(
  target: BrowserFindZoomTarget | null,
  percent: number,
): number | null {
  if (!target || typeof target.setZoomLevel !== "function") {
    return null;
  }
  const clamped = clampBrowserZoomPercent(percent);
  try {
    target.setZoomLevel(zoomPercentToLevel(clamped));
    return clamped;
  } catch {
    return null;
  }
}

/** Steps one webview's zoom one rung. Returns the new percent or null. */
export function stepWebviewZoomPercent(
  target: BrowserFindZoomTarget | null,
  direction: 1 | -1,
): number | null {
  const current = getWebviewZoomPercent(target);
  if (current === null) {
    return null;
  }
  return setWebviewZoomPercent(target, stepBrowserZoomPercent(current, direction));
}

/** Resets one webview's zoom to 100%. Returns 100 or null. */
export function resetWebviewZoomPercent(target: BrowserFindZoomTarget | null): number | null {
  return setWebviewZoomPercent(target, BROWSER_ZOOM_DEFAULT_PERCENT);
}
