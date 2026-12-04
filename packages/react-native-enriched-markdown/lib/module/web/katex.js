"use strict";

let loadedKatex = null;
let katexLoadPromise = null;
let styleLoader = null;
let styleLoadPromise = null;
function ensureKaTeXStyles() {
  if (!styleLoader) return Promise.resolve();
  if (!styleLoadPromise) {
    styleLoadPromise = Promise.resolve(styleLoader()).catch(() => {
      styleLoadPromise = null;
    });
  }
  return styleLoadPromise;
}

/** Synchronously returns the cached KaTeX instance once loaded, or null. */
export function getLoadedKaTeX() {
  return loadedKatex;
}

/** Registers a lazy stylesheet loader invoked alongside KaTeX loading. */
export function registerKaTeXStyleLoader(loader) {
  styleLoader = loader;
  styleLoadPromise = null;
}

/** Lazily loads KaTeX and any registered stylesheet. Resolves to null if unavailable. */
export function loadKaTeX() {
  if (loadedKatex) {
    return ensureKaTeXStyles().then(() => loadedKatex);
  }
  if (!katexLoadPromise) {
    katexLoadPromise = Promise.all([import('katex'), ensureKaTeXStyles()]).then(([mod]) => {
      const candidate = mod?.default ?? mod;
      if (typeof candidate?.renderToString === 'function') {
        loadedKatex = candidate;
        return candidate;
      }
      return null;
    }).catch(() => {
      // katex not installed or failed to load — math rendering will be skipped
      katexLoadPromise = null;
      return null;
    });
  }
  return katexLoadPromise;
}
//# sourceMappingURL=katex.js.map
