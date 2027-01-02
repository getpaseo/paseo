import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { ListedFile } from "./git.js";
import { HighlightSources } from "./sources.js";

function sortComparisonFiles(files: ListedFile[]): ListedFile[] {
  return files.sort((left, right) => left.entry.path.localeCompare(right.entry.path));
}

function makeListedFile(
  path: string,
  options?: {
    oldPath?: string | null;
    change?: ListedFile["entry"]["change"];
    content?: ListedFile["entry"]["content"];
  },
): ListedFile {
  const oldPath = options?.oldPath ?? null;
  const change = options?.change ?? (oldPath !== null ? "renamed" : "modified");
  const content = options?.content ?? "text";
  return {
    entry: {
      path,
      oldPath,
      change,
      content,
      additions: 1,
      deletions: 1,
      body: content === "text",
    },
    identity: `id:${path}:${oldPath ?? ""}`,
    source: { kind: "tracked" },
  };
}

function baselineFindIndex(files: readonly ListedFile[], file: ListedFile): number {
  let low = 0;
  let high = files.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (files[middle]!.entry.path.localeCompare(file.entry.path) < 0) low = middle + 1;
    else high = middle;
  }
  for (let index = low; index < files.length; index++) {
    const path = files[index]!.entry.path;
    if (path === file.entry.path) return index;
    if (path.localeCompare(file.entry.path) !== 0) break;
  }
  return -1;
}

function createSources(files: ListedFile[]): HighlightSources {
  return new HighlightSources({
    cwd: "/tmp/unused",
    baseSha: "0".repeat(40),
    headSha: "1".repeat(40),
    files,
  });
}

describe("HighlightSources.findIndex", () => {
  test("returns -1 for empty file list and throws on read", async () => {
    const sources = createSources([]);
    const query = makeListedFile("src/index.ts");
    expect(sources.findIndex(query)).toBe(-1);
    await expect(sources.read(query)).rejects.toThrow("Unknown comparison file");
  });

  test("handles sequential, repeated, binary-search, and map-backed lookups identically to baseline", () => {
    const files = sortComparisonFiles(
      Array.from({ length: 120 }, (_, i) =>
        makeListedFile(`packages/server/src/mod-${String(i % 10).padStart(2, "0")}/f-${i}.ts`),
      ),
    );

    // 1. Pure sequential scan + repeated lookups
    const seqSources = createSources(files);
    for (const file of files) {
      expect(seqSources.findIndex(file)).toBe(baselineFindIndex(files, file));
      expect(seqSources.findIndex(file)).toBe(baselineFindIndex(files, file));
    }

    // 2. Non-sequential lookups spanning both binary search (< threshold) and lazy Map (>= threshold)
    const randSources = createSources(files);
    for (let step = 0; step < 60; step++) {
      const idx = (step * 37 + 13) % files.length;
      const query = makeListedFile(files[idx]!.entry.path);
      expect(randSources.findIndex(query)).toBe(baselineFindIndex(files, query));
    }
    expect(randSources.findIndex(makeListedFile("does/not/exist.ts"))).toBe(-1);
  });

  test("resolves duplicate exact paths to their first index across all lookup paths", () => {
    const files = sortComparisonFiles([
      makeListedFile("a.ts"),
      makeListedFile("a.ts"),
      makeListedFile("b.ts"),
      makeListedFile("b.ts"),
      makeListedFile("b.ts"),
      makeListedFile("c.ts"),
    ]);

    // Sequential + repeated
    const seqSources = createSources(files);
    for (const file of files) {
      expect(seqSources.findIndex(file)).toBe(baselineFindIndex(files, file));
    }

    // Repeated non-sequential lookups crossing the map build threshold
    const mapSources = createSources(files);
    const queries = [
      makeListedFile("c.ts"),
      makeListedFile("a.ts"),
      makeListedFile("b.ts"),
      makeListedFile("missing.ts"),
    ];
    for (let round = 0; round < 10; round++) {
      for (const query of queries) {
        expect(mapSources.findIndex(query)).toBe(baselineFindIndex(files, query));
      }
    }
    expect(mapSources.findIndex(makeListedFile("a.ts"))).toBe(0);
    expect(mapSources.findIndex(makeListedFile("b.ts"))).toBe(2);
    expect(mapSources.findIndex(makeListedFile("c.ts"))).toBe(5);
  });

  test("handles collation-equal NFC/NFD paths and interleaved duplicates identically to baseline", () => {
    const nfc = "caf\u00e9.ts";
    const nfd = "cafe\u0301.ts";
    expect(nfc).not.toBe(nfd);
    expect(nfc.localeCompare(nfd)).toBe(0);

    // Interleaved collation-equal paths: [nfc, nfd, nfc]
    const files = [
      makeListedFile("a.ts"),
      makeListedFile(nfc),
      makeListedFile(nfd),
      makeListedFile(nfc),
      makeListedFile("z.ts"),
    ];

    // Tricky sequential-adjacent case: query nfd (index 2), then query nfc (must return 1, NOT 3!)
    const sources = createSources(files);
    expect(sources.findIndex(makeListedFile(nfd))).toBe(2);
    expect(sources.findIndex(makeListedFile(nfc))).toBe(1);
    expect(sources.findIndex(makeListedFile(nfc))).toBe(
      baselineFindIndex(files, makeListedFile(nfc)),
    );
    expect(sources.findIndex(makeListedFile(nfd))).toBe(
      baselineFindIndex(files, makeListedFile(nfd)),
    );

    // Push past map threshold and re-verify
    for (let i = 0; i < 25; i++) {
      const q = i % 2 === 0 ? makeListedFile("z.ts") : makeListedFile("a.ts");
      expect(sources.findIndex(q)).toBe(baselineFindIndex(files, q));
    }
    expect(sources.findIndex(makeListedFile(nfc))).toBe(1);
    expect(sources.findIndex(makeListedFile(nfd))).toBe(2);

    // Collation-equal path that is NOT present by exact string equality must return -1
    const onlyNfc = [makeListedFile("a.ts"), makeListedFile(nfc), makeListedFile("z.ts")];
    const onlyNfcSources = createSources(onlyNfc);
    expect(onlyNfcSources.findIndex(makeListedFile(nfd))).toBe(-1);
    for (let i = 0; i < 20; i++) {
      expect(onlyNfcSources.findIndex(makeListedFile(nfd))).toBe(-1);
    }
  });

  test("matches strictly by entry.path and ignores oldPath", () => {
    const renamed = makeListedFile("src/new-name.ts", { oldPath: "src/old-name.ts" });
    const files = sortComparisonFiles([
      makeListedFile("src/alpha.ts"),
      renamed,
      makeListedFile("src/zeta.ts"),
    ]);

    const sources = createSources(files);
    // Searching by oldPath does NOT match the renamed file
    expect(sources.findIndex(makeListedFile("src/old-name.ts"))).toBe(-1);
    // Searching by path matches even if query has a different oldPath
    expect(sources.findIndex(makeListedFile("src/new-name.ts", { oldPath: "other.ts" }))).toBe(
      baselineFindIndex(files, renamed),
    );
  });

  test("handles prototype-named keys, uppercase, underscores, and Unicode paths", () => {
    const rawPaths = [
      "__proto__",
      "constructor",
      "toString",
      "README.md",
      "readme.md",
      "src/_internal/util.ts",
      "src/A-file.ts",
      "src/a-file.ts",
      "docs/Über.md",
      "中文/日本語.ts",
    ];
    const files = sortComparisonFiles(rawPaths.map((p) => makeListedFile(p)));
    const sources = createSources(files);

    // Query both before and after map materialization
    const probes = [...rawPaths, "missing.ts", "valueOf", "hasOwnProperty", "README.MD"];
    for (let round = 0; round < 4; round++) {
      for (const path of probes) {
        const query = makeListedFile(path);
        expect(sources.findIndex(query)).toBe(baselineFindIndex(files, query));
      }
    }
  });

  test("matches baseline across randomized mixed-character, duplicate, and missing queries", () => {
    let seed = 0x5f3759df;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };

    const prefixes = ["src", "packages/Server", "docs/_ref", "caf\u00e9", "cafe\u0301", "中文"];
    const files: ListedFile[] = [];
    for (let i = 0; i < 300; i++) {
      const prefix = prefixes[nextRand() % prefixes.length]!;
      const num = nextRand() % 200; // intentionally creates duplicates
      files.push(makeListedFile(`${prefix}/file-${num}.ts`));
    }
    sortComparisonFiles(files);

    const sources = createSources(files);
    for (let i = 0; i < 500; i++) {
      const query =
        i % 5 === 0
          ? makeListedFile(`missing/path-${i}.ts`)
          : makeListedFile(files[nextRand() % files.length]!.entry.path);
      expect(sources.findIndex(query)).toBe(baselineFindIndex(files, query));
    }
  });
});

describe("HighlightSources.read", () => {
  test("reads base and head contents across page boundaries and renamed files", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "diff-sources-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    try {
      git("init", "-b", "main");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test");

      const fileCount = 70;
      for (let i = 0; i < fileCount; i++) {
        await writeFile(join(cwd, `f-${String(i).padStart(3, "0")}.txt`), `base-${i}\n`);
      }
      await writeFile(join(cwd, "old-name.txt"), "renamed-base\n");
      git("add", ".");
      git("-c", "commit.gpgsign=false", "commit", "-m", "base");
      const baseSha = git("rev-parse", "HEAD");

      for (let i = 0; i < fileCount; i++) {
        await writeFile(join(cwd, `f-${String(i).padStart(3, "0")}.txt`), `head-${i}\n`);
      }
      git("mv", "old-name.txt", "z-renamed.txt");
      await writeFile(join(cwd, "z-renamed.txt"), "renamed-head\n");
      await writeFile(join(cwd, "z-added.txt"), "added-head\n");
      git("add", ".");
      git("-c", "commit.gpgsign=false", "commit", "-m", "head");
      const headSha = git("rev-parse", "HEAD");

      const files = sortComparisonFiles([
        ...Array.from({ length: fileCount }, (_, i) =>
          makeListedFile(`f-${String(i).padStart(3, "0")}.txt`),
        ),
        makeListedFile("z-renamed.txt", { oldPath: "old-name.txt", change: "renamed" }),
        makeListedFile("z-added.txt", { change: "added" }),
      ]);

      const sources = new HighlightSources({ cwd, baseSha, headSha, files });

      // Page 0
      const first = await sources.read(files[0]!);
      expect(first).toEqual({ oldFileContent: "base-0\n", newFileContent: "head-0\n" });

      // Page 1 (index >= 64)
      const secondPageFile = files[66]!;
      const secondPage = await sources.read(secondPageFile);
      expect(secondPage).toEqual({ oldFileContent: "base-66\n", newFileContent: "head-66\n" });

      // Renamed file uses oldPath for base and path for head
      const renamedEntry = files.find((f) => f.entry.path === "z-renamed.txt")!;
      expect(await sources.read(renamedEntry)).toEqual({
        oldFileContent: "renamed-base\n",
        newFileContent: "renamed-head\n",
      });

      // Added file has null oldFileContent
      const addedEntry = files.find((f) => f.entry.path === "z-added.txt")!;
      expect(await sources.read(addedEntry)).toEqual({
        oldFileContent: null,
        newFileContent: "added-head\n",
      });

      // Unknown file rejects
      await expect(sources.read(makeListedFile("nonexistent.txt"))).rejects.toThrow(
        "Unknown comparison file",
      );
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }, 30000);
});
