import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { createTempDirSync } from "../../test-utils/temp-dir.js";
import { stampFile, withBracketedStamp } from "./file-stamp.js";
import { parseGitdirMarkerPayload } from "./git-dir-layout.js";
import { ownRetainedString } from "./own-retained-string.js";
import { bufferHasPackedRefWithPrefix } from "./packed-refs.js";
import { isSafeRefName, trimGitSpace } from "./ref-name.js";
import { createSystemConfigDiscovery } from "./system-config-discovery.js";

function makeFixedNow(value: number): () => number {
  return () => value;
}

function makeFileStampReader(filePath: string, now: () => number): () => Promise<string | null> {
  return async () => {
    const stamped = await stampFile(filePath, { now });
    return stamped.kind === "file" ? stamped.stamp : null;
  };
}

function makeRacyRewriteReader(filePath: string, prevTime: Date): () => Promise<string> {
  return async () => {
    writeFileSync(filePath, "safe = c\n");
    utimesSync(filePath, prevTime, prevTime);
    return "read-result";
  };
}

describe("git-metadata internal primitives", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = createTempDirSync("paseo-git-meta-primitives-");
  });

  it("detaches strings >= 13 chars while preserving lone surrogates and ASCII-only trimGitSpace", () => {
    const short = "refs/heads/a";
    expect(ownRetainedString(short)).toBe(short);

    const largeBacking = `${"x".repeat(65_536)}abcdef0123456789abcdef0123456789abcdef01`;
    const slice = largeBacking.slice(65_536);
    expect(ownRetainedString(slice)).toBe("abcdef0123456789abcdef0123456789abcdef01");

    const probe = "0123456789\ud800a\udfff\u0000\u6f22";
    expect(ownRetainedString(probe)).toBe(probe);

    expect(trimGitSpace("  \trefs/heads/nb\u00a0\r\n")).toBe("refs/heads/nb\u00a0");
  });

  it("parses first-line-only gitdir markers and blocks unsafe ref names", () => {
    expect(parseGitdirMarkerPayload("gitdir: ../.git/worktrees/a\nignored: line\n")).toBe(
      "../.git/worktrees/a",
    );
    expect(parseGitdirMarkerPayload("GITDIR:\t /abs/path \r\n")).toBe("/abs/path");
    expect(parseGitdirMarkerPayload("\ngitdir: /not-first-line\n")).toBeNull();
    expect(parseGitdirMarkerPayload("gitdir:   \r\n")).toBeNull();

    expect(isSafeRefName("refs/heads/main")).toBe(true);
    expect(isSafeRefName("refs/heads/feat/sub-1")).toBe(true);
    expect(isSafeRefName("")).toBe(false);
    expect(isSafeRefName("/refs/heads/main")).toBe(false);
    expect(isSafeRefName("refs/heads/main/")).toBe(false);
    expect(isSafeRefName("refs/heads/../secret")).toBe(false);
    expect(isSafeRefName("refs/heads/./main")).toBe(false);
    expect(isSafeRefName("refs/heads//main")).toBe(false);
    expect(isSafeRefName("refs\\heads\\main")).toBe(false);
    expect(isSafeRefName("C:refs/heads/main")).toBe(false);
    expect(isSafeRefName("refs/heads/a\0b")).toBe(false);
  });

  it("detects racy writes within 2s via SHA-256 hash, declines >64 KiB racy files, and rejects mid-flight edits via bracketed stamp", async () => {
    const smallFile = join(tempDir, "small.conf");
    writeFileSync(smallFile, "safe = a\n");
    const fixedNow = Date.now() + 100;
    const first = await stampFile(smallFile, { now: makeFixedNow(fixedNow) });
    expect(first.kind).toBe("file");

    // Rewrite same byte length with identical mtime inside the 2s racy window.
    const prevTime = new Date(fixedNow - 50);
    utimesSync(smallFile, prevTime, prevTime);
    const beforeSameMtime = await stampFile(smallFile, { now: makeFixedNow(fixedNow) });
    writeFileSync(smallFile, "safe = b\n");
    utimesSync(smallFile, prevTime, prevTime);
    const afterSameMtime = await stampFile(smallFile, { now: makeFixedNow(fixedNow) });
    if (beforeSameMtime.kind !== "file" || afterSameMtime.kind !== "file") {
      throw new Error(
        `Expected file stamps, got ${beforeSameMtime.kind} and ${afterSameMtime.kind}`,
      );
    }
    expect(afterSameMtime.stamp).not.toBe(beforeSameMtime.stamp);

    // >64 KiB file inside 2s racy window declines signing until aged out.
    const bigFile = join(tempDir, "big.conf");
    writeFileSync(bigFile, "a".repeat(70 * 1024));
    const racyBig = await stampFile(bigFile, { now: () => Date.now() });
    expect(racyBig.kind).toBe("unsignable");
    const agedBig = await stampFile(bigFile, { now: () => Date.now() + 5_000 });
    expect(agedBig.kind).toBe("file");

    // Bracketed stamp detects mid-flight edit and returns stableStamp = null.
    const bracketed = await withBracketedStamp(
      makeFileStampReader(smallFile, makeFixedNow(fixedNow)),
      makeRacyRewriteReader(smallFile, prevTime),
    );
    expect(bracketed.value).toBe("read-result");
    expect(bracketed.stableStamp).toBeNull();
  });

  it("scans packed-refs buffers for refs/replace/ entries while ignoring comments and peeled tags", () => {
    const oidA = "a".repeat(40);
    const oidB = "b".repeat(40);
    const clean = Buffer.from(
      [
        "# pack-refs with: peeled fully-peeled sorted refs/replace/comment",
        `${oidA} refs/heads/main`,
        `${oidB} refs/tags/v1`,
        `^${oidA}`,
        `${oidA} refs/heads/refs/replace/not-a-replace`,
        "",
      ].join("\r\n"),
      "utf8",
    );
    expect(bufferHasPackedRefWithPrefix(clean, "refs/replace/")).toBe(false);

    const withReplace = Buffer.from(
      [
        "# pack-refs with: peeled fully-peeled sorted",
        `${oidA} refs/heads/main`,
        `${oidB} refs/replace/${oidA}`,
        "",
      ].join("\r\n"),
      "utf8",
    );
    expect(bufferHasPackedRefWithPrefix(withReplace, "refs/replace/")).toBe(true);
  });

  it("discovers Windows Git system config paths from quoted PATH entries containing semicolons", async () => {
    const gitRoot = join(tempDir, "git;tools");
    const cmdDir = join(gitRoot, "cmd");
    mkdirSync(cmdDir, { recursive: true });
    writeFileSync(join(cmdDir, "git.exe"), "");

    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", writable: true });
    try {
      const discovery = createSystemConfigDiscovery({ now: () => 0 });
      const paths = await discovery.resolveSystemConfigPaths({
        PATH: ` "${cmdDir}" ; "unclosed;${tempDir}`,
      });
      expect(paths).toContain(join(gitRoot, "etc", "gitconfig"));
      expect(paths).toContain(join(gitRoot, "mingw64", "etc", "gitconfig"));
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform, writable: true });
    }
  });
});
