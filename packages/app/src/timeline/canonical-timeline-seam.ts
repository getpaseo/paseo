import {
  hydrateTimelineUnits,
  isPositioned,
  type MaterializeTimelineUnitsInput,
  type ProjectedRow,
} from "@/timeline/projected-rows";
import type { StreamItem } from "@/types/stream";

// COMPAT(canonicalTimelineSeam): added in v0.22.5, remove after 2027-06-26 once every
// supported host answers with whole rows.

/** Materializes raw deltas from hosts that answer with `projection: "canonical"`. */
export function materializeLegacyCanonicalUnits(
  input: MaterializeTimelineUnitsInput,
): ProjectedRow[] {
  return hydrateTimelineUnits(input, { anchored: false }).map((item) => ({
    item,
    sourceSeqRanges: [{ startSeq: item.timelineCursor.anchorSeq, endSeq: item.timelineCursor.seq }],
  }));
}

/** Joins a split reply when a legacy `before` page ends inside the first loaded assistant row. */
export function mergeLegacyCanonicalAssistantSeam(
  olderRows: ProjectedRow[],
  loaded: readonly StreamItem[],
): ProjectedRow[] {
  const older = olderRows.at(-1);
  if (older?.item.kind !== "assistant_message") return olderRows;
  const { epoch, seq, anchorSeq } = older.item.timelineCursor;
  const newer = loaded
    .filter(isPositioned)
    .find(({ timelineCursor: c }) => c.epoch === epoch && c.anchorSeq === seq + 1);
  if (newer?.kind !== "assistant_message" || newer.turnId !== older.item.turnId) return olderRows;
  if (newer.messageId !== undefined && newer.messageId !== older.item.messageId) return olderRows;
  const { seq: endSeq } = newer.timelineCursor;
  return [
    ...olderRows.slice(0, -1),
    {
      item: {
        ...newer,
        messageId: older.item.messageId,
        text: `${older.item.text}${newer.text}`,
        timelineCursor: { epoch, seq: endSeq, anchorSeq },
      },
      sourceSeqRanges: [{ startSeq: anchorSeq, endSeq }],
    },
  ];
}
