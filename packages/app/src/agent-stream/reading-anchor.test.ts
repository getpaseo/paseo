import { describe, expect, it } from "vitest";
import { createReadingAnchor, resolveNativeReadingRow } from "./reading-anchor";
import { resolveNativeReplacementIndex } from "./strategy-native";

describe("reading anchor", () => {
  it("pins the folded turn host when a prepend replaces the row being read", () => {
    const anchor = createReadingAnchor();
    anchor.reconcile(0, [{ id: "tool", top: 48, height: 200 }]);
    const replacements = new Map([["tool", "prompt"]]);
    expect(anchor.getRowId(replacements)).toBe("prompt");
    expect(anchor.project(0, { id: "prompt", top: 1048, height: 100 }, replacements)).toBe(1000);
    // Projection does not consume the correction; an unmounted host keeps the pin.
    expect(anchor.reconcile(0, [], false, replacements)).toBe(0);
    expect(anchor.getRowId()).toBe("tool");
    expect(
      anchor.reconcile(0, [{ id: "prompt", top: 1048, height: 100 }], false, replacements),
    ).toBe(1000);
    expect(anchor.getRowId()).toBe("prompt");
    expect(
      anchor.reconcile(1000, [{ id: "prompt", top: 1048, height: 100 }], false, replacements),
    ).toBe(1000);
  });

  const rows = [
    { id: "above", top: 0, height: 500 },
    { id: "reading", top: 500, height: 500 },
    { id: "below", top: 1000, height: 500 },
  ];

  it("preserves wheel movement during an asynchronous prepend", () => {
    const anchor = createReadingAnchor();
    anchor.reconcile(600, rows);
    expect(
      anchor.reconcile(
        440,
        rows.map((row) => ({ id: row.id, height: row.height, top: row.top + 2000 })),
      ),
    ).toBe(2440);
    expect(
      anchor.reconcile(
        2280,
        rows.map((row) => ({ id: row.id, height: row.height, top: row.top + 2000 })),
      ),
    ).toBe(2280);
  });

  it("ignores growth below the reader and compensates growth above", () => {
    const anchor = createReadingAnchor();
    anchor.reconcile(600, rows);
    expect(anchor.reconcile(600, [rows[0]!, rows[1]!, { ...rows[2]!, height: 2000 }])).toBe(600);
    expect(
      anchor.reconcile(600, [
        { ...rows[0]!, height: 1000 },
        { ...rows[1]!, top: 1000 },
        { ...rows[2]!, top: 1500 },
      ]),
    ).toBe(1100);
  });

  it("keeps a pinned row in place instead of the row under the reading line", () => {
    const anchor = createReadingAnchor();
    anchor.reconcile(600, rows);
    anchor.pin(rows[2]!, "top", 600);
    // The row being read grows; only the pinned row below it holds its position.
    expect(
      anchor.reconcile(600, [rows[0]!, { ...rows[1]!, height: 800 }, { ...rows[2]!, top: 1300 }]),
    ).toBe(900);
  });

  it("keeps the bottom of a row pinned by a trigger below its content", () => {
    const anchor = createReadingAnchor();
    anchor.reconcile(600, rows);
    anchor.pin(rows[2]!, "bottom", 600);
    // The pinned row grows downward; its bottom, where the trigger sits, holds its position.
    const grown = { ...rows[2]!, height: rows[2]!.height + 300 };
    expect(anchor.reconcile(600, [rows[0]!, rows[1]!, grown])).toBe(900);
  });

  it("measures a pinned row's correction from the offset at the toggle", () => {
    const anchor = createReadingAnchor();
    anchor.reconcile(900, rows);
    anchor.pin(rows[2]!, "bottom", 900);
    // The row shrinks and the browser clamps the offset to the shorter content before the
    // reconcile reads it.
    const shrunk = { ...rows[2]!, height: rows[2]!.height - 300 };
    expect(anchor.reconcile(700, [rows[0]!, rows[1]!, shrunk])).toBe(600);
  });

  it("leaves expansion of the row being read in place", () => {
    const anchor = createReadingAnchor();
    anchor.reconcile(600, rows);
    expect(
      anchor.reconcile(600, [rows[0]!, { ...rows[1]!, height: 1000 }, { ...rows[2]!, top: 1500 }]),
    ).toBe(600);
  });

  it("keeps the existing reader through prepend measurements until the user scrolls", () => {
    const anchor = createReadingAnchor();
    anchor.reconcile(0, [{ id: "reading", top: 48, height: 100 }]);
    const prepended = [
      { id: "new", top: 2000, height: 57 },
      { id: "reading", top: 2057, height: 100 },
    ];
    expect(anchor.reconcile(0, prepended)).toBe(2009);
    expect(anchor.getRowId()).toBe("reading");
    const measured = [
      { id: "new", top: 2000, height: 100 },
      { id: "reading", top: 2100, height: 100 },
    ];
    expect(anchor.reconcile(2009, measured)).toBe(2052);
    expect(anchor.getRowId()).toBe("reading");
    expect(anchor.reconcile(2000, measured, true)).toBe(2000);
    expect(anchor.getRowId()).toBe("new");
  });

  it("retains the reader while the virtualizer initializes its mounted range", () => {
    const anchor = createReadingAnchor();
    anchor.reconcile(600, rows);
    anchor.reconcile(600, [rows[2]!]);
    expect(anchor.getRowId()).toBe("reading");
    expect(
      anchor.reconcile(
        600,
        rows.map((row) => ({ ...row, top: row.top + 2000 })),
      ),
    ).toBe(2600);
  });

  it("projects a prepend range without consuming the correction before layout commits", () => {
    const anchor = createReadingAnchor();
    anchor.reconcile(600, rows);
    expect(anchor.project(440, { id: "reading", top: 2500, height: 100 })).toBe(2440);
    expect(anchor.project(440, { id: "reading", top: 2500, height: 100 })).toBe(2440);
    expect(
      anchor.reconcile(
        440,
        rows.map((row) => ({ ...row, top: row.top + 2000 })),
        true,
      ),
    ).toBe(2440);
    expect(anchor.getRowId()).toBe("above");
  });

  it("repicks from user movement before applying a simultaneous layout correction", () => {
    const anchor = createReadingAnchor();
    anchor.reconcile(600, rows);
    anchor.scroll(440);
    expect(anchor.getRowId()).toBe("above");
    expect(
      anchor.reconcile(
        440,
        rows.map((row) => ({ ...row, top: row.top + 2000 })),
      ),
    ).toBe(2440);
    expect(anchor.getRowId()).toBe("above");
  });

  it("releases the old reading position for explicit navigation", () => {
    const anchor = createReadingAnchor();
    anchor.reconcile(600, rows);
    anchor.reset();
    expect(anchor.getRowId()).toBeNull();
    expect(
      anchor.reconcile(
        0,
        rows.map((row) => ({ id: row.id, height: row.height, top: row.top + 2000 })),
      ),
    ).toBe(0);
  });

  it("transfers ownership to the next visible row and compensates simultaneous growth above when the anchor is hidden", () => {
    const anchor = createReadingAnchor();
    const initial = [
      { id: "above", top: 0, height: 500 },
      { id: "plugin", top: 500, height: 24 },
      { id: "next", top: 524, height: 200 },
    ];
    anchor.reconcile(500, initial);
    expect(anchor.getRowId()).toBe("plugin");

    // In one layout commit, "plugin" is hidden and "above" grows by 80px.
    const nextRows = [
      { id: "above", top: 0, height: 580 },
      { id: "next", top: 580, height: 200 },
    ];
    expect(anchor.reconcile(500, nextRows, false, undefined, new Set(["plugin"]))).toBe(580);
    expect(anchor.getRowId()).toBe("next");
  });

  it("preserves top margin and avoids overshooting when hiding a tall or top-inset anchor", () => {
    const topInsetAnchor = createReadingAnchor();
    topInsetAnchor.reconcile(0, [
      { id: "plugin", top: 48, height: 40 },
      { id: "next", top: 88, height: 100 },
    ]);
    expect(
      topInsetAnchor.reconcile(
        0,
        [{ id: "next", top: 48, height: 100 }],
        false,
        undefined,
        new Set(["plugin"]),
      ),
    ).toBe(0);
    expect(topInsetAnchor.getRowId()).toBe("next");

    const tallAnchor = createReadingAnchor();
    tallAnchor.reconcile(650, [
      { id: "above", top: 0, height: 500 },
      { id: "tall-plugin", top: 500, height: 300 },
      { id: "next", top: 800, height: 100 },
    ]);
    expect(
      tallAnchor.reconcile(
        650,
        [
          { id: "above", top: 0, height: 580 },
          { id: "next", top: 580, height: 100 },
        ],
        false,
        undefined,
        new Set(["tall-plugin"]),
      ),
    ).toBe(580);
    expect(tallAnchor.getRowId()).toBe("next");
  });

  it("falls back to the preceding visible row when the hidden anchor was the last row", () => {
    const anchor = createReadingAnchor();
    anchor.reconcile(500, [
      { id: "above", top: 0, height: 300 },
      { id: "prev", top: 300, height: 200 },
      { id: "last-plugin", top: 500, height: 40 },
    ]);
    expect(anchor.getRowId()).toBe("last-plugin");

    expect(
      anchor.reconcile(
        500,
        [
          { id: "above", top: 0, height: 380 },
          { id: "prev", top: 380, height: 200 },
        ],
        false,
        undefined,
        new Set(["last-plugin"]),
      ),
    ).toBe(580);
    expect(anchor.getRowId()).toBe("prev");
  });

  it("still retains an unmounted virtual anchor when it is not marked hidden", () => {
    const anchor = createReadingAnchor();
    anchor.reconcile(600, rows);
    expect(anchor.reconcile(600, [rows[2]!], false, undefined, new Set(["other"]))).toBe(600);
    expect(anchor.getRowId()).toBe("reading");
  });

  it("anchors to the replacement row's top edge when scrolled deep inside a collapsed row", () => {
    const anchor = createReadingAnchor();
    anchor.reconcile(700, [
      { id: "u1", top: 100, height: 80 },
      { id: "tool", top: 420, height: 500 },
      { id: "final", top: 920, height: 120 },
    ]);
    expect(anchor.getRowId()).toBe("tool");

    const replacements = new Map([["tool", "u1"]]);
    expect(anchor.project(700, { id: "u1", top: 100, height: 80 }, replacements)).toBe(100);
    expect(
      anchor.reconcile(
        700,
        [
          { id: "u1", top: 100, height: 80 },
          { id: "turn-summary:u1", top: 180, height: 32 },
          { id: "final", top: 212, height: 120 },
        ],
        false,
        replacements,
      ),
    ).toBe(100);
    expect(anchor.getRowId()).toBe("u1");
  });

  it("resolves replacement row indexes for disappeared native reading anchors", () => {
    const rowIndexById = new Map([
      ["u1", 0],
      ["turn-summary:u1", 1],
      ["final", 2],
    ]);
    const replacements = new Map([["tool-1", "u1"]]);

    expect(resolveNativeReplacementIndex("tool-1", rowIndexById, replacements)).toBe(0);
    // An anchor still present in the new dataset does not trigger replacement scrolling.
    expect(resolveNativeReplacementIndex("final", rowIndexById, replacements)).toBeUndefined();
    expect(resolveNativeReplacementIndex(null, rowIndexById, replacements)).toBeUndefined();
  });
});

describe("native reading row", () => {
  // Content runs oldest-first from the top: older to newer cells, then the live head at the end.
  const frames = new Map([
    ["oldest", { y: 0, height: 300 }],
    ["middle", { y: 300, height: 400 }],
    ["newest", { y: 700, height: 200 }],
  ]);

  function readAt(offsetY: number, topInset = 0) {
    return resolveNativeReadingRow({ frames, offsetY, viewportHeight: 500, topInset });
  }

  it("reads the cell under the visual top of the viewport", () => {
    expect(readAt(0)).toEqual({ kind: "row", id: "oldest" });
    expect(readAt(300)).toEqual({ kind: "row", id: "middle" });
  });

  it("moves the reading line below an overlay floating over the top", () => {
    expect(readAt(200, 0)).toEqual({ kind: "row", id: "oldest" });
    expect(readAt(200, 120)).toEqual({ kind: "row", id: "middle" });
  });

  it("hands ownership to the next row only once the reading row clears the line", () => {
    // The reading line sits at content 300: "oldest" ends at 300, so it has just cleared.
    expect(readAt(291)).toEqual({ kind: "row", id: "oldest" });
    expect(readAt(292)).toEqual({ kind: "row", id: "middle" });
  });

  it("reads a row whose top landed on the reading line despite sub-point rounding", () => {
    // "middle" starts at 300; a landing at offsetY 291.6 puts the reading line at 299.6.
    expect(readAt(290.5)).toEqual({ kind: "row", id: "oldest" });
    expect(readAt(291.6)).toEqual({ kind: "row", id: "middle" });
  });

  it("reads the live head when every history cell is above the reading line", () => {
    expect(
      resolveNativeReadingRow({ frames, offsetY: 900, viewportHeight: 500, topInset: 0 }),
    ).toEqual({ kind: "live-head" });
  });

  it("reads the nearest newer rendered cell over an unrendered gap", () => {
    const sparse = new Map([
      ["old", { y: 100, height: 200 }],
      ["newest", { y: 2000, height: 200 }],
    ]);
    expect(
      resolveNativeReadingRow({ frames: sparse, offsetY: 0, viewportHeight: 500, topInset: 0 }),
    ).toEqual({ kind: "row", id: "old" });
    expect(
      resolveNativeReadingRow({
        frames: sparse,
        offsetY: 500,
        viewportHeight: 500,
        topInset: 0,
      }),
    ).toEqual({ kind: "row", id: "newest" });
  });

  it("reads nothing before any cell has laid out", () => {
    expect(
      resolveNativeReadingRow({
        frames: new Map(),
        offsetY: 0,
        viewportHeight: 500,
        topInset: 0,
      }),
    ).toBeNull();
  });
});
