import { selectTimelinePage } from "../agent/timeline/testing.js";
import { TimelineProjection, type TimelineProjectionEntry } from "../agent/timeline-projection.js";
import type { TimelineProjectionModule } from "./timeline-projection-contract.js";

/** Names every option, so the compiler rejects one the daemon renamed or dropped. */
export const createTestTimelineProjection: TimelineProjectionModule["createTestTimelineProjection"] =
  (provider) => {
    const projection = new TimelineProjection();
    const named = (entry: TimelineProjectionEntry) => ({
      ...entry,
      provider: entry.provider ?? provider,
    });
    return {
      append: ({ seq, timestamp, turnId, item }) => {
        const { seqStart } = projection.append({ seq, timestamp, turnId, item });
        return { seqStart };
      },
      retire: ({ seq, retireFromSeq }) => {
        projection.retire({ seq, retireFromSeq });
      },
      selectPage: ({ direction, limit, wholeTurns, cursorSeq, bounds }) => {
        const page = selectTimelinePage(projection.pageSource(), {
          direction,
          limit,
          wholeTurns,
          cursorSeq,
          bounds,
        });
        return { ...page, entries: page.entries.map(named) };
      },
    };
  };
