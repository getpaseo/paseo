import { describe, expect, it } from "vitest";
import type { InlineReviewActions } from "@/review";
import { buildDiffDocumentModel, retainReusableModels } from "../model";
import { createTestDiffModelInput, createTestReviewActions } from "../testing";
import type { BuildDiffDocumentModelInput, DiffDocumentModel } from "../types";
import { paintedRegion } from "./painted-region";
import type { DiffScene } from "./scene";
import { createSceneRecorder } from "./scene-recorder";
import { createTestDiffFileWithLines, monospace } from "./testing";

interface TestPicture {
  name: string;
  style: string;
}

interface RecordInput {
  model: DiffDocumentModel;
  window: { top: number; bottom: number };
  style: string;
}

const EVERYTHING = { top: 0, bottom: Number.MAX_SAFE_INTEGER };

/** A recorder whose pictures are named after what they show, and the list of ones it recorded. */
function createTestRecorder() {
  const recorded: TestPicture[] = [];
  const record = (name: string, style: string): TestPicture => {
    const picture = { name, style };
    recorded.push(picture);
    return picture;
  };
  const recorder = createSceneRecorder<TestPicture, string>({
    recordHeader: (file, style) => record(`${file.path} header`, style),
    recordChunk: (chunk, file, style) => ({
      fixed: record(`${chunk.key} fixed`, style),
      code: [{ picture: record(`${chunk.key} code`, style), left: file.gutterWidth, width: 100 }],
    }),
  });
  return {
    recorder: {
      record: ({ model, window, style }: RecordInput) =>
        recorder.record({ region: paintedRegion(model, window), style }),
      clear: recorder.clear,
    },
    takeRecorded: () => recorded.splice(0).map((picture) => picture.name),
  };
}

function picturesOf(scene: DiffScene<TestPicture>): TestPicture[] {
  return scene.files.flatMap((file) => [
    file.header,
    ...file.chunks.flatMap((chunk) => [chunk.fixed, ...chunk.code.map((code) => code.picture)]),
  ]);
}

/** Builds successive models the way the surface does, reusing measured rows. */
function createModels(input: BuildDiffDocumentModelInput) {
  let reuseFrom: DiffDocumentModel[] | undefined;
  return (overrides: Partial<BuildDiffDocumentModelInput> = {}) => {
    const model = buildDiffDocumentModel({ ...input, ...overrides, reuseFrom });
    reuseFrom = retainReusableModels(reuseFrom, model);
    return model;
  };
}

function editing(path: string, lineIndex: number, model: DiffDocumentModel): InlineReviewActions {
  const row = model.rows.find(
    (candidate) =>
      candidate.kind === "line" && candidate.path === path && candidate.index === lineIndex,
  );
  const target = row?.kind === "line" ? row.cells[0]?.reviewTarget : null;
  if (!target) throw new Error(`No reviewable line ${lineIndex} in ${path}`);
  return createTestReviewActions(target);
}

describe("createSceneRecorder", () => {
  const files = [
    createTestDiffFileWithLines("a.ts", 100),
    createTestDiffFileWithLines("b.ts", 40),
    createTestDiffFileWithLines("c.ts", 10),
  ];

  it("records each piece of a diff once", () => {
    const { recorder, takeRecorded } = createTestRecorder();
    const model = buildDiffDocumentModel(createTestDiffModelInput(files, monospace));

    const first = recorder.record({ model, window: EVERYTHING, style: "dark" });
    expect(takeRecorded()).toEqual([
      "a.ts header",
      ...["0", "1", "2", "3"].flatMap((block) => [`a.ts:${block}:0 fixed`, `a.ts:${block}:0 code`]),
      "b.ts header",
      ...["0", "1"].flatMap((block) => [`b.ts:${block}:0 fixed`, `b.ts:${block}:0 code`]),
      "c.ts header",
      "c.ts:0:0 fixed",
      "c.ts:0:0 code",
    ]);

    const second = recorder.record({ model, window: EVERYTHING, style: "dark" });
    expect(takeRecorded()).toEqual([]);
    expect(second.retired).toEqual([]);
    expect(second.scene).toEqual(first.scene);
  });

  it("records only what a moved window uncovers, and retires what it leaves", () => {
    const { recorder, takeRecorded } = createTestRecorder();
    const model = buildDiffDocumentModel(createTestDiffModelInput(files, monospace));
    const [a, b] = model.files;
    recorder.record({ model, window: { top: 0, bottom: 600 }, style: "dark" });
    expect(takeRecorded()).toEqual(["a.ts header", "a.ts:0:0 fixed", "a.ts:0:0 code"]);

    recorder.record({ model, window: { top: 0, bottom: 1150 }, style: "dark" });
    expect(takeRecorded()).toEqual(["a.ts:1:0 fixed", "a.ts:1:0 code"]);

    const moved = recorder.record({
      model,
      window: { top: a!.bottom, bottom: b!.bodyTop + 1 },
      style: "dark",
    });
    expect(takeRecorded()).toEqual(["b.ts header", "b.ts:0:0 fixed", "b.ts:0:0 code"]);
    expect(moved.retired.map((picture) => picture.name)).toEqual([
      "a.ts header",
      "a.ts:0:0 fixed",
      "a.ts:0:0 code",
      "a.ts:1:0 fixed",
      "a.ts:1:0 code",
    ]);
  });

  it("re-records only the chunk a review thread opens in", () => {
    const { recorder, takeRecorded } = createTestRecorder();
    const models = createModels(createTestDiffModelInput(files, monospace));
    const before = models();
    recorder.record({ model: before, window: EVERYTHING, style: "dark" });
    takeRecorded();

    const after = models({ reviewActions: editing("a.ts", 40, before) });
    expect(after.height).toBeGreaterThan(before.height);
    const { scene } = recorder.record({ model: after, window: EVERYTHING, style: "dark" });
    expect(takeRecorded()).toEqual(["a.ts:1:0 fixed", "a.ts:1:0 code"]);
    expect(scene.files.map((file) => file.top)).toEqual(after.files.map((file) => file.top));
  });

  it("collapses and expands a file without touching the others", () => {
    const { recorder, takeRecorded } = createTestRecorder();
    const models = createModels(createTestDiffModelInput(files, monospace));
    recorder.record({ model: models(), window: EVERYTHING, style: "dark" });
    takeRecorded();

    const collapsed = recorder.record({
      model: models({ collapsedFilePaths: new Set(["b.ts"]) }),
      window: EVERYTHING,
      style: "dark",
    });
    expect(takeRecorded()).toEqual([]);
    expect(collapsed.retired.map((picture) => picture.name)).toEqual([
      "b.ts:0:0 fixed",
      "b.ts:0:0 code",
      "b.ts:1:0 fixed",
      "b.ts:1:0 code",
    ]);

    recorder.record({ model: models(), window: EVERYTHING, style: "dark" });
    expect(takeRecorded()).toEqual([
      "b.ts:0:0 fixed",
      "b.ts:0:0 code",
      "b.ts:1:0 fixed",
      "b.ts:1:0 code",
    ]);
  });

  it("re-records only the file whose content changed", () => {
    const { recorder, takeRecorded } = createTestRecorder();
    const input = createTestDiffModelInput(files, monospace);
    const models = createModels(input);
    recorder.record({ model: models(), window: EVERYTHING, style: "dark" });
    takeRecorded();

    const edited = [createTestDiffFileWithLines("a.ts", 99), files[1]!, files[2]!];
    recorder.record({ model: models({ files: edited }), window: EVERYTHING, style: "dark" });
    expect(takeRecorded()).toEqual([
      "a.ts header",
      ...["0", "1", "2", "3"].flatMap((block) => [`a.ts:${block}:0 fixed`, `a.ts:${block}:0 code`]),
    ]);
  });

  it("records a line again once its text is measured", () => {
    const { recorder, takeRecorded } = createTestRecorder();
    const models = createModels(createTestDiffModelInput(files, monospace));
    recorder.record({
      model: models({ materializationWindow: { top: 0, height: 1200 } }),
      window: EVERYTHING,
      style: "dark",
    });
    takeRecorded();
    recorder.record({
      model: models({ materializationWindow: { top: 0, height: 1800 } }),
      window: EVERYTHING,
      style: "dark",
    });
    expect(takeRecorded()).toEqual([
      "a.ts:2:0 fixed",
      "a.ts:2:0 code",
      "a.ts:3:0 fixed",
      "a.ts:3:0 code",
    ]);
  });

  it("replaces every picture when the style changes", () => {
    const { recorder, takeRecorded } = createTestRecorder();
    const model = buildDiffDocumentModel(createTestDiffModelInput(files, monospace));
    const dark = recorder.record({ model, window: EVERYTHING, style: "dark" });
    takeRecorded();

    const light = recorder.record({ model, window: EVERYTHING, style: "light" });
    expect(takeRecorded()).toHaveLength(picturesOf(dark.scene).length);
    expect(new Set(light.retired)).toEqual(new Set(picturesOf(dark.scene)));
    expect(new Set(picturesOf(light.scene).map((picture) => picture.style))).toEqual(
      new Set(["light"]),
    );
  });

  it("retires every picture exactly once over its lifetime", () => {
    const { recorder } = createTestRecorder();
    const model = buildDiffDocumentModel(createTestDiffModelInput(files, monospace));
    const seen = new Set<TestPicture>();
    const retired: TestPicture[] = [];
    for (const [top, style] of [
      [0, "dark"],
      [900, "dark"],
      [0, "light"],
      [2400, "light"],
    ] as const) {
      const result = recorder.record({ model, window: { top, bottom: top + 800 }, style });
      for (const picture of picturesOf(result.scene)) seen.add(picture);
      retired.push(...result.retired);
    }
    retired.push(...recorder.clear());
    expect(retired).toHaveLength(seen.size);
    expect(new Set(retired)).toEqual(seen);
    expect(recorder.clear()).toEqual([]);
  });
});
