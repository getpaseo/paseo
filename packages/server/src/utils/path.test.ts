import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import {
  areEquivalentPaths,
  createAsyncPathVariantResolver,
  createPathContainmentMatcher,
  createPathEquivalenceMatcher,
  getRealpathAwareRelativePath,
  getRealpathAwareRelativePathAsync,
  isPathInsideRoot,
  normalizePathForIdentity,
} from "./path.js";

describe("path equivalence", () => {
  test.each([
    ["C:/Users/Administrator/GhostFactory", "C:\\Users\\Administrator\\GhostFactory"],
    ["d:\\Projects\\paseo", "D:\\Projects\\paseo"],
    ["C:\\Users\\Administrator\\GhostFactory\\", "C:\\Users\\Administrator\\GhostFactory"],
    [String.raw`\\?\C:\Users\Administrator\GhostFactory`, "C:\\Users\\Administrator\\GhostFactory"],
    [String.raw`\\?\UNC\server\share\GhostFactory`, String.raw`\\server\share\GhostFactory`],
  ])("matches Windows-equivalent cwd forms", (left, right) => {
    expect(areEquivalentPaths(left, right)).toBe(true);
    expect(createPathEquivalenceMatcher(left)(right)).toBe(true);
  });

  test("keeps POSIX path casing significant", () => {
    expect(
      areEquivalentPaths("/Users/Administrator/GhostFactory", "/users/administrator/ghostfactory"),
    ).toBe(false);
  });

  test("checks POSIX root containment without prefix false positives", () => {
    expect(isPathInsideRoot("/opt/paseo", "/opt/paseo/node_modules/@getpaseo/server")).toBe(true);
    expect(isPathInsideRoot("/opt/paseo", "/opt/paseo-other")).toBe(false);
  });

  test("checks Windows root containment case-insensitively", () => {
    expect(
      isPathInsideRoot("C:\\Paseo\\node_modules", "c:/paseo/node_modules/@getpaseo/server"),
    ).toBe(true);
    expect(isPathInsideRoot("C:\\Paseo\\node_modules", "C:\\Paseo\\node_modules-other")).toBe(
      false,
    );
  });

  test("accepts filesystem roots as parents", () => {
    expect(isPathInsideRoot("/", "/")).toBe(true);
    expect(isPathInsideRoot("/", "/repo")).toBe(true);
    expect(isPathInsideRoot("/", "/repo/nested")).toBe(true);
    expect(isPathInsideRoot("C:\\", "C:\\")).toBe(true);
    expect(isPathInsideRoot("C:\\", "C:\\repo")).toBe(true);
    expect(isPathInsideRoot("C:\\", "c:/repo/nested")).toBe(true);
    expect(isPathInsideRoot("C:\\", "D:\\repo")).toBe(false);
  });

  test.each([
    { root: "/repo", candidate: "/repo/..notes.txt", inside: true },
    { root: "/repo", candidate: "/repo/..drafts/notes.md", inside: true },
    { root: "/repo", candidate: "/repo/...drafts/notes.md", inside: true },
    { root: "/repo", candidate: "/repo/docs/..notes.txt", inside: true },
    { root: "/repo", candidate: "/repo", inside: true },
    { root: "/repo", candidate: "/repo/../sibling/notes.md", inside: false },
    { root: "/repo", candidate: "/repo/..drafts/../../outside.txt", inside: false },
    { root: "/repo", candidate: "/repo-other/notes.md", inside: false },
    { root: "C:\\Repo", candidate: "c:/repo/..notes.txt", inside: true },
    { root: "C:\\Repo", candidate: "C:\\Repo\\..drafts\\notes.md", inside: true },
    { root: "C:\\Repo", candidate: "C:\\Repo\\...drafts\\notes.md", inside: true },
    { root: "C:\\Repo", candidate: "C:\\Repo\\..\\sibling\\notes.md", inside: false },
    { root: "C:\\Repo", candidate: "C:\\Repo-other\\notes.md", inside: false },
    { root: "C:\\Repo", candidate: "D:\\Repo\\..notes.txt", inside: false },
    {
      root: String.raw`\\server\share\repo`,
      candidate: String.raw`\\server\share\repo\..drafts\notes.md`,
      inside: true,
    },
    {
      root: String.raw`\\?\C:\Repo`,
      candidate: "C:\\Repo\\..notes.txt",
      inside: true,
    },
  ])("checks named path containment for $candidate", ({ root, candidate, inside }) => {
    expect(isPathInsideRoot(root, candidate)).toBe(inside);
  });

  test("preserves the casing of Windows relative suffixes", async () => {
    expect(getRealpathAwareRelativePath("C:\\Repo\\.git", "c:\\repo\\.git\\HEAD")).toBe("HEAD");
    expect(
      getRealpathAwareRelativePath("C:\\Repo\\.git", "c:\\repo\\.git\\refs\\heads\\FeatureCase"),
    ).toBe("refs\\heads\\FeatureCase");
    expect(
      await getRealpathAwareRelativePathAsync({
        root: "C:\\Repo\\.git",
        candidate: "c:\\repo\\.git\\refs\\heads\\FeatureCase",
      }),
    ).toBe("refs\\heads\\FeatureCase");
  });

  test.skipIf(process.platform === "win32")(
    "derives the contained suffix from a realpath-equivalent root",
    async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "paseo-path-"));
      try {
        const realRoot = join(tempDir, "real-root");
        const nestedPath = join(realRoot, "packages", "app");
        const aliasRoot = join(tempDir, "root-alias");
        const insideAlias = join(realRoot, "alias");
        const outsideTarget = join(tempDir, "outside-target");
        const escapeAlias = join(realRoot, "escape-alias");
        mkdirSync(nestedPath, { recursive: true });
        mkdirSync(outsideTarget, { recursive: true });
        symlinkSync(realRoot, aliasRoot, "dir");
        symlinkSync(nestedPath, insideAlias, "dir");
        symlinkSync(outsideTarget, escapeAlias, "dir");

        expect(getRealpathAwareRelativePath(aliasRoot, nestedPath)).toBe(join("packages", "app"));
        expect(getRealpathAwareRelativePath(aliasRoot, tempDir)).toBeNull();
        expect(
          await getRealpathAwareRelativePathAsync({ root: aliasRoot, candidate: nestedPath }),
        ).toBe(join("packages", "app"));
        expect(
          await getRealpathAwareRelativePathAsync({ root: realRoot, candidate: insideAlias }),
        ).toBe(join("packages", "app"));
        expect(
          await getRealpathAwareRelativePathAsync({ root: realRoot, candidate: escapeAlias }),
        ).toBeNull();
        expect(
          await getRealpathAwareRelativePathAsync({ root: aliasRoot, candidate: tempDir }),
        ).toBeNull();
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );
});

describe("indexed path containment", () => {
  test("preserves POSIX case and component boundaries for ancestor and exact checks", () => {
    const matcher = createPathContainmentMatcher({
      roots: ["/repo/Build/", "/repo/cache"],
      compareAsWindows: false,
    });
    expect(matcher.matches("/repo/Build/nested/file")).toBe(true);
    expect(matcher.matches("/repo/cache")).toBe(true);
    expect(matcher.matches("/repo/Build-sibling/file")).toBe(false);
    expect(matcher.matches("/repo/build/file")).toBe(false);
    expect(matcher.matches("/repo")).toBe(false);

    expect(matcher.matchesExact("/repo/Build")).toBe(true);
    expect(matcher.matchesExact("/repo/Build/")).toBe(true);
    expect(matcher.matchesExact("/repo/cache")).toBe(true);
    expect(matcher.matchesExact("/repo/Build/nested/file")).toBe(false);
    expect(matcher.matchesExact("/repo/build")).toBe(false);
  });

  test("normalizes Windows case, separators and extended namespaces", () => {
    const matcher = createPathContainmentMatcher({
      roots: ["C:/Repo/Build", String.raw`\\server\share\cache`],
      compareAsWindows: true,
    });
    expect(matcher.matches(String.raw`\\?\C:\REPO\build\file`)).toBe(true);
    expect(matcher.matches(String.raw`\\?\UNC\SERVER\SHARE\Cache\file`)).toBe(true);
    expect(matcher.matches("C:/Repo/Build-Sibling/file")).toBe(false);
    expect(matcher.matches(String.raw`\\server\share\cache-sibling\file`)).toBe(false);

    expect(matcher.matchesExact(String.raw`\\?\C:\REPO\build`)).toBe(true);
    expect(matcher.matchesExact(String.raw`\\?\UNC\SERVER\SHARE\Cache`)).toBe(true);
    expect(matcher.matchesExact(String.raw`\\?\C:\REPO\build\file`)).toBe(false);
  });

  test("handles filesystem roots and empty sets", () => {
    const posixRoot = createPathContainmentMatcher({ roots: ["/"], compareAsWindows: false });
    expect(posixRoot.matches("/repo/file")).toBe(true);
    expect(posixRoot.matchesExact("/")).toBe(true);
    expect(posixRoot.matchesExact("/repo")).toBe(false);

    const winRoot = createPathContainmentMatcher({ roots: ["C:/"], compareAsWindows: true });
    expect(winRoot.matches("c:/repo/file")).toBe(true);
    expect(winRoot.matchesExact("c:\\")).toBe(true);

    const empty = createPathContainmentMatcher({ roots: [], compareAsWindows: false });
    expect(empty.matches("/repo/file")).toBe(false);
    expect(empty.matchesExact("/repo/file")).toBe(false);
  });
});

describe("async path variant resolver", () => {
  test("uses the checkout lock identity for Windows paths", async () => {
    const path = "C:/Projects/Repo/missing";
    expect(await createAsyncPathVariantResolver().normalizeIdentity(path)).toBe(
      normalizePathForIdentity(path),
    );
  });

  test("short-circuits lexical matches without invoking realpath", async () => {
    let realpathCalls = 0;
    const resolver = createAsyncPathVariantResolver({
      resolveRealpath: async (value) => {
        realpathCalls += 1;
        return value;
      },
    });

    await expect(resolver.matches("/repo/project/", "/repo/project")).resolves.toBe(true);
    await expect(resolver.isInsideRoot("/repo", "/repo/packages/server")).resolves.toBe(true);
    expect(realpathCalls).toBe(0);
  });

  test("deduplicates realpath lookups across repeated path comparisons", async () => {
    const calls = new Map<string, number>();
    const resolver = createAsyncPathVariantResolver({
      resolveRealpath: async (value) => {
        calls.set(value, (calls.get(value) ?? 0) + 1);
        if (value === "/alias/root") return "/real/root";
        if (value === "/real/root/sub") return "/real/root/sub";
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      },
    });

    const results = await Promise.all([
      resolver.matches("/alias/root", "/real/root"),
      resolver.matches("/alias/root", "/missing/one"),
      resolver.isInsideRoot("/alias/root", "/real/root/sub"),
      resolver.isInsideRoot("/missing/two", "/real/root/sub"),
    ]);
    expect(results).toEqual([true, false, true, false]);
    await expect(resolver.matches("/alias/root", "/real/root")).resolves.toBe(true);

    expect(calls.get("/alias/root")).toBe(1);
    expect(calls.get("/real/root")).toBe(1);
    expect(calls.get("/real/root/sub")).toBe(1);
  });

  test.skipIf(process.platform === "win32")(
    "resolves symlinks asynchronously for matches, containment, and identity",
    async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "paseo-async-path-"));
      try {
        const realRoot = join(tempDir, "real-root");
        const nestedPath = join(realRoot, "packages", "app");
        const aliasRoot = join(tempDir, "root-alias");
        mkdirSync(nestedPath, { recursive: true });
        symlinkSync(realRoot, aliasRoot, "dir");

        const resolver = createAsyncPathVariantResolver();
        await expect(resolver.matches(aliasRoot, realRoot)).resolves.toBe(true);
        await expect(resolver.isInsideRoot(aliasRoot, nestedPath)).resolves.toBe(true);
        const missing = join(aliasRoot, "missing", "child");
        expect(await resolver.normalizeIdentity(missing)).toBe(
          normalizePathForIdentity(join(realRoot, "missing", "child")),
        );
        await expect(resolver.normalizeIdentity(aliasRoot)).resolves.toBe(
          await resolver.normalizeIdentity(realRoot),
        );
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "keeps the unresolved link name when symlinks form a loop",
    async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "paseo-async-eloop-"));
      try {
        const linkA = join(tempDir, "loop-a");
        const linkB = join(tempDir, "loop-b");
        symlinkSync(linkB, linkA, "dir");
        symlinkSync(linkA, linkB, "dir");

        const resolver = createAsyncPathVariantResolver();
        await expect(resolver.matches(linkA, linkB)).resolves.toBe(false);
        await expect(resolver.isInsideRoot(linkA, join(tempDir, "other"))).resolves.toBe(false);
        expect(await resolver.normalizeIdentity(linkA)).toBe(
          join(normalizePathForIdentity(tempDir), "loop-a"),
        );
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );
});

test.skipIf(process.platform !== "linux")(
  "matches a saved alias beyond the native symlink traversal limit",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "paseo-long-alias-"));
    try {
      let direct = root;
      let alias = root;
      for (let i = 0; i < 41; i++) {
        mkdirSync(join(direct, "dir"));
        symlinkSync("dir", join(direct, "link"));
        direct = join(direct, "dir");
        alias = join(alias, "link");
      }
      expect(normalizePathForIdentity(alias)).toBe(normalizePathForIdentity(direct));
      expect(await createAsyncPathVariantResolver().matches(alias, direct)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("does not mistake an I/O failure for a different checkout", async () => {
  const failure = Object.assign(new Error("I/O failure"), { code: "EIO" });
  const resolver = createAsyncPathVariantResolver({
    resolveRealpath: async () => {
      throw failure;
    },
  });
  await expect(resolver.matches("/alias", "/real")).rejects.toBe(failure);
});
