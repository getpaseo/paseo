import { describe, expect, it } from "vitest";
import { locateRowAt, resolveStickyFileIndex, type RowWindowGeometry } from "./row-window";
import { RowWindowModel } from "./row-window-model";

const GEOMETRY: RowWindowGeometry = {
  headerHeight: 30,
  bodyBorderHeight: 1,
  files: [
    // file 0: top = 0, height = 30 + 1 + 200 = 231, bottom = 231
    [100, 100],
    // file 1 (collapsed): top = 231, height = 30, bottom = 261
    [],
    // file 2: top = 261, height = 30 + 1 + 300 = 331, bottom = 592
    [150, 150],
  ],
};

describe("resolveStickyFileIndex", () => {
  it("returns null at the top of the document and when scrolled onto a file header boundary", () => {
    expect(resolveStickyFileIndex(GEOMETRY, 0)).toBeNull();
    expect(resolveStickyFileIndex(GEOMETRY, -10)).toBeNull();
    expect(resolveStickyFileIndex(GEOMETRY, 261)).toBeNull();
  });

  it("keeps the scrolled expanded file pinned until the next file boundary swaps it out", () => {
    expect(resolveStickyFileIndex(GEOMETRY, 1)).toBe(0);
    expect(resolveStickyFileIndex(GEOMETRY, 201)).toBe(0);
    expect(resolveStickyFileIndex(GEOMETRY, 211)).toBe(0);
    expect(resolveStickyFileIndex(GEOMETRY, 230)).toBe(0);
  });

  it("skips collapsed files and pins the next expanded file once scrolled past its header", () => {
    expect(resolveStickyFileIndex(GEOMETRY, 231)).toBeNull();
    expect(resolveStickyFileIndex(GEOMETRY, 245)).toBeNull();
    expect(resolveStickyFileIndex(GEOMETRY, 262)).toBe(2);
    expect(resolveStickyFileIndex(GEOMETRY, 572)).toBe(2);
    expect(resolveStickyFileIndex(GEOMETRY, 600)).toBeNull();
  });

  it("derives anchor and sticky file index together in locateRowAt", () => {
    expect(locateRowAt(GEOMETRY, 50)).toEqual({
      anchor: { fileIndex: 0, rowIndex: 0, into: 19 },
      stickyFileIndex: 0,
    });
    expect(locateRowAt(GEOMETRY, 211)).toEqual({
      anchor: { fileIndex: 0, rowIndex: 1, into: 80 },
      stickyFileIndex: 0,
    });
  });

  it("queues focusFile until scrollReady and emits a single scroll command using measured geometry", () => {
    const model = new RowWindowModel();
    const files = [
      {
        path: "a.ts",
        rows: [
          { key: {}, estimatedHeight: 100 },
          { key: {}, estimatedHeight: 100 },
        ],
      },
      { path: "b.ts", rows: [] },
      {
        path: "c.ts",
        rows: [
          { key: {}, estimatedHeight: 150 },
          { key: {}, estimatedHeight: 150 },
        ],
      },
    ];
    expect(model.commit(files, GEOMETRY, false)).toEqual({ kind: "sticky", stickyFileIndex: null });
    expect(model.focusFile("c.ts")).toEqual({ kind: "queued" });

    // Measured geometry grows file 0 before scrollReady turns true; the single scroll command uses it.
    const measuredGeometry: RowWindowGeometry = {
      ...GEOMETRY,
      files: [[140, 140], [], [150, 150]],
    };
    expect(model.commit(files, measuredGeometry, true)).toEqual({
      kind: "scroll",
      update: {
        offset: 341,
        position: { path: "c.ts", rowIndex: -1, into: 0 },
        stickyFileIndex: null,
      },
    });
    expect(model.setScrollReady(true)).toBeNull();
    expect(model.focusFile("a.ts")).toEqual({
      kind: "scroll",
      update: {
        offset: 0,
        position: { path: "a.ts", rowIndex: -1, into: 0 },
        stickyFileIndex: null,
      },
    });
  });
});
