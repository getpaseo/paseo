// Count is projected timeline items, not delta chunks. Fetch responses never return
// tool lifecycle deltas; `sourceSeqRanges` maps projected items back to source seqs.
export const TIMELINE_FETCH_PAGE_SIZE = 40;

// Whole turns can exceed this projected item target.
export const TIMELINE_TAIL_TARGET = 20;
