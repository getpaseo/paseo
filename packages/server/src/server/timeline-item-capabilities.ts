/**
 * COMPAT(timelineCompactionCancelled): added in v0.23.0, remove after 2027-06-30 once client floor >= v0.23.0.
 *
 * Older clients validate a compaction timeline item's `status` as `loading | completed` and drop a
 * `cancelled` outcome, leaving the loading marker open. Capable clients receive `cancelled`; older
 * ones receive the pre-change `completed` outcome so the loading row still closes.
 */
export function timelineItemForClient<T extends { type: string }>(
  item: T,
  supportsCancelledCompaction: boolean,
): T {
  if (item.type !== "compaction") return item;
  if ((item as { status?: unknown }).status !== "cancelled" || supportsCancelledCompaction) {
    return item;
  }
  return { ...item, status: "completed" };
}
