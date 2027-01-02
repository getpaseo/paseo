import { describe, expect, it } from "vitest";
import { resolveRenderedRows, resolveRevealTop } from "./rows";

const VIEWPORT = 316;

/** The rows to render for a list nobody has focused a row in, unless the test says so. */
function renderedRows(input: {
  scrollTop: number;
  destinationTop: number | null;
  rowCount: number;
  focusedRow?: number;
}) {
  return resolveRenderedRows({ viewportHeight: VIEWPORT, focusedRow: null, ...input });
}

function indexes(rows: { index: number }[]): number[] {
  return rows.map(({ index }) => index);
}

describe("resolveRenderedRows", () => {
  it("renders the rows on screen and no more than a bounded number around them", () => {
    const rows = indexes(
      renderedRows({
        scrollTop: 2800,
        destinationTop: null,
        rowCount: 500,
      }),
    );
    expect(rows).toContain(100);
    expect(rows).toContain(111);
    expect(rows.length).toBeLessThan(40);
  });

  it("renders where the list is and where it is going together, in reading order", () => {
    const rows = indexes(
      renderedRows({
        scrollTop: 0,
        destinationTop: 11_200,
        rowCount: 500,
      }),
    );
    expect(rows).toEqual([...new Set(rows)].sort((left, right) => left - right));
    for (let row = 0; row <= 11; row += 1) expect(rows).toContain(row);
    for (let row = 399; row <= 411; row += 1) expect(rows).toContain(row);
    expect(rows).not.toContain(200);
  });

  it("does not repeat rows when both places overlap", () => {
    const rows = indexes(
      renderedRows({
        scrollTop: 280,
        destinationTop: 336,
        rowCount: 500,
      }),
    );
    expect(new Set(rows).size).toBe(rows.length);
  });

  it("stays inside the list at both ends", () => {
    const rows = indexes(
      renderedRows({
        scrollTop: 0,
        destinationTop: 1e6,
        rowCount: 30,
      }),
    );
    expect(rows[0]).toBe(0);
    expect(rows.at(-1)).toBeLessThan(30);
  });
});

describe("rows that take focus", () => {
  it("keeps Tab off the rows a scroll is leaving, which are about to go away", () => {
    const rows = renderedRows({ scrollTop: 0, destinationTop: 11_200, rowCount: 500 });
    const reachable = indexes(rows.filter(({ takesFocus }) => takesFocus));
    const arrived = indexes(
      renderedRows({ scrollTop: 11_200, destinationTop: 11_200, rowCount: 500 }),
    );
    expect(reachable).toContain(400);
    expect(reachable).not.toContain(0);
    expect(arrived).toEqual(expect.arrayContaining(reachable));
  });

  it("brings Tab into the list at the rows in view, with one past each edge to go on to", () => {
    const rows = renderedRows({ scrollTop: 2800, destinationTop: null, rowCount: 500 });
    const reachable = indexes(rows.filter(({ takesFocus }) => takesFocus));
    // The view starts inside row 99 and ends inside row 111.
    expect(reachable[0]).toBe(98);
    expect(reachable).toContain(112);
    expect(reachable.length).toBeLessThan(17);
  });

  it("keeps the focused row while the list shows other rows", () => {
    const rows = renderedRows({
      scrollTop: 11_200,
      destinationTop: null,
      rowCount: 500,
      focusedRow: 3,
    });
    expect(rows[0]).toEqual({ index: 3, takesFocus: true });
  });
});

describe("resolveRevealTop", () => {
  it("scrolls up to a row above the view", () => {
    expect(resolveRevealTop({ index: 10, scrollTop: 2800, viewportHeight: VIEWPORT })).toBe(280);
  });

  it("scrolls down until a row below the view fits", () => {
    expect(resolveRevealTop({ index: 20, scrollTop: 0, viewportHeight: VIEWPORT })).toBe(280);
  });

  it("stays where it is when the row is in view", () => {
    expect(resolveRevealTop({ index: 12, scrollTop: 280, viewportHeight: VIEWPORT })).toBe(280);
  });
});
