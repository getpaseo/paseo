import { describe, expect, it } from "vitest";
import { buildDiffDocumentModel } from "../model";
import { createTestDiffModelInput } from "../testing";
import { chunksInWindow } from "./chunks";
import { materializationWindowFor, paintedRegion } from "./painted-region";
import { createTestDiffFileWithLines, monospace } from "./testing";

describe("paintedRegion", () => {
  const files = ["a.ts", "b.ts", "c.ts"].map((path) => createTestDiffFileWithLines(path, 200));

  it("holds the files a window touches", () => {
    const model = buildDiffDocumentModel(createTestDiffModelInput(files, monospace));
    const [a, b] = model.files;
    const pathsIn = (window: { top: number; bottom: number }) =>
      paintedRegion(model, window).files.map((file) => file.path);

    expect(pathsIn({ top: 0, bottom: a!.bottom })).toEqual(["a.ts"]);
    expect(pathsIn({ top: a!.bottom - 1, bottom: b!.top + 1 })).toEqual(["a.ts", "b.ts"]);
    expect(pathsIn({ top: b!.top, bottom: b!.bottom })).toEqual(["b.ts"]);
  });

  it.each([
    ["unwrapped", {}],
    ["wrapped over many lines", { wrapLines: true, viewportWidth: 100 }],
  ])("has measured text for every line it paints when %s", (_, overrides) => {
    const window = { top: 3000, bottom: 5000 };
    const model = buildDiffDocumentModel(
      createTestDiffModelInput(files, monospace, {
        ...overrides,
        materializationWindow: materializationWindowFor(window),
      }),
    );
    const region = paintedRegion(model, window);
    const cells = region.files
      .flatMap((file) => chunksInWindow(model, file, window))
      .flatMap((chunk) => chunk.rows)
      .flatMap((row) => (row.kind === "line" ? row.cells : []));

    expect(cells.length).toBeGreaterThan(0);
    expect(cells.filter((cell) => cell && cell.fragments.length === 0)).toEqual([]);
  });
});
