import { expect, test } from "vitest";
import { decodeDiffFrame, encodeDiffFrame } from "./diff.js";
import { decodeBinaryFrame } from "./demux.js";
import { decodePluginFrame } from "./plugin.js";

test("routes diff revisions independently of plugin frames", () => {
  const frame = {
    opcode: 0x40 as const,
    slot: 0,
    revision: 1,
    baseRevision: 0,
    baseSha: "",
    headSha: "",
    mergeBaseSha: "",
    entries: [],
  };
  const bytes = encodeDiffFrame(frame);
  expect([...bytes]).toEqual([64, 0, 1, 1, 0, 0, 0, 0, 0]);
  expect(decodeDiffFrame(bytes)).toEqual(frame);
  expect(decodeBinaryFrame(bytes)).toEqual({ kind: "diff", frame });
  expect(decodePluginFrame(bytes)).toBeNull();
});

test("roundtrips Unicode runs and materializes the existing file shape", async () => {
  const { materializeDiffFile } = await import("./diff.js");
  const frame = {
    opcode: 0x41 as const,
    slot: 255,
    revision: 128,
    files: [
      {
        path: "é.ts",
        hunks: [
          {
            oldStart: 1,
            oldCount: 1,
            newStart: 1,
            newCount: 1,
            lines: [
              {
                type: "add" as const,
                content: "😀é",
                runs: [
                  { style: "string", length: 2 },
                  { style: null, length: 2 },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
  expect(decodeDiffFrame(encodeDiffFrame(frame))).toEqual(frame);
  const file = materializeDiffFile(
    {
      path: "é.ts",
      oldPath: null,
      change: "modified",
      content: "text",
      additions: 1,
      deletions: 1,
      body: true,
    },
    frame.files[0],
    false,
  );
  expect(file.hunks[0].lines[0].tokens).toEqual([
    { text: "😀", style: "string" },
    { text: "é", style: null },
  ]);
});

test("preserves binary additions, modifications, deletions and mode-only text", async () => {
  const { materializeDiffFile } = await import("./diff.js");
  for (const change of ["added", "modified", "deleted"] as const) {
    const entry = {
      path: "image.png",
      oldPath: null,
      change,
      content: "binary" as const,
      additions: 0,
      deletions: 0,
      body: false,
    };
    const begin = {
      opcode: 0x40 as const,
      slot: 1,
      revision: 1,
      baseRevision: 0,
      baseSha: "",
      headSha: "",
      mergeBaseSha: "",
      entries: [entry],
    };
    expect(decodeDiffFrame(encodeDiffFrame(begin))).toEqual(begin);
    expect(materializeDiffFile(entry, null, false)).toEqual({
      path: "image.png",
      isNew: change === "added",
      isDeleted: change === "deleted",
      additions: 0,
      deletions: 0,
      status: "binary",
      hunks: [],
    });
  }
  expect(
    materializeDiffFile(
      {
        path: "script",
        oldPath: null,
        change: "modified",
        content: "text",
        additions: 0,
        deletions: 0,
        body: true,
      },
      { path: "script", hunks: [] },
      false,
    ),
  ).toEqual({
    path: "script",
    isNew: false,
    isDeleted: false,
    additions: 0,
    deletions: 0,
    status: "ok",
    hunks: [],
  });
});

test("rejects every truncated prefix, unknown version, trailing data, and invalid coverage", () => {
  const end = {
    opcode: 0x42 as const,
    slot: 1,
    revision: 9007199254740991,
    diffTooLarge: true,
    omitted: ["a.ts"],
    error: { code: "REF_NOT_FOUND" as const, message: "missing" },
  };
  const bytes = encodeDiffFrame(end);
  expect(decodeDiffFrame(bytes)).toEqual(end);
  for (let length = 0; length < bytes.length; length++)
    expect(() => decodeDiffFrame(bytes.slice(0, length))).toThrow();
  const version = bytes.slice();
  version[2] = 2;
  expect(() => decodeDiffFrame(version)).toThrow("version");
  expect(() => decodeDiffFrame(Uint8Array.from([...bytes, 0]))).toThrow("Trailing");
  expect(() =>
    encodeDiffFrame({
      opcode: 0x41,
      slot: 1,
      revision: 1,
      files: [
        {
          path: "x",
          hunks: [
            {
              oldStart: 0,
              oldCount: 0,
              newStart: 1,
              newCount: 1,
              lines: [{ type: "add", content: "😀", runs: [{ style: null, length: 1 }] }],
            },
          ],
        },
      ],
    }),
  ).toThrow("cover");
});

test("uses fixed UTF-8 byte vectors while runs count UTF-16 units", () => {
  const bytes = Uint8Array.from([
    65, 0, 1, 1, 1, 1, 120, 1, 0, 0, 1, 1, 1, 129, 7, 240, 159, 152, 128, 101, 204, 129, 1, 3, 4,
  ]);
  const frame = {
    opcode: 0x41 as const,
    slot: 0,
    revision: 1,
    files: [
      {
        path: "x",
        hunks: [
          {
            oldStart: 0,
            oldCount: 0,
            newStart: 1,
            newCount: 1,
            lines: [
              { type: "add" as const, content: "😀é", runs: [{ style: "string", length: 4 }] },
            ],
          },
        ],
      },
    ],
  };
  expect(encodeDiffFrame(frame)).toEqual(bytes);
  expect(decodeDiffFrame(bytes)).toEqual(frame);
  const unknownStyle = bytes.slice();
  unknownStyle[23] = 255;
  expect(decodeDiffFrame(unknownStyle)).toEqual({
    ...frame,
    files: [
      {
        ...frame.files[0],
        hunks: [
          {
            ...frame.files[0].hunks[0],
            lines: [{ type: "add", content: "😀é", runs: [{ style: null, length: 4 }] }],
          },
        ],
      },
    ],
  });
});

test("roundtrips generated entry lists across varint boundaries", () => {
  for (const revision of [0, 1, 127, 128, 16383, 16384, 4294967296, Number.MAX_SAFE_INTEGER]) {
    const entries = Array.from({ length: 130 }, (_, index) => ({
      path: `src/${index}-😀.ts`,
      oldPath: `old/${index}.ts`,
      change: "renamed" as const,
      content: "text" as const,
      additions: index * 128,
      deletions: index,
      body: true,
    }));
    const begin = {
      opcode: 0x40 as const,
      slot: 255,
      revision,
      baseRevision: 0,
      baseSha: "base",
      headSha: "head",
      mergeBaseSha: "merge",
      entries,
    };
    expect(decodeDiffFrame(encodeDiffFrame(begin))).toEqual(begin);
  }
});

test.each([true, false])(
  "preserves BOM-prefixed paths and source lines with runs=%s",
  (highlight) => {
    const frame = {
      opcode: 0x41 as const,
      slot: 0,
      revision: 1,
      files: [
        {
          path: "\uFEFFbom.ts",
          hunks: [
            {
              oldStart: 1,
              oldCount: 1,
              newStart: 1,
              newCount: 1,
              lines: (["add", "remove", "context"] as const).map((type) => ({
                type,
                content: "\uFEFFvalue",
                runs: highlight ? [{ style: null, length: 6 }] : undefined,
              })),
            },
          ],
        },
      ],
    };
    expect(decodeDiffFrame(encodeDiffFrame(frame))).toEqual(frame);
  },
);

test("roundtrips diffAddition and diffDeletion run styles", () => {
  const frame = {
    opcode: 0x41 as const,
    slot: 0,
    revision: 1,
    files: [
      {
        path: "changes.diff",
        hunks: [
          {
            oldStart: 1,
            oldCount: 1,
            newStart: 1,
            newCount: 1,
            lines: [
              {
                type: "remove" as const,
                content: "-old",
                runs: [{ style: "diffDeletion", length: 4 }],
              },
              {
                type: "add" as const,
                content: "+new",
                runs: [{ style: "diffAddition", length: 4 }],
              },
            ],
          },
        ],
      },
    ],
  };
  expect(decodeDiffFrame(encodeDiffFrame(frame))).toEqual(frame);
});

test("encodes ASCII, UTF-8, emoji, surrogates, varint boundaries, and all enum tables byte-for-byte", async () => {
  const { DIFF_HIGHLIGHT_STYLES, DiffOpcode, encodeDiffFrameChunks } = await import("./diff.js");
  const te = new TextEncoder();
  const refUint = (v: number): number[] => {
    const out: number[] = [];
    let n = v;
    do {
      const next = n % 128;
      n = Math.floor(n / 128);
      out.push(next + (n ? 128 : 0));
    } while (n);
    return out;
  };
  const refStr = (s: string): number[] => {
    if (!s.length) return [0];
    const b = te.encode(s);
    return [...refUint(b.length), ...b];
  };

  // Exercise short (<=48) and long (>48) ASCII, multi-byte UTF-8, emoji, combining marks,
  // lone surrogates, BOM, and varint-length prefix crossings (43*3=129, 126+2=128, 16382+2=16384).
  const samples = [
    "",
    "a",
    "short ascii path/to/file.ts",
    "a".repeat(48),
    "a".repeat(49),
    "b".repeat(127),
    "c".repeat(128),
    "é",
    "😀e\u0301",
    "\uFEFFprefix-日本語-🚀",
    `${"a".repeat(40)}é`,
    "€".repeat(43), // 43 UTF-16 units (<=48 fast path) -> 129 UTF-8 bytes (2-byte varint!)
    `${"a".repeat(126)}é`, // 127 UTF-16 units -> 128 UTF-8 bytes (1->2 byte varint)
    `${"x".repeat(16382)}é`, // 16383 UTF-16 units -> 16384 UTF-8 bytes (2->3 byte varint)
    `${"x".repeat(16381)}€`, // 16382 UTF-16 units -> 16384 UTF-8 bytes (2->3 byte varint)
    "ok\uD800lone\uDC00surrogates",
    "prefix-longer-than-48-chars-with-emoji-at-the-end-👨‍👩‍👧‍👦",
  ];

  // Test all highlight styles (plus unknown/prototype keys) and all line kinds.
  const kinds = ["context", "add", "remove", "header"] as const;
  const allStyleRuns = [
    ...DIFF_HIGHLIGHT_STYLES.map((style) => ({ style, length: 1 })),
    { style: "unknown-style", length: 1 },
    { style: "toString", length: 1 },
    { style: "constructor", length: 1 },
    { style: "__proto__", length: 1 },
  ];
  const allStylesContent = "x".repeat(allStyleRuns.length);

  const bodiesFrame = {
    opcode: DiffOpcode.Bodies,
    slot: 7,
    revision: 0x80000001,
    files: [
      {
        path: "src/all-cases-🚀.ts",
        hunks: [
          {
            oldStart: 0,
            oldCount: 127,
            newStart: 128,
            newCount: 16384,
            lines: [
              ...samples.map((content, idx) => ({
                type: kinds[idx % kinds.length]!,
                content,
                runs:
                  content.length > 0 && idx % 2 === 0
                    ? [
                        {
                          style: DIFF_HIGHLIGHT_STYLES[idx % DIFF_HIGHLIGHT_STYLES.length]!,
                          length: content.length,
                        },
                      ]
                    : undefined,
              })),
              {
                type: "add" as const,
                content: allStylesContent,
                runs: allStyleRuns,
              },
            ],
          },
        ],
      },
    ],
  };

  // Build reference bytes independently
  const expectedBodies: number[] = [
    DiffOpcode.Bodies,
    7,
    1,
    ...refUint(0x80000001),
    1,
    ...refStr("src/all-cases-🚀.ts"),
    1,
    ...refUint(0),
    ...refUint(127),
    ...refUint(128),
    ...refUint(16384),
    ...refUint(bodiesFrame.files[0].hunks[0].lines.length),
  ];
  for (const line of bodiesFrame.files[0].hunks[0].lines) {
    const kindIdx = kinds.indexOf(line.type);
    expectedBodies.push(kindIdx | (line.runs ? 128 : 0));
    expectedBodies.push(...refStr(line.content));
    expectedBodies.push(...refUint(line.runs ? line.runs.length : 0));
    for (const run of line.runs ?? []) {
      const styleIdx = DIFF_HIGHLIGHT_STYLES.indexOf(
        run.style as (typeof DIFF_HIGHLIGHT_STYLES)[number],
      );
      expectedBodies.push(Math.max(0, styleIdx));
      expectedBodies.push(...refUint(run.length));
    }
  }

  const encodedBodies = encodeDiffFrame(bodiesFrame);
  expect(encodedBodies).toEqual(Uint8Array.from(expectedBodies));
  // Lone surrogates decode as U+FFFD, and unknown styles decode as null.
  const decodedBodies = decodeDiffFrame(encodedBodies);
  expect(decodedBodies.opcode).toBe(DiffOpcode.Bodies);
  if (decodedBodies.opcode === DiffOpcode.Bodies) {
    const lastLine = decodedBodies.files[0].hunks[0].lines.at(-1)!;
    expect(lastLine.runs?.slice(0, DIFF_HIGHLIGHT_STYLES.length).map((r) => r.style)).toEqual([
      ...DIFF_HIGHLIGHT_STYLES,
    ]);
    expect(lastLine.runs?.slice(DIFF_HIGHLIGHT_STYLES.length).map((r) => r.style)).toEqual([
      null,
      null,
      null,
      null,
    ]);
  }

  // Test all Begin changes/contents and all End error codes
  const changes = ["added", "modified", "deleted", "renamed"] as const;
  const beginFrame = {
    opcode: DiffOpcode.Begin,
    slot: 2,
    revision: 16384,
    baseRevision: 16383,
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    mergeBaseSha: "c".repeat(40),
    entries: changes.flatMap((change, i) => [
      {
        path: `text-${i}-é.ts`,
        oldPath: change === "renamed" ? `old-${i}.ts` : null,
        change,
        content: "text" as const,
        additions: i * 200,
        deletions: i * 100,
        body: i % 2 === 0,
      },
      {
        path: `bin-${i}.png`,
        oldPath: null,
        change,
        content: "binary" as const,
        additions: 0,
        deletions: 0,
        body: false,
      },
    ]),
  };
  expect(decodeDiffFrame(encodeDiffFrame(beginFrame))).toEqual(beginFrame);

  const errorCodes = [
    null,
    "NOT_GIT_REPO",
    "REF_NOT_FOUND",
    "INVALID_COMPARE",
    "TOO_MANY_SUBSCRIPTIONS",
    "UNKNOWN",
  ] as const;
  for (const [idx, code] of errorCodes.entries()) {
    const endFrame = {
      opcode: DiffOpcode.End,
      slot: 1,
      revision: idx,
      diffTooLarge: idx % 2 === 1,
      omitted: idx === 0 ? [] : [`omitted-${idx}-😀.ts`],
      error: code ? { code, message: `err ${code}` } : null,
    };
    const encoded = encodeDiffFrame(endFrame);
    expect(decodeDiffFrame(encoded)).toEqual(endFrame);
    expect([...encodeDiffFrameChunks(endFrame)]).toEqual([encoded]);
  }
});

test("chunks oversized Begin and End frames cleanly and rejects single oversized items", async () => {
  const { DiffOpcode, InvalidDiffFrameError, encodeDiffFrameChunks } = await import("./diff.js");

  // 1. Begin exceeding MANIFEST_CHUNK_COUNT (8192)
  const manyEntries = Array.from({ length: 8200 }, (_, i) => ({
    path: `src/f-${i}.ts`,
    oldPath: null,
    change: "modified" as const,
    content: "text" as const,
    additions: i,
    deletions: 1,
    body: true,
  }));
  const countBegin = {
    opcode: DiffOpcode.Begin,
    slot: 1,
    revision: 5,
    baseRevision: 4,
    baseSha: "a",
    headSha: "b",
    mergeBaseSha: "c",
    entries: manyEntries,
  };
  const countChunks = [...encodeDiffFrameChunks(countBegin)];
  expect(countChunks.length).toBe(3); // empty Begin + 8192 Manifest + 8 Manifest
  const decodedCountFrames = countChunks.map((c) => decodeDiffFrame(c));
  expect(decodedCountFrames[0]).toEqual({ ...countBegin, entries: [] });
  expect(
    decodedCountFrames.slice(1).flatMap((f) => (f.opcode === DiffOpcode.Manifest ? f.entries : [])),
  ).toEqual(manyEntries);

  // 2. Begin with <= 8192 entries but > 1 MiB total (triggers halving)
  const longPath = "a/".repeat(400); // 800 bytes
  const budgetEntries = Array.from({ length: 2000 }, (_, i) => ({
    path: `${longPath}file-${i}.ts`,
    oldPath: null,
    change: "added" as const,
    content: "text" as const,
    additions: 1,
    deletions: 0,
    body: true,
  }));
  const budgetBegin = { ...countBegin, entries: budgetEntries };
  const budgetChunks = [...encodeDiffFrameChunks(budgetBegin)];
  expect(budgetChunks.length).toBeGreaterThan(2);
  for (const chunk of budgetChunks) expect(chunk.length).toBeLessThanOrEqual(1024 * 1024);
  const reconstructed = budgetChunks.slice(1).flatMap((c) => {
    const f = decodeDiffFrame(c);
    return f.opcode === DiffOpcode.Manifest ? f.entries : [];
  });
  expect(reconstructed).toEqual(budgetEntries);

  // 3. End with omitted paths exceeding 1 MiB (triggers halving)
  const budgetOmitted = Array.from({ length: 2000 }, (_, i) => `${longPath}omitted-${i}.ts`);
  const budgetEnd = {
    opcode: DiffOpcode.End,
    slot: 1,
    revision: 5,
    diffTooLarge: true,
    omitted: budgetOmitted,
    error: null,
  };
  const endChunks = [...encodeDiffFrameChunks(budgetEnd)];
  expect(endChunks.length).toBeGreaterThan(2);
  for (const chunk of endChunks) expect(chunk.length).toBeLessThanOrEqual(1024 * 1024);
  expect(decodeDiffFrame(endChunks.at(-1)!)).toEqual({ ...budgetEnd, omitted: [] });
  const reconstructedOmitted = endChunks.slice(0, -1).flatMap((c) => {
    const f = decodeDiffFrame(c);
    return f.opcode === DiffOpcode.Manifest ? f.omitted : [];
  });
  expect(reconstructedOmitted).toEqual(budgetOmitted);

  // 4. Single item > 1 MiB throws InvalidDiffFrameError
  const hugeEnd = {
    opcode: DiffOpcode.End,
    slot: 1,
    revision: 5,
    diffTooLarge: false,
    omitted: ["x".repeat(1024 * 1024 + 10)],
    error: null,
  };
  expect(() => [...encodeDiffFrameChunks(hugeEnd)]).toThrow(InvalidDiffFrameError);
});

test("isolates returned buffers from scratch writer reuse and recovers after errors", async () => {
  const { DiffOpcode, InvalidDiffFrameError } = await import("./diff.js");
  const frameA = {
    opcode: DiffOpcode.End,
    slot: 1,
    revision: 10,
    diffTooLarge: false,
    omitted: ["a", "ab", "abc", "abcd", "a".repeat(73), "b".repeat(300)],
    error: null,
  };
  const frameB = {
    opcode: DiffOpcode.End,
    slot: 2,
    revision: 20,
    diffTooLarge: true,
    omitted: ["z".repeat(40)],
    error: { code: "UNKNOWN" as const, message: "boom" },
  };

  const bytesA = encodeDiffFrame(frameA);
  const snapshotA = bytesA.slice();
  const bytesB = encodeDiffFrame(frameB);

  // Encoding frameB must not overwrite bytesA
  expect(bytesA).toEqual(snapshotA);
  expect(decodeDiffFrame(bytesA)).toEqual(frameA);
  expect(decodeDiffFrame(bytesB)).toEqual(frameB);

  // Mutating bytesA must not affect subsequent encodings
  bytesA.fill(0xff);
  expect(encodeDiffFrame(frameA)).toEqual(snapshotA);

  // Throwing mid-encode must leave scratch writer clean for the next call
  expect(() =>
    encodeDiffFrame({
      opcode: DiffOpcode.Bodies,
      slot: 1,
      revision: 1,
      files: [
        {
          path: "bad.ts",
          hunks: [
            {
              oldStart: 1,
              oldCount: 1,
              newStart: 1,
              newCount: 1,
              lines: [{ type: "add", content: "abc", runs: [{ style: "keyword", length: 2 }] }],
            },
          ],
        },
      ],
    }),
  ).toThrow(InvalidDiffFrameError);
  expect(encodeDiffFrame(frameA)).toEqual(snapshotA);

  // Invalid UTF-8 bytes at short (1..4) and medium (<=256) lengths must throw InvalidDiffFrameError
  for (const bad of [
    Uint8Array.from([0x80]),
    Uint8Array.from([0x61, 0xff]),
    Uint8Array.from([0x61, 0x62, 0xc0]),
    Uint8Array.from([0x61, 0x62, 0x63, 0xfe]),
    Uint8Array.from([...Array.from({ length: 50 }, () => 0x61), 0xff]),
  ]) {
    const raw = Uint8Array.from([
      DiffOpcode.End,
      0,
      1,
      1, // revision=1
      0, // flags=0
      1, // omitted count=1
      bad.length,
      ...bad,
      0, // error code=null
      0, // error message=""
    ]);
    expect(() => decodeDiffFrame(raw)).toThrow(InvalidDiffFrameError);
  }
});
