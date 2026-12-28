import type { ParsedDiffFile } from "@getpaseo/protocol/messages";
import { describe, expect, it } from "vitest";
import { createTestDiffFile, createTestDiffModelInput, testDiffPalette } from "./testing";
import { createDiffDocumentWorkspaceCache } from "./workspace-cache";
import type { DiffDocumentModel, TextMeasurer } from "./types";

function countingMeasurer() {
  const stats = { calls: 0 };
  const measureText: TextMeasurer = {
    measure(text) {
      stats.calls += 1;
      return text.length * 8;
    },
  };
  return { measureText, stats };
}

describe("diff document workspace cache", () => {
  it("keeps text prepared in each visited window of the same file", () => {
    const cache = createDiffDocumentWorkspaceCache();
    const source = createTestDiffFile();
    source.hunks[0]!.lines = Array.from({ length: 100 }, (_, index) => ({
      type: "add",
      content: `const value${index} = ${index};`,
    }));
    const { measureText, stats } = countingMeasurer();
    const input = createTestDiffModelInput([source], measureText);
    for (const top of [30, 300, 600]) {
      cache.buildModel({ ...input, materializationWindow: { top, height: 54 } });
    }
    stats.calls = 0;
    cache.buildModel({ ...input, materializationWindow: { top: 300, height: 54 } });
    expect(stats.calls).toBe(0);
  });

  it("materializes a new anchor when the viewport window is unchanged", () => {
    const cache = createDiffDocumentWorkspaceCache();
    const source = createTestDiffFile();
    source.hunks[0]!.lines = Array.from({ length: 100 }, () => ({
      type: "add" as const,
      content: "x".repeat(200),
    }));
    const { measureText } = countingMeasurer();
    const input = createTestDiffModelInput([source], measureText, {
      wrapLines: true,
      materializationWindow: { top: 30, height: 54 },
    });
    const first = cache.buildModel(input);
    const anchored = cache.buildModel({
      ...input,
      materializationAnchor: {
        kind: "text",
        path: source.path,
        sourceIdentity: { hunkIndex: 0, lineIndex: 50, side: "new" },
        cellOffset: 90,
        viewportDelta: -2,
      },
    });
    const firstRow = first.rows[50]!;
    const anchoredRow = anchored.rows[50]!;
    expect(firstRow.kind === "line" && firstRow.cells[0]!.fragments.length).toBe(0);
    expect(anchoredRow.kind === "line" && anchoredRow.cells[0]!.fragments.length).toBeGreaterThan(
      0,
    );
  });

  it("retains text cells for unchanged files when another file changes", () => {
    const cache = createDiffDocumentWorkspaceCache();
    const { measureText } = countingMeasurer();
    const files = [createTestDiffFile(), { ...createTestDiffFile(), path: "b.ts" }];
    const first = cache.buildModel(createTestDiffModelInput(files, measureText));
    const replacement = structuredClone(files[0]!);
    replacement.hunks[0]!.lines[0]!.content = "changed text";
    const next = cache.buildModel(createTestDiffModelInput([replacement, files[1]!], measureText));
    const oldRow = first.rows[first.files[1]!.rowStart]!;
    const nextRow = next.rows[next.files[1]!.rowStart]!;
    expect(oldRow.kind).toBe("line");
    expect(nextRow.kind).toBe("line");
    if (oldRow.kind !== "line" || nextRow.kind !== "line") throw new Error("Missing file text");
    expect(nextRow.cells).toBe(oldRow.cells);
    expect(next.files[0]!.file).toBe(replacement);
  });

  it("reuses measured rows until a model-building input changes", () => {
    const cache = createDiffDocumentWorkspaceCache();
    const files = [createTestDiffFile()];
    const { measureText, stats } = countingMeasurer();
    const input = createTestDiffModelInput(files, measureText);

    const first = cache.buildModel(input);
    expect(stats.calls).toBeGreaterThan(0);

    stats.calls = 0;
    const second = cache.buildModel(input);
    expect(stats.calls).toBe(0);
    expect(second).toBe(first);

    const collapsed = cache.buildModel({
      ...input,
      collapsedFilePaths: new Set(["src/a.ts"]),
    });
    expect(collapsed).not.toBe(first);
    expect(collapsed.files[0]?.isCollapsed).toBe(true);

    cache.buildModel({ ...input, viewportWidth: 640 });
    expect(stats.calls).toBeGreaterThan(0);

    stats.calls = 0;
    cache.buildModel({
      ...input,
      typography: { family: "monospace", size: 13, lineHeight: 20 },
    });
    expect(stats.calls).toBeGreaterThan(0);

    stats.calls = 0;
    cache.buildModel({ ...input, palette: { ...testDiffPalette, foreground: "#eee" } });
    expect(stats.calls).toBeGreaterThan(0);

    stats.calls = 0;
    cache.buildModel({ ...input, files: [...files] });
    expect(stats.calls).toBe(0);
  });

  it("bounds retained geometry variants for one diff payload", () => {
    const cache = createDiffDocumentWorkspaceCache();
    const files = [createTestDiffFile()];
    const { measureText, stats } = countingMeasurer();

    for (const viewportWidth of [600, 700, 800, 900, 1000]) {
      cache.buildModel(createTestDiffModelInput(files, measureText, { viewportWidth }));
    }

    stats.calls = 0;
    cache.buildModel(createTestDiffModelInput(files, measureText, { viewportWidth: 600 }));
    expect(stats.calls).toBeGreaterThan(0);
  });

  it("invalidates status rows when their translated labels change", () => {
    const cache = createDiffDocumentWorkspaceCache();
    const { measureText } = countingMeasurer();
    const files: ParsedDiffFile[] = [{ ...createTestDiffFile(), status: "binary", hunks: [] }];
    const first = cache.buildModel(createTestDiffModelInput(files, measureText));
    const second = cache.buildModel(
      createTestDiffModelInput(files, measureText, {
        labels: { binary: "Binary blob", tooLarge: "Too large" },
      }),
    );

    expect(first.rows[0]).toMatchObject({ kind: "status", label: "Binary" });
    expect(second.rows[0]).toMatchObject({ kind: "status", label: "Binary blob" });
  });

  it("materializes successive unwrapped windows without remeasuring retained files", () => {
    const cache = createDiffDocumentWorkspaceCache();
    const files = [createTestDiffFile(), { ...createTestDiffFile(), path: "src/b.ts" }];
    const { measureText, stats } = countingMeasurer();
    const first = cache.buildModel(
      createTestDiffModelInput(files, measureText, {
        materializationWindow: { top: 30, height: 20 },
      }),
    );
    const firstCalls = stats.calls;
    const secondFile = first.files[1]!;

    const second = cache.buildModel(
      createTestDiffModelInput(files, measureText, {
        materializationWindow: {
          top: secondFile.top,
          height: secondFile.bottom - secondFile.top,
        },
      }),
    );

    expect(firstCalls).toBeGreaterThan(0);
    expect(stats.calls).toBeGreaterThan(firstCalls);
    expect(measuredFragmentCount(first, 0)).toBeGreaterThan(0);
    expect(measuredFragmentCount(first, 1)).toBe(0);
    expect(measuredFragmentCount(second, 0)).toBeGreaterThan(0);
    expect(measuredFragmentCount(second, 1)).toBeGreaterThan(0);
  });

  it("shares loaded typography and its text measurer across mounts", async () => {
    const cache = createDiffDocumentWorkspaceCache();
    const { measureText } = countingMeasurer();
    let loadCount = 0;
    let measurerCount = 0;
    const typography = { family: "monospace", size: 12, lineHeight: 18 };
    const resource = cache.typography({
      typography,
      load: async () => {
        loadCount += 1;
      },
      createMeasurer: () => {
        measurerCount += 1;
        return measureText;
      },
    });
    const reused = cache.typography({
      typography: { ...typography },
      load: async () => {
        loadCount += 1;
      },
      createMeasurer: () => {
        measurerCount += 1;
        return measureText;
      },
    });

    expect(reused).toBe(resource);
    expect(measurerCount).toBe(1);
    await Promise.all([resource.load(), reused.load()]);
    expect(loadCount).toBe(1);
    expect(resource.isReady()).toBe(true);
  });
});

function measuredFragmentCount(model: DiffDocumentModel, fileIndex: number): number {
  const file = model.files[fileIndex];
  if (!file) throw new Error(`Expected file ${fileIndex}`);
  return model.rows
    .slice(file.rowStart, file.rowEnd)
    .filter((row) => row.kind === "line")
    .flatMap((row) => row.cells)
    .reduce((count, cell) => count + (cell?.fragments.length ?? 0), 0);
}
