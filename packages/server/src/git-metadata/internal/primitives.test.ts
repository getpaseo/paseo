import { mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stampFile, withBracketedStamp } from "./file-stamp.js";
import { parseGitdirMarkerPayload } from "./git-dir-layout.js";
import { ownRetainedString } from "./own-retained-string.js";
import { bufferHasPackedRefWithPrefix, scanPackedRefsBufferForRef } from "./packed-refs.js";
import { isSafeRefName, trimGitSpace } from "./ref-name.js";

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
    tempDir = realpathSync.native(mkdtempSync(join(tmpdir(), "paseo-git-meta-primitives-")));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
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

  it("scans packed-refs buffers backward with exact last-match-wins and edge-case parity", () => {
    const oidA = "a".repeat(40);
    const oidB = "b".repeat(40);
    const oidUpper = "C".repeat(40);
    const buf = Buffer.from(
      [
        `  ${oidA} refs/heads/first-indented`,
        `# ${oidA} refs/heads/commented`,
        `${oidA} refs/heads/dup`,
        `^${oidB}`,
        `${oidUpper} refs/heads/dup  `,
        `${oidA} refs/heads/dup-suffix`,
        `not-an-oid refs/heads/bad`,
        `${oidA} refs/heads/bad-then-good`,
        `not-an-oid refs/heads/bad-then-good`,
        `${oidB} refs/heads/good-then-bad`,
        `not-an-oid refs/heads/good-then-bad`,
        `${oidA} refs/heads/nb\u00a0`,
        `${oidB} refs/heads/no-eol`,
      ].join("\r\n"),
      "utf8",
    );

    expect(scanPackedRefsBufferForRef(buf, "refs/heads/first-indented")).toEqual({
      kind: "oid",
      oid: oidA,
    });
    expect(scanPackedRefsBufferForRef(buf, "refs/heads/commented")).toEqual({ kind: "missing" });
    expect(scanPackedRefsBufferForRef(buf, "refs/heads/dup")).toEqual({
      kind: "oid",
      oid: "c".repeat(40),
    });
    expect(scanPackedRefsBufferForRef(buf, "refs/heads/dup-suffix")).toEqual({
      kind: "oid",
      oid: oidA,
    });
    expect(scanPackedRefsBufferForRef(buf, "refs/heads/bad")).toEqual({ kind: "invalid_format" });
    expect(scanPackedRefsBufferForRef(buf, "refs/heads/bad-then-good")).toEqual({
      kind: "invalid_format",
    });
    expect(scanPackedRefsBufferForRef(buf, "refs/heads/good-then-bad")).toEqual({
      kind: "invalid_format",
    });
    expect(scanPackedRefsBufferForRef(buf, "refs/heads/nb\u00a0")).toEqual({
      kind: "oid",
      oid: oidA,
    });
    expect(scanPackedRefsBufferForRef(buf, "refs/heads/nb")).toEqual({ kind: "missing" });
    expect(scanPackedRefsBufferForRef(buf, "refs/heads/no-eol")).toEqual({
      kind: "oid",
      oid: oidB,
    });
    expect(scanPackedRefsBufferForRef(buf, "refs/heads/missing")).toEqual({ kind: "missing" });
    expect(bufferHasPackedRefWithPrefix(buf, "refs/heads/commented")).toBe(false);
    expect(bufferHasPackedRefWithPrefix(buf, "refs/heads/no-eol")).toBe(true);
  });
});
