import type { ChatFindOperations } from "./model";
import { occurrenceWithin, revealWhenDrawn } from "./reveal";
import type { ChatFindProps } from "./types";
import { findMessageMatches, findMessageRows, findRenderedMatches } from "./ranges.web";

interface ViewportInput {
  getBindings(): Pick<ChatFindProps, "viewportRef" | "revealLoadedMessage" | "visibleMessageIds">;
  getRoot(): HTMLElement | null;
  highlightName: string;
}

function rowOf(range: Range): HTMLElement | null {
  return range.startContainer.parentElement?.closest<HTMLElement>("[data-history-row-id]") ?? null;
}

export function createFindViewport({
  getBindings,
  getRoot,
  highlightName,
}: ViewportInput): Pick<ChatFindOperations, "reveal" | "clear"> {
  return {
    clear() {
      CSS.highlights.delete(highlightName);
    },
    // The source message owns navigation; the rendered occurrence owns its position.
    reveal(messageId, query, occurrence, signal) {
      let started = false;
      return revealWhenDrawn({
        messageId,
        signal,
        getBindings,
        nextFrame: (callback) => {
          requestAnimationFrame(callback);
        },
        now: () => performance.now(),
        immediately: false,
        attempt({ viewportRef }) {
          if (!started) {
            viewportRef.current?.scrollToMessage(messageId);
            started = true;
          }
          const rows = findMessageRows(getRoot(), messageId);
          if (!rows.some((row) => row.getBoundingClientRect().height)) return null;
          if (rows.some((row) => row.querySelector('[aria-busy="true"]'))) return null;
          const ranges = findMessageMatches(getRoot(), messageId, query);
          const index = occurrenceWithin(occurrence, ranges.length);
          const range = ranges[index];
          if (!range) return { occurrence: 0, count: 0 };
          // The settle loop re-resolves the range every frame because scrolling
          // invalidates it. Re-counting the whole message would let a row mounting or
          // unmounting mid-scroll shift which occurrence a fixed index names, so the
          // occurrence is pinned to its own row for the rest of this reveal.
          const row = rowOf(range);
          const indexInRow = ranges
            .slice(0, index)
            .filter((earlier) => rowOf(earlier) === row).length;
          viewportRef.current?.scrollToMessage(messageId, {
            signal,
            region() {
              const rowId = row?.dataset.historyRowId;
              const selected = row ? findRenderedMatches(row, query)[indexInRow] : undefined;
              if (!row || !rowId || !selected) return null;
              CSS.highlights.set(highlightName, new Highlight(selected));
              const match = selected.getBoundingClientRect();
              const top = match.top - row.getBoundingClientRect().top;
              return { rowId, top, height: match.height };
            },
          });
          CSS.highlights.set(highlightName, new Highlight(range));
          return { occurrence: index, count: ranges.length };
        },
      });
    },
  };
}
