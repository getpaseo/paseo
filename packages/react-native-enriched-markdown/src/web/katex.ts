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

function ensureKaTeXStyles(): Promise<void> {
  if (!styleLoader) return Promise.resolve();
  if (!styleLoadPromise) {
    styleLoadPromise = Promise.resolve(styleLoader()).catch(() => {
      styleLoadPromise = null;
    });
  }
  return styleLoadPromise;
}

/** Synchronously returns the cached KaTeX instance once loaded, or null. */
export function getLoadedKaTeX(): KaTeXInstance | null {
  return loadedKatex;
}

/** Registers a lazy stylesheet loader invoked alongside KaTeX loading. */
export function registerKaTeXStyleLoader(
  loader: () => Promise<void> | void
): void {
  styleLoader = loader;
  styleLoadPromise = null;
}

/** Lazily loads KaTeX and any registered stylesheet. Resolves to null if unavailable. */
export function loadKaTeX(): Promise<KaTeXInstance | null> {
  if (loadedKatex) {
    return ensureKaTeXStyles().then(() => loadedKatex);
  }
  if (!katexLoadPromise) {
    katexLoadPromise = Promise.all([import('katex'), ensureKaTeXStyles()])
      .then(([mod]) => {
        const candidate = (mod?.default ?? mod) as KaTeXInstance | null;
        if (typeof candidate?.renderToString === 'function') {
          loadedKatex = candidate;
          return candidate;
        }
        return null;
      })
      .catch(() => {
        // katex not installed or failed to load — math rendering will be skipped
        katexLoadPromise = null;
        return null;
      });
  }
  return katexLoadPromise;
}
