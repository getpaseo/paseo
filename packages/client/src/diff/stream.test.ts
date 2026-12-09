import { expect, test } from "vitest";
import { DiffStream, sameFile } from "./stream.js";
import {
  decodeDiffFrame,
  DiffOpcode,
  encodeDiffFrameChunks,
  type DiffBegin,
} from "@getpaseo/protocol/binary-frames/index";
import type { ParsedDiffFile } from "@getpaseo/protocol/messages";
import type { DiffState } from "./index.js";
const entry = {
  path: "a.ts",
  oldPath: null,
  change: "modified" as const,
  content: "text" as const,
  additions: 1,
  deletions: 0,
  body: true,
};
const begin = (revision: number, baseRevision = 0): DiffBegin => ({
  opcode: DiffOpcode.Begin,
  slot: 0,
  revision,
  baseRevision,
  baseSha: "a",
  headSha: "b",
  mergeBaseSha: "",
  entries: [entry],
});
const end = (revision: number) =>
  ({
    opcode: DiffOpcode.End,
    slot: 0,
    revision,
    diffTooLarge: false,
    omitted: [],
    error: null,
  }) as const;

test("commits large manifests after the last omission chunk", () => {
  const states: DiffState[] = [];
  const stream = new DiffStream((state) => states.push(state));
  const entries = Array.from({ length: 9_000 }, (_, index) => ({
    ...entry,
    path: `file-${index}`,
  }));
  const frames = [
    ...encodeDiffFrameChunks({ ...begin(1), entries }),
    ...encodeDiffFrameChunks({
      ...end(1),
      diffTooLarge: true,
      omitted: entries.map((file) => file.path),
    }),
  ];
  expect(frames.length).toBeGreaterThan(2);
  for (const bytes of frames.slice(0, -1)) stream.receive(decodeDiffFrame(bytes));
  expect(states.map((state) => state.phase)).toEqual(["loading"]);
  stream.receive(decodeDiffFrame(frames.at(-1)!));
  const ready = states.at(-1);
  expect(ready?.phase).toBe("ready");
  if (ready?.phase !== "ready") throw new Error("Expected a committed diff");
  expect(ready.files).toHaveLength(entries.length);
  expect(ready.files.at(-1)).toMatchObject({ path: entries.at(-1)?.path, status: "too_large" });
});
test("publishes the initial tree, commits on End and buffers refreshes with stable equal files", () => {
  const states: DiffState[] = [];
  const stream = new DiffStream((state) => states.push(state));
  stream.receive(begin(1));
  expect(states[0]).toMatchObject({ phase: "loading", entries: [{ path: "a.ts" }] });
  stream.receive({
    opcode: DiffOpcode.Bodies,
    slot: 0,
    revision: 1,
    files: [{ path: "a.ts", hunks: [] }],
  });
  expect(states).toHaveLength(1);
  stream.receive(end(1));
  const ready = states[1];
  if (ready.phase !== "ready") throw new Error("Expected ready");
  stream.receive(begin(2, 1));
  stream.receive({
    opcode: DiffOpcode.Bodies,
    slot: 0,
    revision: 2,
    files: [{ path: "a.ts", hunks: [] }],
  });
  expect(states).toHaveLength(2);
  stream.receive(end(2));
  const refreshed = states[2];
  if (refreshed.phase !== "ready") throw new Error("Expected ready");
  expect(refreshed.files).toBe(ready.files);
});
test("superseded and stale frames cannot leave the client loading; End is authoritative", () => {
  const states: DiffState[] = [];
  const stream = new DiffStream((s) => states.push(s));
  stream.receive(begin(1));
  stream.receive(begin(2));
  stream.receive(end(1));
  expect(() => stream.receive(end(2))).toThrow(/Missing/);
  stream.receive(begin(3));
  stream.receive({ ...end(3), error: { code: "REF_NOT_FOUND", message: "gone" } });
  expect(states.at(-1)).toMatchObject({ phase: "error", error: { code: "REF_NOT_FOUND" } });
  stream.receive({ ...begin(4), entries: [] });
  stream.receive(end(4));
  expect(states.at(-1)).toMatchObject({ phase: "ready", files: [] });
});
test("unchanged entries retain hunks, omissions override cache, removed paths disappear", () => {
  const states: DiffState[] = [];
  const stream = new DiffStream((s) => states.push(s));
  stream.receive(begin(1));
  stream.receive({ ...end(1), omitted: ["a.ts"], diffTooLarge: true });
  stream.receive({ ...begin(2, 1), entries: [{ ...entry, body: false }] });
  stream.receive(end(2));
  expect(states.at(-1)).toMatchObject({ phase: "ready", files: [{ status: "too_large" }] });
  stream.receive({ ...begin(3, 2), entries: [] });
  stream.receive(end(3));
  expect(states.at(-1)).toMatchObject({ phase: "ready", files: [] });
});

test("inherited bodies survive reorder and metadata-only changes", () => {
  const states: DiffState[] = [];
  const stream = new DiffStream((state) => states.push(state));
  const other = { ...entry, path: "b.ts" };
  stream.receive({ ...begin(1), entries: [entry, other] });
  stream.receive({
    opcode: DiffOpcode.Bodies,
    slot: 0,
    revision: 1,
    files: [
      { path: entry.path, hunks: [] },
      { path: other.path, hunks: [] },
    ],
  });
  stream.receive(end(1));
  const ready = states.at(-1);
  if (ready?.phase !== "ready") throw new Error("Expected ready");

  stream.receive({
    ...begin(2, 1),
    entries: [
      { ...other, body: false, additions: 9 },
      { ...entry, body: false },
    ],
  });
  stream.receive(end(2));
  const refreshed = states.at(-1);
  if (refreshed?.phase !== "ready") throw new Error("Expected ready");
  expect(refreshed.files[0]).toMatchObject({ path: "b.ts", additions: 9 });
  expect(refreshed.files[0]!.hunks).toBe(ready.files[1]!.hunks);
  expect(refreshed.files[1]).toBe(ready.files[0]);
});

test("manifest chunks extend the body index and reject duplicate paths across chunks", () => {
  const states: DiffState[] = [];
  const stream = new DiffStream((state) => states.push(state));
  const second = { ...entry, path: "b.ts" };
  const initial = begin(1);
  stream.receive(initial);
  stream.receive({
    opcode: DiffOpcode.Manifest,
    slot: 0,
    revision: 1,
    entries: [second],
    omitted: [],
  });
  expect(initial.entries).toEqual([entry]);
  expect(() =>
    stream.receive({
      opcode: DiffOpcode.Manifest,
      slot: 0,
      revision: 1,
      entries: [entry],
      omitted: [],
    }),
  ).toThrow("Duplicate diff entry");

  stream.receive({
    opcode: DiffOpcode.Bodies,
    slot: 0,
    revision: 1,
    files: [
      { path: entry.path, hunks: [] },
      { path: second.path, hunks: [] },
    ],
  });
  expect(() =>
    stream.receive({
      opcode: DiffOpcode.Bodies,
      slot: 0,
      revision: 1,
      files: [{ path: second.path, hunks: [] }],
    }),
  ).toThrow("Duplicate diff body");
  expect(() =>
    stream.receive({
      opcode: DiffOpcode.Manifest,
      slot: 0,
      revision: 1,
      entries: [{ ...entry, path: "c.ts" }],
      omitted: [],
    }),
  ).toThrow("Unexpected diff entry chunk");
  stream.receive(end(1));
  expect(states.at(-1)).toMatchObject({
    phase: "ready",
    files: [{ path: "a.ts" }, { path: "b.ts" }],
  });
});

test("body frames still reject files whose manifest entry has no body", () => {
  const stream = new DiffStream(() => {});
  stream.receive({ ...begin(1), entries: [{ ...entry, content: "binary", body: false }] });
  expect(() =>
    stream.receive({
      opcode: DiffOpcode.Bodies,
      slot: 0,
      revision: 1,
      files: [{ path: entry.path, hunks: [] }],
    }),
  ).toThrow("Unexpected diff body");
});

function baselineSameFile(a: ParsedDiffFile, b: ParsedDiffFile): boolean {
  if (
    a.path !== b.path ||
    a.oldPath !== b.oldPath ||
    a.isNew !== b.isNew ||
    a.isDeleted !== b.isDeleted ||
    a.additions !== b.additions ||
    a.deletions !== b.deletions ||
    a.status !== b.status
  )
    return false;
  if (a.hunks === b.hunks) return true;
  return JSON.stringify(a.hunks) === JSON.stringify(b.hunks);
}

function makeSampleFile(): ParsedDiffFile {
  return {
    path: "src/app.ts",
    oldPath: "src/old-app.ts",
    isNew: false,
    isDeleted: false,
    additions: 2,
    deletions: 1,
    status: "ok",
    hunks: [
      {
        oldStart: 10,
        oldCount: 3,
        newStart: 10,
        newCount: 4,
        lines: [
          { type: "header", content: "@@ -10,3 +10,4 @@" },
          {
            type: "context",
            content: "const x = 1;",
            tokens: [
              { text: "const", style: "keyword" },
              { text: " x = ", style: null },
              { text: "1", style: "number" },
              { text: ";", style: "punctuation" },
            ],
          },
          {
            type: "remove",
            content: "return x;",
            tokens: [
              { text: "return", style: "keyword" },
              { text: " x;", style: null },
            ],
          },
          {
            type: "add",
            content: "return x + 1;",
            tokens: [
              { text: "return", style: "keyword" },
              { text: " x + ", style: null },
              { text: "1", style: "number" },
              { text: ";", style: "punctuation" },
            ],
          },
        ],
      },
      {
        oldStart: 40,
        oldCount: 2,
        newStart: 41,
        newCount: 2,
        lines: [
          { type: "context", content: "export default x;" },
          { type: "add", content: "// trailing comment", tokens: [] },
        ],
      },
    ],
  };
}

function cloneFile(file: ParsedDiffFile): ParsedDiffFile {
  return structuredClone(file);
}

test("sameFile matches identical references, shared sub-structures, and deep clones", () => {
  const base = makeSampleFile();
  const clone = cloneFile(base);
  expect(sameFile(base, base)).toBe(true);
  expect(sameFile(base, clone)).toBe(true);
  expect(sameFile(base, { ...base })).toBe(true);
  expect(sameFile(base, { ...base, hunks: [base.hunks[0]!, clone.hunks[1]!] })).toBe(true);

  const withExplicitUndefinedTokens = cloneFile(base);
  withExplicitUndefinedTokens.hunks[0]!.lines[0]!.tokens = undefined;
  expect(sameFile(base, withExplicitUndefinedTokens)).toBe(
    baselineSameFile(base, withExplicitUndefinedTokens),
  );
  expect(sameFile(base, withExplicitUndefinedTokens)).toBe(true);
});

test("sameFile detects single-field mutations across file, hunk, line, and token fields", () => {
  const base = makeSampleFile();
  const mutations: Array<[string, (f: ParsedDiffFile) => void]> = [
    ["file.path", (f) => (f.path = "src/other.ts")],
    ["file.oldPath", (f) => (f.oldPath = "src/other-old.ts")],
    ["file.oldPath undefined", (f) => (f.oldPath = undefined)],
    ["file.isNew", (f) => (f.isNew = true)],
    ["file.isDeleted", (f) => (f.isDeleted = true)],
    ["file.additions", (f) => (f.additions = 99)],
    ["file.deletions", (f) => (f.deletions = 99)],
    ["file.status", (f) => (f.status = "too_large")],
    ["file.status undefined", (f) => (f.status = undefined)],
    ["hunks.length shorter", (f) => f.hunks.pop()],
    [
      "hunks.length longer",
      (f) =>
        f.hunks.push({
          oldStart: 1,
          oldCount: 0,
          newStart: 1,
          newCount: 0,
          lines: [],
        }),
    ],
    ["hunk.oldStart", (f) => (f.hunks[0]!.oldStart = 11)],
    ["hunk.oldCount", (f) => (f.hunks[0]!.oldCount = 4)],
    ["hunk.newStart", (f) => (f.hunks[0]!.newStart = 11)],
    ["hunk.newCount", (f) => (f.hunks[0]!.newCount = 5)],
    ["hunk.lines.length", (f) => f.hunks[0]!.lines.pop()],
    ["line.type", (f) => (f.hunks[0]!.lines[1]!.type = "add")],
    ["line.content", (f) => (f.hunks[0]!.lines[1]!.content = "const x = 2;")],
    ["line.tokens undefined vs []", (f) => (f.hunks[0]!.lines[0]!.tokens = [])],
    ["line.tokens [] vs undefined", (f) => (f.hunks[1]!.lines[1]!.tokens = undefined)],
    ["line.tokens populated vs undefined", (f) => (f.hunks[0]!.lines[1]!.tokens = undefined)],
    ["line.tokens.length", (f) => f.hunks[0]!.lines[1]!.tokens!.pop()],
    ["token.text", (f) => (f.hunks[0]!.lines[1]!.tokens![2]!.text = "2")],
    ["token.style string->string", (f) => (f.hunks[0]!.lines[1]!.tokens![0]!.style = "variable")],
    ["token.style null->string", (f) => (f.hunks[0]!.lines[1]!.tokens![1]!.style = "operator")],
    ["token.style string->null", (f) => (f.hunks[0]!.lines[1]!.tokens![0]!.style = null)],
  ];

  for (const [label, mutate] of mutations) {
    const mutated = cloneFile(base);
    mutate(mutated);
    const expected = baselineSameFile(base, mutated);
    expect(expected, `baseline should detect ${label}`).toBe(false);
    expect(sameFile(base, mutated), `sameFile(base, mutated) for ${label}`).toBe(expected);
    expect(sameFile(mutated, base), `sameFile(mutated, base) for ${label}`).toBe(expected);
  }
});

test("sameFile handles empty and undefined hunks matching JSON.stringify baseline", () => {
  const emptyA: ParsedDiffFile = {
    path: "empty.ts",
    isNew: false,
    isDeleted: false,
    additions: 0,
    deletions: 0,
    hunks: [],
    status: "ok",
  };
  const emptyB: ParsedDiffFile = { ...emptyA, hunks: [] };
  const undefA = { ...emptyA, hunks: undefined } as unknown as ParsedDiffFile;
  const undefB = { ...emptyA, hunks: undefined } as unknown as ParsedDiffFile;

  for (const [a, b] of [
    [emptyA, emptyB],
    [undefA, undefB],
    [emptyA, undefA],
    [undefA, emptyA],
  ] as const) {
    expect(sameFile(a, b)).toBe(baselineSameFile(a, b));
  }
});

test("DiffStream retains file identity on unchanged tokenized hunks and updates on token change", () => {
  const states: DiffState[] = [];
  const stream = new DiffStream((state) => states.push(state));
  const hunk = {
    oldStart: 1,
    oldCount: 1,
    newStart: 1,
    newCount: 1,
    lines: [
      {
        type: "add" as const,
        content: "const a = 1;",
        runs: [
          { style: "keyword", length: 5 },
          { style: null, length: 5 },
          { style: "number", length: 1 },
          { style: "punctuation", length: 1 },
        ],
      },
    ],
  };

  stream.receive(begin(1));
  stream.receive({
    opcode: DiffOpcode.Bodies,
    slot: 0,
    revision: 1,
    files: [{ path: "a.ts", hunks: [hunk] }],
  });
  stream.receive(end(1));
  const rev1 = states.at(-1);
  if (rev1?.phase !== "ready") throw new Error("Expected ready");

  stream.receive(begin(2, 1));
  stream.receive({
    opcode: DiffOpcode.Bodies,
    slot: 0,
    revision: 2,
    files: [{ path: "a.ts", hunks: [structuredClone(hunk)] }],
  });
  stream.receive(end(2));
  const rev2 = states.at(-1);
  if (rev2?.phase !== "ready") throw new Error("Expected ready");
  expect(rev2.files).toBe(rev1.files);

  const mutatedHunk = structuredClone(hunk);
  mutatedHunk.lines[0]!.runs![2]!.style = "string";
  stream.receive(begin(3, 2));
  stream.receive({
    opcode: DiffOpcode.Bodies,
    slot: 0,
    revision: 3,
    files: [{ path: "a.ts", hunks: [mutatedHunk] }],
  });
  stream.receive(end(3));
  const rev3 = states.at(-1);
  if (rev3?.phase !== "ready") throw new Error("Expected ready");
  expect(rev3.files).not.toBe(rev2.files);
  expect(rev3.files[0]).not.toBe(rev2.files[0]);
  expect(rev3.files[0]!.hunks[0]!.lines[0]!.tokens![2]!.style).toBe("string");
});
