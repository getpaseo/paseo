import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { HighlightToken } from "@getpaseo/highlight/themes";

// Shared, theme-independent tokenization + lazy engine loader for syntax highlighting.
// Used by markdown code blocks, tool-call detail blocks (Edit diff / Write / Read),
// and the settings syntax preview. The @getpaseo/highlight engine (CodeMirror/Lezer)
// loads asynchronously on the first highlighted block of a session and is cached
// synchronously afterwards so subsequent blocks highlight on their very first render.

export interface KeyedToken {
  key: string;
  token: HighlightToken;
}

export interface KeyedLine {
  key: string;
  tokens: KeyedToken[];
}

export interface HighlightEngine {
  highlightCode: typeof import("@getpaseo/highlight").highlightCode;
  highlightCodeInSteps: typeof import("@getpaseo/highlight").highlightCodeInSteps;
  isLanguageSupported: typeof import("@getpaseo/highlight").isLanguageSupported;
  getLanguageForFile: typeof import("@getpaseo/highlight").getLanguageForFile;
  createCodeMirrorHighlightStyle: typeof import("@getpaseo/highlight").createCodeMirrorHighlightStyle;
}

export interface HighlightEngineLoader {
  isReady: () => boolean;
  getEngine: () => HighlightEngine | null;
  isLanguageSupported: (filename: string) => boolean;
  ensureLoaded: () => Promise<HighlightEngine | null>;
  subscribe: (listener: () => void) => () => void;
  tokenizeToLines: (code: string, filename: string | null) => HighlightToken[][] | null;
  highlightToKeyedLines: (code: string, filename: string | null) => KeyedLine[] | null;
}

// Above this, highlighting a whole document on the main thread risks a visible
// stall when a large Read/Write block is expanded. Callers fall back to plain
// monospace text. Generous enough to cover the vast majority of real blocks.
export const MAX_HIGHLIGHT_CHARS = 100_000;
const MAX_CACHE_ENTRIES = 200;

export function canHighlightText(
  code: string,
  filename: string | null | undefined,
): filename is string {
  return Boolean(filename) && code.length > 0 && code.length <= MAX_HIGHLIGHT_CHARS;
}

class LRUCache<K, V> {
  private readonly map = new Map<K, V>();
  constructor(private readonly max: number) {}

  get(key: K): V | undefined {
    const value = this.map.get(key);
    if (value === undefined) return undefined;
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) this.map.delete(key);
    else if (this.map.size >= this.max) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    this.map.set(key, value);
  }
}

function toKeyedLine(tokens: HighlightToken[], lineIndex: number): KeyedLine {
  return {
    key: `line-${lineIndex}`,
    tokens: tokens.map((token, tokenIndex) => ({
      key: `${lineIndex}-${tokenIndex}`,
      token,
    })),
  };
}

export function plainToKeyedLines(code: string): KeyedLine[] | null {
  if (code.length > MAX_HIGHLIGHT_CHARS) return null;
  return code.split("\n").map((line, index) => toKeyedLine([{ text: line, style: null }], index));
}

export function createHighlightEngineLoader(
  loadEngine: () => Promise<HighlightEngine>,
): HighlightEngineLoader {
  let engine: HighlightEngine | null = null;
  let pendingLoad: Promise<HighlightEngine | null> | null = null;
  const listeners = new Set<() => void>();
  const tokenizationCache = new LRUCache<string, HighlightToken[][]>(MAX_CACHE_ENTRIES);

  const isReady = (): boolean => engine !== null;

  const getEngine = (): HighlightEngine | null => engine;

  const isLanguageSupported = (filename: string): boolean =>
    engine ? engine.isLanguageSupported(filename) : false;

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const ensureLoaded = (): Promise<HighlightEngine | null> => {
    if (engine !== null) return Promise.resolve(engine);
    if (pendingLoad !== null) return pendingLoad;

    pendingLoad = loadEngine().then(
      (loaded) => {
        engine = loaded;
        pendingLoad = null;
        for (const listener of Array.from(listeners)) {
          listener();
        }
        return loaded;
      },
      (error) => {
        pendingLoad = null;
        console.error("[highlight] Failed to load syntax highlighting engine", error);
        return null;
      },
    );
    return pendingLoad;
  };

  // Tokenize `code` to per-line tokens, cached. Returns null when the engine is not
  // loaded yet, the filename is absent, the input exceeds the size cap, or parsing throws.
  const tokenizeToLines = (code: string, filename: string | null): HighlightToken[][] | null => {
    if (!engine || !filename) return null;
    if (code.length > MAX_HIGHLIGHT_CHARS) return null;
    const cacheKey = `${filename.length}:${filename}${code}`;
    const cached = tokenizationCache.get(cacheKey);
    if (cached) return cached;
    let lines: HighlightToken[][];
    try {
      lines = engine.highlightCode(code, filename);
    } catch {
      return null;
    }
    tokenizationCache.set(cacheKey, lines);
    return lines;
  };

  const highlightToKeyedLines = (code: string, filename: string | null): KeyedLine[] | null => {
    const lines = tokenizeToLines(code, filename);
    return lines ? lines.map(toKeyedLine) : null;
  };

  return {
    isReady,
    getEngine,
    isLanguageSupported,
    ensureLoaded,
    subscribe,
    tokenizeToLines,
    highlightToKeyedLines,
  };
}

const noopSubscribe = () => () => {};
const returnNull = (): HighlightEngine | null => null;

const defaultHighlightLoader = createHighlightEngineLoader(async () => {
  const mod = await import("@getpaseo/highlight");
  return {
    highlightCode: mod.highlightCode,
    highlightCodeInSteps: mod.highlightCodeInSteps,
    isLanguageSupported: mod.isLanguageSupported,
    getLanguageForFile: mod.getLanguageForFile,
    createCodeMirrorHighlightStyle: mod.createCodeMirrorHighlightStyle,
  };
});

export function useHighlightEngine(enabled = true): HighlightEngine | null {
  const subscribe =
    enabled && !defaultHighlightLoader.isReady() ? defaultHighlightLoader.subscribe : noopSubscribe;
  const getSnapshot = enabled ? defaultHighlightLoader.getEngine : returnNull;
  const engine = useSyncExternalStore(subscribe, getSnapshot, returnNull);

  useEffect(() => {
    if (enabled && !defaultHighlightLoader.isReady()) {
      void defaultHighlightLoader.ensureLoaded();
    }
  }, [enabled]);

  return engine;
}

export function useKeyedHighlightedLines(
  code: string,
  filename: string | null | undefined,
): KeyedLine[] | null {
  const eligible = canHighlightText(code, filename);
  const engine = useHighlightEngine(eligible);
  return useMemo(
    () =>
      engine && eligible ? defaultHighlightLoader.highlightToKeyedLines(code, filename) : null,
    [code, eligible, engine, filename],
  );
}

export const getHighlightEngine = defaultHighlightLoader.getEngine;
export const ensureHighlightEngineLoaded = defaultHighlightLoader.ensureLoaded;
export const tokenizeToLines = defaultHighlightLoader.tokenizeToLines;
export const highlightToKeyedLines = defaultHighlightLoader.highlightToKeyedLines;
