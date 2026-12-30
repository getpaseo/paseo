export interface NewTabNavigableRow {
  id: string;
  disabled: boolean;
}

export interface NewTabPointerPoint {
  x: number;
  y: number;
}

export function findFirstEnabledRowId(rows: readonly NewTabNavigableRow[]): string | null {
  return rows.find((row) => !row.disabled)?.id ?? null;
}

export function findLastEnabledRowId(rows: readonly NewTabNavigableRow[]): string | null {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row && !row.disabled) return row.id;
  }
  return null;
}

export function stepEnabledRowId(
  rows: readonly NewTabNavigableRow[],
  currentId: string | null,
  direction: 1 | -1,
): string | null {
  const enabled = rows.filter((row) => !row.disabled);
  if (enabled.length === 0) return null;
  const currentIndex = currentId === null ? -1 : enabled.findIndex((row) => row.id === currentId);
  if (currentIndex < 0) {
    return direction > 0 ? enabled[0]!.id : enabled[enabled.length - 1]!.id;
  }
  const nextIndex = (currentIndex + direction + enabled.length) % enabled.length;
  return enabled[nextIndex]!.id;
}

export function hasPointerMoved(
  previous: NewTabPointerPoint | null,
  next: NewTabPointerPoint,
): boolean {
  if (!previous) return true;
  return previous.x !== next.x || previous.y !== next.y;
}
