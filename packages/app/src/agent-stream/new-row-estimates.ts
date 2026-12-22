interface EstimatedRow {
  id: string;
  kind: string;
}

export interface NewRowEstimates<Row extends EstimatedRow> {
  /**
   * Called with every row list. A row whose id the previous list did not have is new, unless it sits
   * ahead of every row that list had.
   */
  noteRows: (rows: readonly Row[]) => void;
  /** Estimated size of an unmeasured new row, or undefined to use the list's average for its type. */
  estimate: (row: Row) => number | undefined;
  /** A row can change kind under the same id (a thought becomes a tool call); its current kind counts. */
  noteMeasured: (row: Row, size: number) => void;
}

// A row that enters the list inside it or at its end is a streamed row or a tool call an expanded
// summary reveals. Its first measured size is close to constant per kind: one line of text, a tool
// call header, a thought line. So a new row is estimated at the first measured size of the last new
// row of its kind, and is laid out near its real size before it is measured. The list's average for a
// type is the size of whole turns and is far off for these. Rows of the first list are not new; they
// keep the average until measured. Neither are rows mounted ahead of the list (history paged in, or
// the rest of a list that opened on its tail): they are finished messages, whose sizes say nothing
// about what streams in next.
export function createNewRowEstimates<Row extends EstimatedRow>(): NewRowEstimates<Row> {
  let previousRowIds: ReadonlySet<string> | null = null;
  const unmeasuredRowIds = new Set<string>();
  const firstSizeByKind = new Map<string, number>();

  return {
    noteRows(rows) {
      const rowIds = new Set(rows.map((row) => row.id));
      if (previousRowIds) {
        const known = previousRowIds;
        // With no row in common there is no start to be ahead of, and every row is new.
        const firstKnown = Math.max(
          0,
          rows.findIndex((row) => known.has(row.id)),
        );
        for (const row of rows.slice(firstKnown)) {
          if (!known.has(row.id)) unmeasuredRowIds.add(row.id);
        }
      }
      for (const rowId of unmeasuredRowIds) {
        if (!rowIds.has(rowId)) unmeasuredRowIds.delete(rowId);
      }
      previousRowIds = rowIds;
    },
    estimate(row) {
      return unmeasuredRowIds.has(row.id) ? firstSizeByKind.get(row.kind) : undefined;
    },
    noteMeasured(row, size) {
      if (!unmeasuredRowIds.delete(row.id)) return;
      firstSizeByKind.set(row.kind, size);
    },
  };
}
