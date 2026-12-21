import { describe, expect, it } from "vitest";
import { resolveStickyFileHeader, stickyHeadersEqual, type RowWindowGeometry } from "./row-window";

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

describe("resolveStickyFileHeader", () => {
  it("returns null at the top of the document and when scrolled onto a file header boundary", () => {
    expect(resolveStickyFileHeader(GEOMETRY, 0)).toBeNull();
    expect(resolveStickyFileHeader(GEOMETRY, -10)).toBeNull();
    expect(resolveStickyFileHeader(GEOMETRY, 261)).toBeNull();
  });

  it("pins the scrolled expanded file at offsetY 0 until the next file pushes it out", () => {
    expect(resolveStickyFileHeader(GEOMETRY, 1)).toEqual({ fileIndex: 0, offsetY: 0 });
    expect(resolveStickyFileHeader(GEOMETRY, 201)).toEqual({ fileIndex: 0, offsetY: 0 });
    expect(resolveStickyFileHeader(GEOMETRY, 211)).toEqual({ fileIndex: 0, offsetY: -10 });
    expect(resolveStickyFileHeader(GEOMETRY, 230)).toEqual({ fileIndex: 0, offsetY: -29 });
  });

  it("skips collapsed files and pins the next expanded file once scrolled past its header", () => {
    expect(resolveStickyFileHeader(GEOMETRY, 231)).toBeNull();
    expect(resolveStickyFileHeader(GEOMETRY, 245)).toBeNull();
    expect(resolveStickyFileHeader(GEOMETRY, 262)).toEqual({ fileIndex: 2, offsetY: 0 });
    expect(resolveStickyFileHeader(GEOMETRY, 572)).toEqual({ fileIndex: 2, offsetY: -10 });
    expect(resolveStickyFileHeader(GEOMETRY, 600)).toBeNull();
  });

  it("treats sub-pixel offsetY changes on the same file as equal", () => {
    expect(stickyHeadersEqual(null, null)).toBe(true);
    expect(stickyHeadersEqual({ fileIndex: 0, offsetY: 0 }, null)).toBe(false);
    expect(
      stickyHeadersEqual({ fileIndex: 0, offsetY: -10.1 }, { fileIndex: 0, offsetY: -10.4 }),
    ).toBe(true);
    expect(stickyHeadersEqual({ fileIndex: 0, offsetY: -10 }, { fileIndex: 0, offsetY: -11 })).toBe(
      false,
    );
    expect(stickyHeadersEqual({ fileIndex: 0, offsetY: 0 }, { fileIndex: 1, offsetY: 0 })).toBe(
      false,
    );
  });
});
