import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { describe, expect, test } from "vitest";

import {
  areEquivalentPaths,
  createPathContainmentMatcher,
  createPathEquivalenceMatcher,
  createPathIdentityNormalizer,
  createPathIdentityResolver,
  getRealpathAwareRelativePath,
  getRealpathAwareRelativePathAsync,
  isPathInsideRoot,
  pathComparisonKey,
  type SyncRealpath,
} from "./path.js";

describe("path equivalence", () => {
  test.each([
    ["C:/Users/Administrator/GhostFactory", "C:\\Users\\Administrator\\GhostFactory"],
    ["d:\\Projects\\paseo", "D:\\Projects\\paseo"],
    ["C:\\Users\\Administrator\\GhostFactory\\", "C:\\Users\\Administrator\\GhostFactory"],
    [String.raw`\\?\C:\Users\Administrator\GhostFactory`, "C:\\Users\\Administrator\\GhostFactory"],
    [String.raw`\\?\UNC\server\share\GhostFactory`, String.raw`\\server\share\GhostFactory`],
    [String.raw`\\SERVER\SHARE\ghostfactory/`, String.raw`\\server/share/GhostFactory`],
    ["/Users/Administrator/GhostFactory/", "/Users/Administrator/./GhostFactory"],
    ["/Users/Administrator/sub/../GhostFactory", "/Users/Administrator/GhostFactory"],
    ["/", "///"],
    ["C:\\", "c:/"],
  ])("matches equivalent cwd forms via areEquivalentPaths and pathComparisonKey", (left, right) => {
    expect(areEquivalentPaths(left, right)).toBe(true);
    expect(createPathEquivalenceMatcher(left)(right)).toBe(true);
    expect(pathComparisonKey(left)).toBe(pathComparisonKey(right));
  });

  test("keeps POSIX path casing significant", () => {
    expect(
      areEquivalentPaths("/Users/Administrator/GhostFactory", "/users/administrator/ghostfactory"),
    ).toBe(false);
    expect(pathComparisonKey("/Users/Administrator/GhostFactory")).not.toBe(
      pathComparisonKey("/users/administrator/ghostfactory"),
    );
  });

  test("matches areEquivalentPaths for all resolved POSIX and Windows path spellings", () => {
    const posixPaths = [
      "/a/Repo",
      "/a/repo",
      "/a/Repo/",
      "/a/./Repo",
      "/a//Repo",
      "/a/x/../Repo",
      "/",
      "//a/Repo",
      "/srv/share/Repo",
    ].map((value) => posix.resolve(value));
    for (const left of posixPaths) {
      for (const right of posixPaths) {
        expect(pathComparisonKey(left) === pathComparisonKey(right)).toBe(
          areEquivalentPaths(left, right),
        );
      }
    }

    const windowsPaths = [
      "C:\\U\\Repo",
      "c:/u/repo/",
      String.raw`\\?\C:\U\Repo`,
      String.raw`\\srv\share\Repo`,
      "//srv/share/Repo",
      String.raw`\\?\UNC\srv\share\repo`,
      String.raw`\\srv/share/repo`,
    ].map((value) => win32.resolve(value));
    for (const left of windowsPaths) {
      for (const right of windowsPaths) {
        expect(pathComparisonKey(left) === pathComparisonKey(right)).toBe(
          areEquivalentPaths(left, right),
        );
      }
    }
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

describe.each([
  [
    "createPathIdentityNormalizer",
    (value: string, realpath: SyncRealpath) => createPathIdentityNormalizer(realpath)(value),
  ],
  [
    "createPathIdentityResolver",
    (value: string, realpath: SyncRealpath) => createPathIdentityResolver(realpath)(value),
  ],
])("%s realpath lookups", (_entryPoint, identify) => {
  function recordingRealpath(native: (path: string) => string) {
    const javascriptLookups: string[] = [];
    const realpath = Object.assign(
      (path: string) => {
        javascriptLookups.push(path);
        return "/javascript";
      },
      { native },
    );
    return { realpath, javascriptLookups };
  }

  test("skips the JavaScript resolver when the native one succeeds", () => {
    const { realpath, javascriptLookups } = recordingRealpath(() => "/native");

    expect(identify(tmpdir(), realpath)).toBe("/native");
    expect(javascriptLookups).toEqual([]);
  });

  test("falls back to the JavaScript resolver when the native one fails", () => {
    const { realpath } = recordingRealpath(() => {
      throw Object.assign(new Error("unresolvable"), { code: "ENOENT" });
    });

    expect(identify(tmpdir(), realpath)).toBe("/javascript");
  });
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
