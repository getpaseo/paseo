import type { ParsedDiffFile } from "@getpaseo/protocol/messages";
import type { InlineReviewActions, ReviewDraftComment } from "@/review";
import type { ReviewableDiffTarget } from "@/utils/diff-layout";
import { describe, expect, it } from "vitest";
import { reviewGeometryKey } from "./model";
import { createDiffDocumentWorkspaceCache } from "./workspace-cache";
import type {
  BuildDiffDocumentModelInput,
  DiffDocumentModel,
  DiffPalette,
  TextMeasurer,
} from "./types";

const palette: DiffPalette = {
  surface: "#000",
  headerSurface: "#111",
  border: "#222",
  foreground: "#fff",
  foregroundMuted: "#aaa",
  addition: "green",
  deletion: "red",
  additionBackground: "#010",
  deletionBackground: "#100",
  emptyBackground: "#111",
  selection: "blue",
  headerActiveSurface: "#222",
  headerBorder: "#333",
  statusSuccess: "green",
  statusDanger: "red",
  statusWarning: "orange",
  syntax: { keyword: "purple" },
};

function diffFile(): ParsedDiffFile {
  return {
    path: "src/a.ts",
    isNew: false,
    isDeleted: false,
    additions: 1,
    deletions: 0,
    hunks: [
      {
        oldStart: 1,
        oldCount: 0,
        newStart: 1,
        newCount: 1,
        lines: [{ type: "add", content: "const answer = 42;" }],
      },
    ],
  };
}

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

function modelInput(
  files: readonly ParsedDiffFile[],
  measureText: TextMeasurer,
  overrides: Partial<BuildDiffDocumentModelInput> = {},
): BuildDiffDocumentModelInput {
  return {
    files,
    collapsedFilePaths: new Set(),
    layout: "unified",
    wrapLines: false,
    viewportWidth: 800,
    typography: { family: "monospace", size: 12, lineHeight: 18 },
    measureText,
    palette,
    labels: { binary: "Binary", tooLarge: "Too large" },
    ...overrides,
  };
}

describe("diff document workspace cache", () => {
  it("keeps text prepared in each visited window of the same file", () => {
    const cache = createDiffDocumentWorkspaceCache();
    const source = diffFile();
    source.hunks[0]!.lines = Array.from({ length: 100 }, (_, index) => ({
      type: "add",
      content: `const value${index} = ${index};`,
    }));
    const { measureText, stats } = countingMeasurer();
    const input = modelInput([source], measureText);
    for (const top of [30, 300, 600]) {
      cache.buildModel({ ...input, materializationWindow: { top, height: 54 } });
    }
    stats.calls = 0;
    cache.buildModel({ ...input, materializationWindow: { top: 300, height: 54 } });
    expect(stats.calls).toBe(0);
  });

  it("materializes a new anchor when the viewport window is unchanged", () => {
    const cache = createDiffDocumentWorkspaceCache();
    const source = diffFile();
    source.hunks[0]!.lines = Array.from({ length: 100 }, () => ({
      type: "add" as const,
      content: "x".repeat(200),
    }));
    const { measureText } = countingMeasurer();
    const input = modelInput([source], measureText, {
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
    const files = [diffFile(), { ...diffFile(), path: "b.ts" }];
    const first = cache.buildModel(modelInput(files, measureText));
    const replacement = structuredClone(files[0]!);
    replacement.hunks[0]!.lines[0]!.content = "changed text";
    const next = cache.buildModel(modelInput([replacement, files[1]!], measureText));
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
    const files = [diffFile()];
    const { measureText, stats } = countingMeasurer();
    const input = modelInput(files, measureText);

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
    cache.buildModel({ ...input, palette: { ...palette, foreground: "#eee" } });
    expect(stats.calls).toBeGreaterThan(0);

    stats.calls = 0;
    cache.buildModel({ ...input, files: [...files] });
    expect(stats.calls).toBe(0);
  });

  it("bounds retained geometry variants for one diff payload", () => {
    const cache = createDiffDocumentWorkspaceCache();
    const files = [diffFile()];
    const { measureText, stats } = countingMeasurer();

    for (const viewportWidth of [600, 700, 800, 900, 1000]) {
      cache.buildModel(modelInput(files, measureText, { viewportWidth }));
    }

    stats.calls = 0;
    cache.buildModel(modelInput(files, measureText, { viewportWidth: 600 }));
    expect(stats.calls).toBeGreaterThan(0);
  });

  it("invalidates status rows when their translated labels change", () => {
    const cache = createDiffDocumentWorkspaceCache();
    const { measureText } = countingMeasurer();
    const files: ParsedDiffFile[] = [{ ...diffFile(), status: "binary", hunks: [] }];
    const first = cache.buildModel(modelInput(files, measureText));
    const second = cache.buildModel(
      modelInput(files, measureText, {
        labels: { binary: "Binary blob", tooLarge: "Too large" },
      }),
    );

    expect(first.rows[0]).toMatchObject({ kind: "status", label: "Binary" });
    expect(second.rows[0]).toMatchObject({ kind: "status", label: "Binary blob" });
  });

  it("materializes successive unwrapped windows without remeasuring retained files", () => {
    const cache = createDiffDocumentWorkspaceCache();
    const files = [diffFile(), { ...diffFile(), path: "src/b.ts" }];
    const { measureText, stats } = countingMeasurer();
    const first = cache.buildModel(
      modelInput(files, measureText, { materializationWindow: { top: 30, height: 20 } }),
    );
    const firstCalls = stats.calls;
    const secondFile = first.files[1]!;

    const second = cache.buildModel(
      modelInput(files, measureText, {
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

  it("caches palette keys across equal palettes with reordered syntax keys and invalidates on palette or syntax changes", () => {
    const cache = createDiffDocumentWorkspaceCache();
    const files = [diffFile()];
    const { measureText, stats } = countingMeasurer();

    const paletteA: DiffPalette = {
      ...palette,
      syntax: { keyword: "purple", string: "green", comment: "gray" },
    };
    const paletteB: DiffPalette = {
      ...palette,
      syntax: { comment: "gray", keyword: "purple", string: "green" },
    };

    const first = cache.buildModel(modelInput(files, measureText, { palette: paletteA }));
    stats.calls = 0;

    // Same palette reference hits cache.
    expect(cache.buildModel(modelInput(files, measureText, { palette: paletteA }))).toBe(first);
    expect(stats.calls).toBe(0);

    // Distinct palette object with reordered identical syntax keys hits cache.
    expect(cache.buildModel(modelInput(files, measureText, { palette: paletteB }))).toBe(first);
    expect(stats.calls).toBe(0);

    // Replacing syntax object on the same palette reference invalidates cache.
    paletteA.syntax = { keyword: "cyan", string: "green", comment: "gray" };
    const afterSyntaxSwap = cache.buildModel(modelInput(files, measureText, { palette: paletteA }));
    expect(afterSyntaxSwap).not.toBe(first);
    expect(stats.calls).toBeGreaterThan(0);

    // Changing a top-level palette color while keeping the same syntax reference invalidates cache.
    stats.calls = 0;
    const afterColorChange = cache.buildModel(
      modelInput(files, measureText, { palette: { ...paletteB, border: "#999" } }),
    );
    expect(afterColorChange).not.toBe(first);
    expect(stats.calls).toBeGreaterThan(0);
  });

  it("invalidates cached typography keys when a typography object is mutated in place", () => {
    const cache = createDiffDocumentWorkspaceCache();
    const files = [diffFile()];
    const { measureText, stats } = countingMeasurer();
    const typography = { family: "monospace", size: 12, lineHeight: 18 };

    const first = cache.buildModel(modelInput(files, measureText, { typography }));
    stats.calls = 0;
    expect(cache.buildModel(modelInput(files, measureText, { typography }))).toBe(first);
    expect(stats.calls).toBe(0);

    const resourceA = cache.typography({
      typography,
      load: async () => {},
      createMeasurer: () => measureText,
    });

    typography.size = 14;
    const resized = cache.buildModel(modelInput(files, measureText, { typography }));
    expect(resized).not.toBe(first);
    expect(stats.calls).toBeGreaterThan(0);

    const resourceB = cache.typography({
      typography,
      load: async () => {},
      createMeasurer: () => measureText,
    });
    expect(resourceB).not.toBe(resourceA);
  });

  it("avoids delimiter collisions in modelVariantKey and materializationKey", () => {
    const cache = createDiffDocumentWorkspaceCache();
    const { measureText } = countingMeasurer();
    const files: ParsedDiffFile[] = [{ ...diffFile(), status: "binary", hunks: [] }];

    const first = cache.buildModel(
      modelInput(files, measureText, {
        labels: { binary: "a|b", tooLarge: "c" },
      }),
    );
    const second = cache.buildModel(
      modelInput(files, measureText, {
        labels: { binary: "a", tooLarge: "b|c" },
      }),
    );
    expect(first).not.toBe(second);
    expect(first.rows[0]).toMatchObject({ kind: "status", label: "a|b" });
    expect(second.rows[0]).toMatchObject({ kind: "status", label: "a" });

    const textFile = { ...diffFile(), path: "src/a|b,1.ts" };
    const anchorCache = createDiffDocumentWorkspaceCache();
    const baseInput = modelInput([textFile], measureText, {
      materializationWindow: { top: 0, height: 10 },
    });
    const anchoredA = anchorCache.buildModel({
      ...baseInput,
      materializationAnchor: {
        kind: "text",
        path: "src/a|b,1.ts",
        sourceIdentity: { hunkIndex: 0, lineIndex: 0, side: "new" },
        cellOffset: 0,
        viewportDelta: 0,
      },
    });
    const anchoredB = anchorCache.buildModel({
      ...baseInput,
      materializationAnchor: {
        kind: "text",
        path: "src/a|b",
        sourceIdentity: { hunkIndex: 1, lineIndex: 0, side: "new" },
        cellOffset: 0,
        viewportDelta: 0,
      },
    });
    expect(anchoredA).not.toBe(anchoredB);
  });

  it("caches reviewGeometryKey across frames and invalidates on comment or editor changes", () => {
    const cache = createDiffDocumentWorkspaceCache();
    const files = [diffFile()];
    const { measureText, stats } = countingMeasurer();
    const targetKey = "src/a.ts:new:1";
    const comment = makeReviewComment("c1", "src/a.ts", "new", 1);
    const commentsByTarget = new Map<string, ReviewDraftComment[]>([[targetKey, [comment]]]);
    const reviewActions = makeReviewActions(commentsByTarget, null);

    const first = cache.buildModel(modelInput(files, measureText, { reviewActions }));
    stats.calls = 0;

    // Identical reviewActions hits cache without rebuilding.
    expect(cache.buildModel(modelInput(files, measureText, { reviewActions }))).toBe(first);
    expect(stats.calls).toBe(0);

    // Opening the editor on the same commentsByTarget invalidates the model.
    const withEditor = makeReviewActions(commentsByTarget, {
      target: makeReviewTarget("src/a.ts", "new", 1),
      commentId: null,
      body: "draft",
    });
    const second = cache.buildModel(modelInput(files, measureText, { reviewActions: withEditor }));
    expect(second).not.toBe(first);
    expect(second.height).toBeGreaterThan(first.height);

    // Typing in the editor (only body changes) produces the same geometry key and hits cache.
    const withEditedBody = makeReviewActions(commentsByTarget, {
      target: makeReviewTarget("src/a.ts", "new", 1),
      commentId: null,
      body: "draft updated text",
    });
    expect(
      cache.buildModel(modelInput(files, measureText, { reviewActions: withEditedBody })),
    ).toBe(second);

    // Adding a new comment in a new Map invalidates the model.
    const nextComments = new Map<string, ReviewDraftComment[]>([
      [targetKey, [comment, makeReviewComment("c2", "src/a.ts", "new", 1)]],
    ]);
    const third = cache.buildModel(
      modelInput(files, measureText, {
        reviewActions: makeReviewActions(nextComments, null),
      }),
    );
    expect(third).not.toBe(first);
    expect(third.height).toBeGreaterThan(first.height);
  });
});

describe("reviewGeometryKey", () => {
  it("matches baseline serialization for undefined, empty, populated, and editor states", () => {
    expect(reviewGeometryKey(undefined)).toBe("");
    expect(reviewGeometryKey(undefined)).toBe(baselineReviewGeometryKey(undefined));

    const empty = makeReviewActions(new Map(), null);
    expect(reviewGeometryKey(empty)).toBe("[[],null]");
    expect(reviewGeometryKey(empty)).toBe(baselineReviewGeometryKey(empty));

    const commentsByTarget = new Map<string, ReviewDraftComment[]>([
      [
        "src/z.ts:new:10",
        [
          makeReviewComment("c3", "src/z.ts", "new", 10),
          makeReviewComment("c1", "src/z.ts", "new", 10),
        ],
      ],
      ["src/a.ts:old:2", [makeReviewComment("c2", "src/a.ts", "old", 2)]],
    ]);
    const populated = makeReviewActions(commentsByTarget, null);
    expect(reviewGeometryKey(populated)).toBe(baselineReviewGeometryKey(populated));

    const withNewEditor = makeReviewActions(commentsByTarget, {
      target: makeReviewTarget("src/a.ts", "old", 2),
      commentId: null,
      body: "hello",
    });
    expect(reviewGeometryKey(withNewEditor)).toBe(baselineReviewGeometryKey(withNewEditor));

    const withEditEditor = makeReviewActions(commentsByTarget, {
      target: makeReviewTarget("src/z.ts", "new", 10),
      commentId: "c1",
      body: "editing",
    });
    expect(reviewGeometryKey(withEditEditor)).toBe(baselineReviewGeometryKey(withEditEditor));
  });

  it("skips re-iterating an unchanged commentsByTarget Map across repeated and editor-updated calls", () => {
    let iterations = 0;
    class CountingMap extends Map<string, ReviewDraftComment[]> {
      override [Symbol.iterator](): MapIterator<[string, ReviewDraftComment[]]> {
        iterations += 1;
        return super[Symbol.iterator]();
      }
    }

    const commentsByTarget = new CountingMap([
      ["src/b.ts:new:2", [makeReviewComment("c2", "src/b.ts", "new", 2)]],
      ["src/a.ts:new:1", [makeReviewComment("c1", "src/a.ts", "new", 1)]],
    ]);
    const reviewActions = makeReviewActions(commentsByTarget, null);

    const first = reviewGeometryKey(reviewActions);
    expect(iterations).toBe(1);
    expect(reviewGeometryKey(reviewActions)).toBe(first);
    expect(iterations).toBe(1);

    // New reviewActions object sharing the same commentsByTarget Map reuses cached comments JSON.
    const withEditor = makeReviewActions(commentsByTarget, {
      target: makeReviewTarget("src/a.ts", "new", 1),
      commentId: "c1",
      body: "edit",
    });
    expect(reviewGeometryKey(withEditor)).toBe(baselineReviewGeometryKey(withEditor));
    expect(iterations).toBe(1);
  });

  it("invalidates safely when reviewActions or commentsByTarget is mutated in place", () => {
    const commentsByTarget = new Map<string, ReviewDraftComment[]>([
      ["src/a.ts:new:1", [makeReviewComment("c1", "src/a.ts", "new", 1)]],
    ]);
    const reviewActions = makeReviewActions(commentsByTarget, null);

    const initial = reviewGeometryKey(reviewActions);
    expect(initial).toBe(baselineReviewGeometryKey(reviewActions));

    // Mutate editor in place on the same reviewActions object.
    reviewActions.editor = {
      target: makeReviewTarget("src/a.ts", "new", 1),
      commentId: null,
      body: "inline",
    };
    const withMutatedEditor = reviewGeometryKey(reviewActions);
    expect(withMutatedEditor).not.toBe(initial);
    expect(withMutatedEditor).toBe(baselineReviewGeometryKey(reviewActions));

    // Mutate commentsByTarget Map size in place (add entry).
    commentsByTarget.set("src/b.ts:new:5", [makeReviewComment("c2", "src/b.ts", "new", 5)]);
    const afterMapSet = reviewGeometryKey(reviewActions);
    expect(afterMapSet).not.toBe(withMutatedEditor);
    expect(afterMapSet).toBe(baselineReviewGeometryKey(reviewActions));

    // Mutate commentsByTarget Map size in place (clear).
    commentsByTarget.clear();
    reviewActions.editor = null;
    expect(reviewGeometryKey(reviewActions)).toBe("[[],null]");
    expect(reviewGeometryKey(reviewActions)).toBe(baselineReviewGeometryKey(reviewActions));
  });
});

function makeReviewTarget(
  filePath: string,
  side: "old" | "new",
  lineNumber: number,
): ReviewableDiffTarget {
  return {
    key: `${filePath}:${side}:${lineNumber}`,
    filePath,
    hunkHeader: "@@ -1,0 +1,1 @@",
    hunkIndex: 0,
    lineIndex: 0,
    oldLineNumber: side === "old" ? lineNumber : null,
    newLineNumber: side === "new" ? lineNumber : null,
    side,
    lineNumber,
    lineType: side === "old" ? "remove" : "add",
    content: "const answer = 42;",
  };
}

function baselineReviewGeometryKey(
  reviewActions: BuildDiffDocumentModelInput["reviewActions"],
): string {
  if (!reviewActions) return "";
  const comments = [...reviewActions.commentsByTarget.entries()]
    .map(([target, targetComments]) => [target, targetComments.map((comment) => comment.id).sort()])
    .sort(([left], [right]) => String(left).localeCompare(String(right)));
  const editor = reviewActions.editor
    ? [reviewActions.editor.target.key, reviewActions.editor.commentId]
    : null;
  return JSON.stringify([comments, editor]);
}

function makeReviewComment(
  id: string,
  filePath: string,
  side: "old" | "new",
  lineNumber: number,
): ReviewDraftComment {
  return {
    id,
    filePath,
    side,
    lineNumber,
    body: `Comment ${id}`,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function makeReviewActions(
  commentsByTarget: ReadonlyMap<string, ReviewDraftComment[]>,
  editor: InlineReviewActions["editor"],
): InlineReviewActions {
  return {
    commentsByTarget,
    editor,
    onStartComment: () => {},
    onEditComment: () => {},
    onCancelEditor: () => {},
    onChangeEditorBody: () => {},
    onSaveEditor: () => {},
    onDeleteComment: () => {},
  };
}

function measuredFragmentCount(model: DiffDocumentModel, fileIndex: number): number {
  const file = model.files[fileIndex];
  if (!file) throw new Error(`Expected file ${fileIndex}`);
  return model.rows
    .slice(file.rowStart, file.rowEnd)
    .filter((row) => row.kind === "line")
    .flatMap((row) => row.cells)
    .reduce((count, cell) => count + (cell?.fragments.length ?? 0), 0);
}
