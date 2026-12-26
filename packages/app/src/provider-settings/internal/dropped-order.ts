/**
 * `rows` in the order their IDs were dropped in. A row listed since the drop keeps its place at the
 * end.
 */
export function arrangeAsDropped<Row extends { id: string }>(
  rows: Row[],
  providerIds: string[],
): Row[] {
  const place = new Map(providerIds.map((id, index) => [id, index]));
  const placeOf = (row: Row) => place.get(row.id) ?? place.size;
  // Hermes has no `toSorted`.
  return [...rows].sort((left, right) => placeOf(left) - placeOf(right));
}
