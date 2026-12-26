export interface InspectRow {
  key: string;
  value: string;
  isId?: boolean;
}

export function inspectId(row: InspectRow): string | null {
  return row.isId ? row.value : null;
}
