import { useEffect, useState } from "react";
import {
  isMarkdownParserReady,
  preloadMarkdownParser as preloadEngineParser,
} from "react-native-enriched-markdown";

/**
 * Starts initializing the web Markdown WASM parser ahead of the first render.
 * Safe to call repeatedly and a no-op on native.
 */
export function preloadMarkdownParser(): void {
  void preloadEngineParser().catch(() => {
    // EnrichedMarkdownText renders a plain-text fallback if parser initialization fails.
  });
}

/**
 * True once synchronous Markdown parsing is available, so surfaces with a loading
 * skeleton can keep it visible instead of collapsing to an empty container while
 * WASM compiles on cold start.
 */
export function useMarkdownParserReady({ enabled = true }: { enabled?: boolean } = {}): boolean {
  const [ready, setReady] = useState(isMarkdownParserReady);
  useEffect(() => {
    if (!enabled || ready) return;
    if (isMarkdownParserReady()) {
      setReady(true);
      return;
    }
    let cancelled = false;
    void preloadEngineParser()
      .catch(() => {
        // Still resolve readiness so EnrichedMarkdownText can render its fallback.
      })
      .finally(() => {
        if (!cancelled) setReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, ready]);
  return ready;
}
