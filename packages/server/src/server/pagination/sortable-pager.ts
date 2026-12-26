import {
  CursorError,
  type CursorSortValue,
  type DecodedCursor,
  decodeCursor,
  encodeCursor,
} from "./cursor.js";

export interface SortSpec<K extends string> {
  key: K;
  direction: "asc" | "desc";
}

export interface SortablePagerConfig<TItem, K extends string> {
  validKeys: readonly K[];
  defaultSort: readonly SortSpec<K>[];
  label: string;
  getId: (item: TItem) => string;
  getSortValue: (item: TItem, key: K) => CursorSortValue;
}

export class SortablePager<TItem, K extends string> {
  constructor(private readonly config: SortablePagerConfig<TItem, K>) {}

  normalizeSort(sort: readonly SortSpec<K>[] | undefined): SortSpec<K>[] {
    if (!sort || sort.length === 0) {
      return [...this.config.defaultSort];
    }
    const deduped: SortSpec<K>[] = [];
    const seen = new Set<string>();
    for (const entry of sort) {
      if (seen.has(entry.key)) {
        continue;
      }
      seen.add(entry.key);
      deduped.push(entry);
    }
    return deduped.length > 0 ? deduped : [...this.config.defaultSort];
  }

  compare(left: TItem, right: TItem, sort: readonly SortSpec<K>[]): number {
    return compareRows(
      sort,
      this.config.getId(left),
      this.config.getId(right),
      (key) => this.config.getSortValue(left, key),
      (key) => this.config.getSortValue(right, key),
    );
  }

  sorted<T extends TItem>(items: readonly T[], sort: readonly SortSpec<K>[]): T[] {
    // Store a scalar for the common single-key sort.
    const rows = items.map((item) => ({
      item,
      id: this.config.getId(item),
      values:
        sort.length === 1
          ? this.config.getSortValue(item, sort[0]!.key)
          : sort.map(({ key }) => this.config.getSortValue(item, key)),
    }));
    rows.sort((a, b) =>
      compareRows(
        sort,
        a.id,
        b.id,
        (_, i) => cachedValue(a.values, i),
        (_, i) => cachedValue(b.values, i),
      ),
    );
    return rows.map(({ item }) => item);
  }
  compareWithCursor(item: TItem, cursor: DecodedCursor<K>, sort: readonly SortSpec<K>[]): number {
    return compareRows(
      sort,
      this.config.getId(item),
      cursor.id,
      (key) => this.config.getSortValue(item, key),
      (key) => cursor.values[key] ?? null,
    );
  }

  encode(item: TItem, sort: readonly SortSpec<K>[]): string {
    return encodeCursor(item, sort, this.config.getId, this.config.getSortValue);
  }

  decode(token: string, sort: readonly SortSpec<K>[]): DecodedCursor<K> {
    return decodeCursor(token, sort, this.config.validKeys, this.config.label);
  }
}

export { CursorError };

export function compareValues(left: CursorSortValue, right: CursorSortValue): number {
  if (left === right) {
    return 0;
  }
  if (left === null) {
    return -1;
  }
  if (right === null) {
    return 1;
  }
  if (typeof left === "number" && typeof right === "number") {
    return left < right ? -1 : 1;
  }
  return String(left).localeCompare(String(right));
}

function cachedValue(values: CursorSortValue | CursorSortValue[], index: number) {
  return Array.isArray(values) ? values[index]! : values;
}
function compareRows<K extends string>(
  sort: readonly SortSpec<K>[],
  leftId: string,
  rightId: string,
  left: (key: K, index: number) => CursorSortValue,
  right: (key: K, index: number) => CursorSortValue,
) {
  for (let i = 0; i < sort.length; i++) {
    const { key, direction } = sort[i]!;
    const order = compareValues(left(key, i), right(key, i));
    if (order !== 0) return direction === "asc" ? order : -order;
  }
  return leftId.localeCompare(rightId);
}
