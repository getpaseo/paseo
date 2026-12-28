import { describe, expect, it, test } from "vitest";
import { CursorError, type CursorSortValue } from "./cursor.js";
import { compareValues, SortablePager, type SortSpec } from "./sortable-pager.js";

const KEYS = ["created_at", "title", "updated_at"] as const;
type Key = (typeof KEYS)[number];

interface Row {
  id: string;
  created_at: number;
  title: string | null;
  updated_at: number;
}

const pager = new SortablePager<Row, Key>({
  validKeys: KEYS,
  defaultSort: [{ key: "updated_at", direction: "desc" }],
  label: "rows",
  getId: (row) => row.id,
  getSortValue: (row, key) => row[key],
});

const rowA: Row = { id: "a", created_at: 1, title: "alpha", updated_at: 30 };
const rowB: Row = { id: "b", created_at: 2, title: "bravo", updated_at: 20 };
const rowC: Row = { id: "c", created_at: 3, title: null, updated_at: 30 };

test("large ordered pages yield during ranking and preserve cursor order", async () => {
  const rows = Array.from({ length: 20_000 }, (_, index) => ({
    ...rowA,
    id: String(index),
    updated_at: index % 43,
  }));
  const sort = pager.normalizeSort(undefined);
  const cursor = pager.decode(pager.encode(rows[123]!, sort), sort);
  let ranOtherWork = false;
  setImmediate(() => {
    ranOtherWork = true;
  });
  const ordered = await pager.prepareOrdered(rows, sort, 25, cursor);
  expect(ranOtherWork).toBe(true);
  expect([...ordered]).toEqual(pager.sorted(rows, sort, cursor));
});

describe("SortablePager.normalizeSort", () => {
  it("falls back to default when sort is undefined", () => {
    expect(pager.normalizeSort(undefined)).toEqual([{ key: "updated_at", direction: "desc" }]);
  });

  it("falls back to default when sort is empty", () => {
    expect(pager.normalizeSort([])).toEqual([{ key: "updated_at", direction: "desc" }]);
  });

  it("dedupes by key, keeping the first occurrence", () => {
    const sort: SortSpec<Key>[] = [
      { key: "title", direction: "asc" },
      { key: "title", direction: "desc" },
      { key: "updated_at", direction: "desc" },
    ];
    expect(pager.normalizeSort(sort)).toEqual([
      { key: "title", direction: "asc" },
      { key: "updated_at", direction: "desc" },
    ]);
  });
});

for (const sort of [
  [{ key: "updated_at", direction: "desc" }],
  [
    { key: "updated_at", direction: "desc" },
    { key: "title", direction: "asc" },
  ],
] as const) {
  it("keeps tied pages in direct comparison order for " + sort.length + " keys", () => {
    const twin = { ...rowA, id: "z" };
    const rows = [twin, rowB, rowC, rowA];
    const expected = sort.length === 1 ? [rowA, rowC, twin, rowB] : [rowC, rowA, twin, rowB];
    expect(rows.toSorted((a, b) => pager.compare(a, b, sort))).toEqual(expected);
    const ordered = pager.sorted(rows, sort);
    expect(ordered).toEqual(expected);
    for (const [index, row] of expected.entries()) {
      const cursor = pager.decode(pager.encode(row, sort), sort);
      expect(ordered.filter((item) => pager.compareWithCursor(item, cursor, sort) > 0)).toEqual(
        expected.slice(index + 1),
      );
    }
  });
}

describe("SortablePager.sorted", () => {
  it("extracts each requested sort value once per row", () => {
    const reads: string[] = [];
    const countingPager = new SortablePager<Row, Key>({
      validKeys: KEYS,
      defaultSort: [],
      label: "rows",
      getId: (row) => row.id,
      getSortValue: (row, key) => {
        reads.push(row.id);
        return row[key];
      },
    });
    expect(
      countingPager.sorted([rowC, rowB, rowA], [{ key: "updated_at", direction: "desc" }]),
    ).toEqual([rowA, rowC, rowB]);
    expect(reads.toSorted()).toEqual(["a", "b", "c"]);
  });

  it("orders by primary sort direction", () => {
    const sort: SortSpec<Key>[] = [{ key: "updated_at", direction: "desc" }];
    expect(pager.sorted([rowA, rowB], sort)).toEqual([rowA, rowB]);
    expect(pager.sorted([rowB, rowA], sort)).toEqual([rowA, rowB]);
  });

  it("falls through to secondary sort when primary ties", () => {
    const sort: SortSpec<Key>[] = [
      { key: "updated_at", direction: "desc" },
      { key: "title", direction: "asc" },
    ];
    expect(pager.sorted([rowA, rowC], sort)).toEqual([rowC, rowA]);
  });

  it("breaks final ties with id", () => {
    const sort: SortSpec<Key>[] = [{ key: "updated_at", direction: "desc" }];
    const twin: Row = { id: "z", created_at: 99, title: "alpha", updated_at: 30 };
    expect(pager.sorted([twin, rowA], sort)).toEqual([rowA, twin]);
  });

  it("treats null as less than any value", () => {
    const sort: SortSpec<Key>[] = [{ key: "title", direction: "asc" }];
    expect(pager.sorted([rowC, rowA], sort)).toEqual([rowC, rowA]);
  });
});

describe("SortablePager.ordered", () => {
  it("matches the full sort across mixed directions, ties, and rejected candidates", () => {
    const rows = Array.from(
      { length: 1_000 },
      (_, index): Row => ({
        id: String(index),
        created_at: index,
        title: index % 5 ? String(index % 7) : null,
        updated_at: (index * 17) % 13,
      }),
    );
    const sort: SortSpec<Key>[] = [
      { key: "updated_at", direction: "desc" },
      { key: "title", direction: "asc" },
    ];
    const sorted = pager.sorted(rows, sort);
    expect([...pager.ordered(rows, sort)]).toEqual(sorted);
    const cursor = pager.decode(pager.encode(sorted[40]!, sort), sort);
    const eligible = rows.filter((row) => pager.compareWithCursor(row, cursor, sort) > 0);
    expect(pager.ordered(eligible, sort).next().value).toBe(sorted[41]);
  });

  it("ranks a page after a cursor with one sort-key read per candidate", () => {
    const rows = Array.from(
      { length: 1000 },
      (_, index): Row => ({
        ...rowA,
        id: String(index),
        updated_at: index % 43,
      }),
    );
    let reads = 0;
    const countingPager = new SortablePager<Row, Key>({
      validKeys: ["updated_at"],
      defaultSort: [{ key: "updated_at", direction: "desc" }],
      label: "test",
      getId: (row) => row.id,
      getSortValue: (row) => {
        reads++;
        return row.updated_at;
      },
    });
    for (const direction of ["asc", "desc"] as const) {
      const sort = [{ key: "updated_at", direction }] as const;
      const sorted = pager.sorted(rows, sort);
      const cursor = pager.decode(pager.encode(sorted[450]!, sort), sort);
      reads = 0;
      const iterator = countingPager.ordered(rows, sort, 25, cursor);
      const page = Array.from({ length: 25 }, () => iterator.next().value);
      expect(page).toEqual(sorted.slice(451, 476));
      expect(reads).toBe(rows.length);
      expect([...iterator]).toEqual(sorted.slice(476));

      const tailCursor = pager.decode(pager.encode(sorted[990]!, sort), sort);
      reads = 0;
      expect([...countingPager.ordered(rows, sort, 25, tailCursor)]).toEqual(sorted.slice(991));
      expect(reads).toBe(rows.length);
    }
  });

  it("keeps stable ties and falls back to the full sort for invalid timestamps", () => {
    const sort = pager.normalizeSort(undefined);
    const duplicates = [rowC, rowA, { ...rowA }, rowB];
    const ordered = [...pager.ordered(duplicates, sort)];
    expect(ordered[0]).toBe(duplicates[1]);
    expect(ordered[1]).toBe(duplicates[2]);
    const invalid = [...duplicates, { ...rowA, updated_at: NaN }];
    expect([...pager.ordered(invalid, sort)]).toEqual(pager.sorted(invalid, sort));
  });
});

test("takes a bounded single-key page with stable ties and legacy invalid-key ordering", () => {
  const sort = pager.normalizeSort(undefined);
  const duplicates = Array.from({ length: 16 }, () => ({ ...rowA }));
  const rows = [rowB, ...duplicates, rowC];
  const page = pager.take(rows, sort, 2);
  expect(page[0]).toBe(duplicates[0]);
  expect(page[1]).toBe(duplicates[1]);

  const invalid = [...rows, { ...rowC, updated_at: NaN }];
  expect(pager.take(invalid, sort, 3)).toEqual(pager.sorted(invalid, sort).slice(0, 3));
});

describe("SortablePager cursor roundtrip", () => {
  const sort: SortSpec<Key>[] = [{ key: "updated_at", direction: "desc" }];

  it("encodes and decodes through the underlying codec", () => {
    const token = pager.encode(rowA, sort);
    const decoded = pager.decode(token, sort);
    expect(decoded.id).toBe("a");
    expect(decoded.values).toEqual({ updated_at: 30 });
  });

  it("translates codec errors with the configured label", () => {
    expect(() => pager.decode("@@@", sort)).toThrow(new CursorError("Invalid rows cursor"));
  });
});

describe("SortablePager.compare", () => {
  it("preserves descending keys and ascending ID tie-breaks for directory callers", () => {
    const sort: SortSpec<Key>[] = [{ key: "updated_at", direction: "desc" }];
    expect(pager.compare(rowA, rowB, sort)).toBeLessThan(0);
    expect(pager.compare(rowB, rowA, sort)).toBeGreaterThan(0);
    expect(pager.compare(rowA, { ...rowA, id: "b" }, sort)).toBeLessThan(0);
  });
});

describe("SortablePager.compareWithCursor", () => {
  const sort: SortSpec<Key>[] = [{ key: "updated_at", direction: "desc" }];

  it("places rows ahead of the cursor as positive", () => {
    const token = pager.encode(rowB, sort);
    const cursor = pager.decode(token, sort);
    expect(pager.compareWithCursor(rowA, cursor, sort)).toBeLessThan(0);
    expect(pager.compareWithCursor(rowC, cursor, sort)).toBeLessThan(0);
  });

  it("returns 0 only for the cursor's own row", () => {
    const token = pager.encode(rowA, sort);
    const cursor = pager.decode(token, sort);
    expect(pager.compareWithCursor(rowA, cursor, sort)).toBe(0);
  });
});

function baselineCompareValues(left: CursorSortValue, right: CursorSortValue): number {
  if (left === right) return 0;
  if (left === null) return -1;
  if (right === null) return 1;
  if (typeof left === "number" && typeof right === "number") {
    return left < right ? -1 : 1;
  }
  return String(left).localeCompare(String(right));
}

function baselineSortRows(rows: readonly Row[], sort: readonly SortSpec<Key>[]): Row[] {
  return rows.slice().sort((left, right) => {
    for (const spec of sort) {
      const order = baselineCompareValues(left[spec.key], right[spec.key]);
      if (order !== 0) {
        return spec.direction === "asc" ? order : -order;
      }
    }
    return left.id.localeCompare(right.id);
  });
}

describe("SortablePager collation equivalence", () => {
  it("matches String.prototype.localeCompare across ASCII, Unicode, null, and mixed values", () => {
    const values: CursorSortValue[] = [
      null,
      "",
      "a",
      "A",
      "b",
      "B",
      "alpha",
      "Alpha",
      "cafe",
      "café",
      "caff",
      "resume",
      "résumé",
      "uber",
      "über",
      "Ä",
      "ä",
      "ß",
      "ss",
      "0",
      "2",
      "10",
      "α",
      "β",
      "абв",
      "日本語",
      "🚀",
      "✨",
      0,
      2,
      10,
      -5,
    ];

    for (const left of values) {
      for (const right of values) {
        expect(Math.sign(compareValues(left, right))).toBe(
          Math.sign(baselineCompareValues(left, right)),
        );
      }
    }
  });

  it("matches baseline localeCompare ordering on heavily tied timestamps across sorted, ordered, take, and prepareOrdered", async () => {
    const idPool = [
      "id-a",
      "id-A",
      "id-b",
      "id-B",
      "id-café",
      "id-cafe",
      "id-caff",
      "id-über",
      "id-uber",
      "id-10",
      "id-2",
      "id-日本語",
      "id-🚀",
    ];
    const rows: Row[] = Array.from({ length: 120 }, (_, index) => ({
      id: `${idPool[index % idPool.length]}-${String(index).padStart(3, "0")}`,
      created_at: index % 3,
      title: index % 4 === 0 ? null : `title-${index % 7}`,
      updated_at: 1_700_000_000 + (index % 3) * 1000,
    }));

    for (const direction of ["asc", "desc"] as const) {
      const sort: SortSpec<Key>[] = [{ key: "updated_at", direction }];
      const expected = baselineSortRows(rows, sort);

      expect(pager.sorted(rows, sort)).toEqual(expected);
      expect([...pager.ordered(rows, sort, 15)]).toEqual(expected);
      expect(pager.take(rows, sort, 15)).toEqual(expected.slice(0, 15));
      expect([...(await pager.prepareOrdered(rows, sort, 15))]).toEqual(expected);

      // Walk through the entire dataset page-by-page using cursors inside tied timestamp blocks.
      const paged: Row[] = [];
      let cursor = undefined;
      while (true) {
        const iterator = pager.ordered(rows, sort, 11, cursor);
        const page: Row[] = [];
        for (const item of iterator) {
          page.push(item);
          if (page.length === 11) break;
        }
        if (page.length === 0) break;
        paged.push(...page);
        cursor = pager.decode(pager.encode(page[page.length - 1]!, sort), sort);
      }
      expect(paged).toEqual(expected);
    }
  });

  it("matches baseline localeCompare ordering for Unicode string sorting and cursor boundaries", async () => {
    const titles: (string | null)[] = [
      null,
      "",
      "alpha",
      "Alpha",
      "bravo",
      "Bravo",
      "cafe",
      "café",
      "caff",
      "resume",
      "résumé",
      "uber",
      "über",
      "Äpfel",
      "apfel",
      "Straße",
      "strasse",
      "item-2",
      "item-10",
      "日本語",
      "🚀 launch",
    ];
    const rows: Row[] = Array.from({ length: 84 }, (_, index) => ({
      id: `row-${titles[index % titles.length] ?? "null"}-${index}`,
      created_at: index,
      title: titles[index % titles.length]!,
      updated_at: index % 5,
    }));

    for (const direction of ["asc", "desc"] as const) {
      const sort: SortSpec<Key>[] = [{ key: "title", direction }];
      const expected = baselineSortRows(rows, sort);

      expect(pager.sorted(rows, sort)).toEqual(expected);
      expect(pager.take(rows, sort, 12)).toEqual(expected.slice(0, 12));
      expect([...pager.ordered(rows, sort, 12)]).toEqual(expected);
      expect([...(await pager.prepareOrdered(rows, sort, 12))]).toEqual(expected);

      // Test cursor boundaries at start, middle of tied Unicode titles, and near the end.
      for (const boundaryIndex of [0, 1, 17, 41, expected.length - 2, expected.length - 1]) {
        const cursor = pager.decode(pager.encode(expected[boundaryIndex]!, sort), sort);
        const expectedAfter = expected.slice(boundaryIndex + 1);

        expect(pager.sorted(rows, sort, cursor)).toEqual(expectedAfter);
        expect([...pager.ordered(rows, sort, 10, cursor)]).toEqual(expectedAfter);
        expect([...(await pager.prepareOrdered(rows, sort, 10, cursor))]).toEqual(expectedAfter);
        expect(pager.compareWithCursor(expected[boundaryIndex]!, cursor, sort)).toBe(0);
        if (boundaryIndex > 0) {
          expect(pager.compareWithCursor(expected[boundaryIndex - 1]!, cursor, sort)).toBeLessThan(
            0,
          );
        }
        if (boundaryIndex + 1 < expected.length) {
          expect(
            pager.compareWithCursor(expected[boundaryIndex + 1]!, cursor, sort),
          ).toBeGreaterThan(0);
        }
      }
    }
  });

  it("handles exact duplicate IDs and tied sort keys consistently across cursor boundaries", () => {
    const sort: SortSpec<Key>[] = [{ key: "updated_at", direction: "desc" }];
    const rows: Row[] = [
      { id: "dup", created_at: 1, title: "a", updated_at: 100 },
      { id: "dup", created_at: 2, title: "b", updated_at: 100 },
      { id: "before", created_at: 3, title: "c", updated_at: 100 },
      { id: "zzz", created_at: 4, title: "d", updated_at: 100 },
      { id: "other", created_at: 5, title: "e", updated_at: 50 },
    ];
    const cursor = pager.decode(pager.encode(rows[0]!, sort), sort);

    expect(pager.compareWithCursor(rows[0]!, cursor, sort)).toBe(0);
    expect(pager.compareWithCursor(rows[1]!, cursor, sort)).toBe(0);
    expect(pager.compareWithCursor(rows[2]!, cursor, sort)).toBeLessThan(0);
    expect(pager.compareWithCursor(rows[3]!, cursor, sort)).toBeGreaterThan(0);
    expect(pager.compareWithCursor(rows[4]!, cursor, sort)).toBeGreaterThan(0);

    const expectedAfter = [rows[3]!, rows[4]!];
    expect(pager.sorted(rows, sort, cursor)).toEqual(expectedAfter);
    expect([...pager.ordered(rows, sort, 1, cursor)]).toEqual(expectedAfter);
  });
});
