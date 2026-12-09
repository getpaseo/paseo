import { useVirtualizer } from "@tanstack/react-virtual";
import { useCallback, useLayoutEffect, useRef, useMemo, type CSSProperties } from "react";
import {
  MarkdownPreviewRow,
  estimateMarkdownChunkHeight,
  type VirtualizedMarkdownPreviewProps,
} from "./virtualized-shared";

const scrollStyle: CSSProperties = {
  flex: 1,
  minHeight: 0,
  overflowY: "auto",
  overflowAnchor: "none",
};
const rowStyle: CSSProperties = { position: "absolute", top: 0, left: 0, width: "100%" };

export function VirtualizedMarkdownPreview({
  chunks,
  onReady,
  ...props
}: VirtualizedMarkdownPreviewProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const ready = useRef(false);
  const anchor = useRef<{
    chunks: typeof chunks;
    key: string | number | bigint;
    offset: number;
  } | null>(null);
  const getItemKey = useCallback((index: number) => chunks[index].key, [chunks]);
  const virtualizer = useVirtualizer({
    count: chunks.length,
    getScrollElement: () => scrollRef.current,
    getItemKey,
    estimateSize: (index) => estimateMarkdownChunkHeight(chunks[index].text),
    overscan: 3,
  });
  const items = virtualizer.getVirtualItems();
  useLayoutEffect(() => {
    const previous = anchor.current;
    if (previous && previous.chunks !== chunks) {
      const index = chunks.findIndex((chunk) => chunk.key === previous.key);
      const measurement = virtualizer.measurementsCache[index];
      if (measurement) virtualizer.scrollToOffset(measurement.start + previous.offset);
    }
    const offset = scrollRef.current?.scrollTop ?? 0;
    const firstVisible = virtualizer.getVirtualItems().find((item) => item.end > offset);
    if (firstVisible) {
      anchor.current = { chunks, key: firstVisible.key, offset: offset - firstVisible.start };
      if (!ready.current) {
        ready.current = true;
        onReady();
      }
    }
  });
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    let width = element.clientWidth;
    const observer = new ResizeObserver(() => {
      if (element.clientWidth > 0 && element.clientWidth !== width) {
        width = element.clientWidth;
        // Offscreen measurements were made at the old wrapping width as well.
        virtualizer.measure();
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [virtualizer]);
  const totalSize = virtualizer.getTotalSize();
  const spacerStyle = useMemo<CSSProperties>(
    () => ({ height: totalSize, position: "relative", width: "100%" }),
    [totalSize],
  );
  return (
    <div ref={scrollRef} data-testid="markdown-preview-scroll" style={scrollStyle}>
      <div style={spacerStyle}>
        {items.map((item) => (
          <VirtualRow
            key={item.key}
            {...props}
            index={item.index}
            start={item.start}
            text={chunks[item.index].text}
            measureElement={virtualizer.measureElement}
          />
        ))}
      </div>
    </div>
  );
}

function VirtualRow({
  index,
  start,
  text,
  measureElement,
  ...props
}: Omit<VirtualizedMarkdownPreviewProps, "chunks" | "onReady"> & {
  index: number;
  start: number;
  text: string;
  measureElement: (node: HTMLDivElement | null) => void;
}) {
  const style = useMemo(() => ({ ...rowStyle, transform: `translateY(${start}px)` }), [start]);
  return (
    <div data-index={index} data-testid="markdown-preview-chunk" ref={measureElement} style={style}>
      <MarkdownPreviewRow {...props} text={text} index={index} />
    </div>
  );
}
