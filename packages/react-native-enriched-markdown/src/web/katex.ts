export interface KaTeXRenderOptions {
  displayMode?: boolean;
  throwOnError?: boolean;
  trust?: boolean;
  maxSize?: number;
  maxExpand?: number;
  strict?: boolean | 'ignore' | 'warn' | 'error';
  output?: 'html' | 'mathml' | 'htmlAndMathml';
}

export interface KaTeXInstance {
  renderToString(expression: string, options?: KaTeXRenderOptions): string;
}

let loadedKatex: KaTeXInstance | null = null;
let katexLoadPromise: Promise<KaTeXInstance | null> | null = null;
let styleLoader: (() => Promise<void> | void) | null = null;
let styleLoadPromise: Promise<void> | null = null;
let stylesReady = true;

function ensureKaTeXStyles(): Promise<void> {
  if (!styleLoader) {
    stylesReady = true;
    return Promise.resolve();
  }
  if (!styleLoadPromise) {
    styleLoadPromise = Promise.resolve()
      .then(() => styleLoader!())
      .then(() => {
        stylesReady = true;
      })
      .catch((error) => {
        styleLoadPromise = null;
        stylesReady = false;
        throw error;
      });
  }
  return styleLoadPromise;
}

/** Synchronously returns the cached KaTeX instance once loaded and styled, or null. */
export function getLoadedKaTeX(): KaTeXInstance | null {
  return loadedKatex && stylesReady ? loadedKatex : null;
}

/** Registers a lazy stylesheet loader invoked alongside KaTeX loading. */
export function registerKaTeXStyleLoader(
  loader: () => Promise<void> | void
): void {
  styleLoader = loader;
  styleLoadPromise = null;
  katexLoadPromise = null;
  stylesReady = false;
}

/** Lazily loads KaTeX and any registered stylesheet. Resolves to null if unavailable. */
export function loadKaTeX(): Promise<KaTeXInstance | null> {
  if (loadedKatex && stylesReady) {
    return Promise.resolve(loadedKatex);
  }
  if (!katexLoadPromise) {
    katexLoadPromise = Promise.all([
      loadedKatex ? Promise.resolve({ default: loadedKatex }) : import('katex'),
      ensureKaTeXStyles(),
    ])
      .then(([mod]) => {
        const candidate = (mod?.default ?? mod) as KaTeXInstance | null;
        if (typeof candidate?.renderToString === 'function') {
          loadedKatex = candidate;
          return candidate;
        }
        katexLoadPromise = null;
        return null;
      })
      .catch(() => {
        // katex or its stylesheet failed to load — fall back to raw LaTeX and allow retry
        katexLoadPromise = null;
        return null;
      });
  }
  return katexLoadPromise;
}
