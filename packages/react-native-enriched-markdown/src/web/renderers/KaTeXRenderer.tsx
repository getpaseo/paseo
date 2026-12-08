import { useMemo, type CSSProperties } from 'react';
import type { KaTeXInstance } from '../katex';

interface KaTeXRendererProps {
  content: string;
  katex: KaTeXInstance | null;
  displayMode: boolean;
  style: CSSProperties;
}

const KATEX_RENDER_CACHE_LIMIT = 256;
const renderCacheByInstance = new WeakMap<KaTeXInstance, Map<string, string>>();

function renderKaTeXHtml(
  katex: KaTeXInstance,
  content: string,
  displayMode: boolean
): string | null {
  let cache = renderCacheByInstance.get(katex);
  if (!cache) {
    cache = new Map<string, string>();
    renderCacheByInstance.set(katex, cache);
  }

  const key = `${displayMode ? 1 : 0}:${content}`;
  const cached = cache.get(key);
  if (cached !== undefined) {
    cache.delete(key);
    cache.set(key, cached);
    return cached;
  }

  try {
    const html = katex.renderToString(content, {
      output: 'htmlAndMathml',
      displayMode,
      throwOnError: false,
      trust: false,
      maxSize: 20,
      maxExpand: 1000,
      strict: 'ignore',
    });
    if (cache.size >= KATEX_RENDER_CACHE_LIMIT) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) {
        cache.delete(oldestKey);
      }
    }
    cache.set(key, html);
    return html;
  } catch {
    return null;
  }
}

export function KaTeXRenderer({
  content,
  katex,
  displayMode,
  style,
}: KaTeXRendererProps) {
  const delimiter = displayMode ? '$$' : '$';
  const mathSource = displayMode
    ? `$$\n${content.trim()}\n$$`
    : `$${content}$`;

  const html = useMemo(() => {
    if (!katex) return null;
    return renderKaTeXHtml(katex, content, displayMode);
  }, [katex, content, displayMode]);

  const displayStyle: CSSProperties = displayMode
    ? {
        ...style,
        display: 'block',
        maxWidth: '100%',
        overflowX: 'auto',
        overflowY: 'hidden',
        boxSizing: 'border-box',
        ...(html ? null : { whiteSpace: 'pre-wrap' }),
      }
    : style;

  if (!html) {
    return (
      <span
        role="math"
        aria-label={content}
        data-display={displayMode ? 'block' : 'inline'}
        data-math-source={mathSource}
        style={displayStyle}
      >
        {`${delimiter}${content}${delimiter}`}
      </span>
    );
  }

  return (
    <span
      role="math"
      aria-label={content}
      data-display={displayMode ? 'block' : 'inline'}
      data-math-source={mathSource}
      style={displayStyle}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
