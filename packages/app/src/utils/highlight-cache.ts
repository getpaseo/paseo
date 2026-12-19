import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { HighlightToken } from "@getpaseo/highlight/themes";
import { loadHighlightEngine } from "./highlight-engine";

// Shared, theme-independent tokenization + lazy engine loader for syntax highlighting.
// Used by markdown code blocks and tool-call detail blocks (Edit diff / Write / Read).
// The engine loads asynchronously on the first highlighted block of a session and is cached
// synchronously afterwards so subsequent blocks highlight on their very first render.
// Each platform's `highlight-engine` file says which engine that is.

export interface KeyedToken {
  key: string;
  token: HighlightToken;
}

export interface KeyedLine {
  key: string;
  tokens: KeyedToken[];
}

/**
 * One step of a stepped highlight: work done (`undefined`), lines to show so far, or work going on
 * off the JavaScript thread, to be waited for before the next step.
 */
export type HighlightStep = HighlightToken[][] | Promise<void> | undefined;

export interface HighlightEngine {
  highlightCode: typeof import("@getpaseo/highlight").highlightCode;
  highlightCodeInSteps: (
    code: string,
    filename: string,
    options?: { firstLines?: number },
  ) => Generator<HighlightStep, HighlightToken[][], void>;
  isLanguageSupported: typeof import("@getpaseo/highlight").isLanguageSupported;
}

export interface HighlightEngineLoader {
  isReady: () => boolean;
  getEngine: () => HighlightEngine | null;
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

function canHighlightText(code: string, filename: string | null | undefined): filename is string {
  const hasFilename = Boolean(filename);
  const hasCode = code.length > 0;
  const fitsHighlightLimit = code.length <= MAX_HIGHLIGHT_CHARS;
  return hasFilename && hasCode && fitsHighlightLimit;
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

  function isReady(): boolean {
    return engine !== null;
  }

  function getEngine(): HighlightEngine | null {
    return engine;
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function ensureLoaded(): Promise<HighlightEngine | null> {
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
  }

  // Tokenize `code` to per-line tokens, cached. Returns null when the engine is not
  // loaded yet, the filename is absent, or the input exceeds the size cap.
  function tokenizeToLines(code: string, filename: string | null): HighlightToken[][] | null {
    if (!engine || !filename) return null;
    if (code.length > MAX_HIGHLIGHT_CHARS) return null;
    const cacheKey = `${filename.length}:${filename}${code}`;
    const cached = tokenizationCache.get(cacheKey);
    if (cached) return cached;
    const lines = engine.highlightCode(code, filename);
    tokenizationCache.set(cacheKey, lines);
    return lines;
  }

  function highlightToKeyedLines(code: string, filename: string | null): KeyedLine[] | null {
    const lines = tokenizeToLines(code, filename);
    return lines ? lines.map(toKeyedLine) : null;
  }

  return {
    isReady,
    getEngine,
    ensureLoaded,
    subscribe,
    tokenizeToLines,
    highlightToKeyedLines,
  };
}

function noop(): void {}

function noopSubscribe(): () => void {
  return noop;
}

function returnNull(): HighlightEngine | null {
  return null;
}

export const highlightEngineLoader = createHighlightEngineLoader(loadHighlightEngine);

export function useHighlightEngine({
  enabled = true,
}: { enabled?: boolean } = {}): HighlightEngine | null {
  const subscribe =
    enabled && !highlightEngineLoader.isReady() ? highlightEngineLoader.subscribe : noopSubscribe;
  const getSnapshot = enabled ? highlightEngineLoader.getEngine : returnNull;
  const engine = useSyncExternalStore(subscribe, getSnapshot, returnNull);

  useEffect(() => {
    if (enabled && !highlightEngineLoader.isReady()) {
      void highlightEngineLoader.ensureLoaded();
    }
  }, [enabled]);

  return engine;
}

export function useKeyedHighlightedLines(
  code: string,
  filename: string | null | undefined,
): KeyedLine[] | null {
  const eligible = canHighlightText(code, filename);
  const engine = useHighlightEngine({ enabled: eligible });
  return useMemo(() => {
    if (!engine || !eligible) return null;
    return highlightEngineLoader.highlightToKeyedLines(code, filename);
  }, [code, eligible, engine, filename]);
}

export const tokenizeToLines = highlightEngineLoader.tokenizeToLines;
