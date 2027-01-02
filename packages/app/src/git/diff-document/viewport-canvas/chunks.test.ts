import { describe, expect, it } from "vitest";
import { buildDiffDocumentModel, FILE_HEADER_HEIGHT } from "../model";
import { createTestDiffModelInput } from "../testing";
import { chunksInWindow, MAXIMUM_CHUNK_HEIGHT } from "./chunks";
import { createTestDiffFileWithLines, monospace } from "./testing";
import type { DiffDocumentModel } from "../types";

const EVERYTHING = { top: 0, bottom: Number.MAX_SAFE_INTEGER };
const LINE_HEIGHT = 18;

function modelOf(
  files: Parameters<typeof createTestDiffModelInput>[0],
  overrides?: Parameters<typeof createTestDiffModelInput>[2],
): DiffDocumentModel {
  return buildDiffDocumentModel(createTestDiffModelInput(files, monospace, overrides));
}

describe("chunksInWindow", () => {
  it("tiles a file body without gaps, ending on its closing border", () => {
    const model = modelOf([createTestDiffFileWithLines("a.ts", 100)]);
    const file = model.files[0]!;
    const chunks = chunksInWindow(model, file, EVERYTHING);

    expect(chunks.map((chunk) => ({ top: chunk.top, height: chunk.height }))).toEqual([
      { top: FILE_HEADER_HEIGHT, height: 32 * LINE_HEIGHT },
      { top: FILE_HEADER_HEIGHT + 32 * LINE_HEIGHT, height: 32 * LINE_HEIGHT },
      { top: FILE_HEADER_HEIGHT + 64 * LINE_HEIGHT, height: 32 * LINE_HEIGHT },
      { top: FILE_HEADER_HEIGHT + 96 * LINE_HEIGHT, height: 4 * LINE_HEIGHT + 1 },
    ]);
    expect(chunks.map((chunk) => chunk.closesFile)).toEqual([false, false, false, true]);
    expect(chunks.flatMap((chunk) => chunk.rows)).toEqual(model.rows);
  });

  it("returns only the chunks a window touches", () => {
    const model = modelOf([createTestDiffFileWithLines("a.ts", 200)]);
    const window = { top: FILE_HEADER_HEIGHT + 33 * LINE_HEIGHT, bottom: 90 * LINE_HEIGHT };
    expect(chunksInWindow(model, model.files[0]!, window).map((chunk) => chunk.key)).toEqual([
      "a.ts:1:0",
      "a.ts:2:0",
    ]);
  });

  it("slices one enormous wrapped line, so no picture grows with it", () => {
    const model = modelOf([createTestDiffFileWithLines("min.js", 1, "x".repeat(20_000))], {
      wrapLines: true,
      viewportWidth: 200,
    });
    const file = model.files[0]!;
    const chunks = chunksInWindow(model, file, EVERYTHING);

    expect(chunks.length).toBeGreaterThan(10);
    expect(Math.max(...chunks.map((chunk) => chunk.height))).toBeLessThanOrEqual(
      MAXIMUM_CHUNK_HEIGHT,
    );
    expect(chunks.reduce((height, chunk) => height + chunk.height, 0)).toBe(file.bodyHeight);
    expect(chunks.filter((chunk) => chunk.closesFile)).toEqual([chunks.at(-1)]);
  });

  it("gives an expanded file with no lines a chunk for its border", () => {
    const model = modelOf([createTestDiffFileWithLines("empty.ts", 0)]);
    const chunks = chunksInWindow(model, model.files[0]!, EVERYTHING);
    expect(chunks.map(({ height, closesFile, rows }) => ({ height, closesFile, rows }))).toEqual([
      { height: 1, closesFile: true, rows: [] },
    ]);
  });

  it("gives a collapsed file none", () => {
    const model = modelOf([createTestDiffFileWithLines("a.ts", 50)], {
      collapsedFilePaths: new Set(["a.ts"]),
    });
    expect(chunksInWindow(model, model.files[0]!, EVERYTHING)).toEqual([]);
  });
});
