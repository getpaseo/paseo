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
  /** String comparator for string sort keys and `id` tie-breaking. Defaults to `localeCompare`. */
  compareStrings?: (left: string, right: string) => number;
}

/** Matches SQLite's built-in ASCII-only `LOWER()`. */
export function toSqliteAsciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
}

/** Matches SQLite's `BINARY` UTF-8 byte order (identical to Unicode code-point order). */
export function compareUtf8Binary(left: string, right: string): number {
  if (left === right) return 0;
  const minLen = Math.min(left.length, right.length);
  for (let i = 0; i < minLen; i++) {
    const a = left.charCodeAt(i);
    const b = right.charCodeAt(i);
    if (a !== b) {
      if ((a >= 0xd800 && a <= 0xdfff) || (b >= 0xd800 && b <= 0xdfff)) {
        return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
      }
      return a < b ? -1 : 1;
    }
  }
  return left.length < right.length ? -1 : 1;
}

const defaultCompareStrings = (left: string, right: string) => left.localeCompare(right);

export class SortablePager<TItem, K extends string> {
  private readonly compareStrings: (left: string, right: string) => number;

  constructor(private readonly config: SortablePagerConfig<TItem, K>) {
    this.compareStrings = config.compareStrings ?? defaultCompareStrings;
  }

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
      this.compareStrings,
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
        this.compareStrings,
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
      this.compareStrings,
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

export function compareValues(
  left: CursorSortValue,
  right: CursorSortValue,
  compareStrings: (left: string, right: string) => number = defaultCompareStrings,
): number {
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
  return compareStrings(String(left), String(right));
}

/**
 * Compares two ordered key tuples according to `directions` and breaks ties by ascending `id`.
 * Shared by `SortablePager` and the bounded SQLite/live-overlay merge in `AgentDirectory`.
 */
export function compareTupleWithId(
  directions: readonly ("asc" | "desc")[],
  leftId: string,
  rightId: string,
  leftValue: (index: number) => CursorSortValue,
  rightValue: (index: number) => CursorSortValue,
  compareStrings: (left: string, right: string) => number = defaultCompareStrings,
): number {
  for (let i = 0; i < directions.length; i++) {
    const order = compareValues(leftValue(i), rightValue(i), compareStrings);
    if (order !== 0) return directions[i] === "asc" ? order : -order;
  }
  return compareStrings(leftId, rightId);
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
  compareStrings: (left: string, right: string) => number,
) {
  return compareTupleWithId(
    sort.map((spec) => spec.direction),
    leftId,
    rightId,
    (index) => left(sort[index]!.key, index),
    (index) => right(sort[index]!.key, index),
    compareStrings,
  );
}
