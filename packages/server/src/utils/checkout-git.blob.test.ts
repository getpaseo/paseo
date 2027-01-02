import assert from "node:assert/strict";
import { describe, expect, test, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getGitBlob } from "./checkout-git.js";

type GitBlobResult = Awaited<ReturnType<typeof getGitBlob>>;

function assertBlobStatus<S extends GitBlobResult["status"]>(
  result: GitBlobResult,
  expected: S,
): asserts result is Extract<GitBlobResult, { status: S }> {
  assert.strictEqual(result.status, expected);
}

describe("getGitBlob", () => {
  let repoDir: string;

  beforeAll(() => {
    repoDir = mkdtempSync(join(tmpdir(), "paseo-git-blob-test-"));
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });

    // Create a dummy png file and a nested image inside a subdirectory
    writeFileSync(
      join(repoDir, "test.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    mkdirSync(join(repoDir, "subdir"), { recursive: true });
    writeFileSync(
      join(repoDir, "subdir", "nested.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]),
    );
    execFileSync("git", ["add", "test.png", "subdir/nested.png"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "add test image"], { cwd: repoDir });
  });

  afterAll(() => {
    rmSync(repoDir, { recursive: true, force: true });
  });

  test("reads valid image blob by commit ref and path", async () => {
    const result = await getGitBlob({
      cwd: repoDir,
      ref: "HEAD",
      path: "test.png",
    });

    assertBlobStatus(result, "ok");
    expect(result.mimeType).toBe("image/png");
    expect(result.size).toBe(8);
    expect(Buffer.from(result.base64Data, "base64")).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
  });

  test("returns missing for nonexistent file", async () => {
    const result = await getGitBlob({
      cwd: repoDir,
      ref: "HEAD",
      path: "nonexistent.png",
    });

    expect(result.status).toBe("missing");
  });

  test("returns too_large when blob exceeds maxBytes", async () => {
    const result = await getGitBlob({
      cwd: repoDir,
      ref: "HEAD",
      path: "test.png",
      maxBytes: 4, // size is 8
    });

    assertBlobStatus(result, "too_large");
    expect(result.size).toBe(8);
  });

  test("resolves repo-relative paths from a subdirectory cwd and rejects trees", async () => {
    const nested = await getGitBlob({
      cwd: join(repoDir, "subdir"),
      ref: "HEAD",
      path: "subdir/nested.png",
    });

    assertBlobStatus(nested, "ok");
    expect(nested.size).toBe(6);
    expect(Buffer.from(nested.base64Data, "base64")).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]),
    );

    const tree = await getGitBlob({
      cwd: repoDir,
      ref: "HEAD",
      path: "subdir",
    });
    expect(tree.status).toBe("missing");
  });

  test("preserves literal filenames containing newlines or carriage returns", async () => {
    const nlName = "line\nbreak.png";
    const crName = "carriage\rreturn.png";
    const gitOutput = (args: string[], input?: Buffer | string): string =>
      execFileSync("git", args, { cwd: repoDir, input }).toString("utf8").trim();

    // Write Git tree/commit objects directly because Windows rejects control chars on disk.
    const nlBlob = gitOutput(
      ["hash-object", "-w", "--stdin"],
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0a]),
    );
    const crBlob = gitOutput(
      ["hash-object", "-w", "--stdin"],
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d]),
    );
    const tree = gitOutput(
      ["mktree", "-z"],
      `100644 blob ${nlBlob}\t${nlName}\u0000100644 blob ${crBlob}\t${crName}\u0000`,
    );
    const sha = gitOutput([
      "-c",
      "commit.gpgsign=false",
      "commit-tree",
      tree,
      "-p",
      "HEAD",
      "-m",
      "add control-char image filenames",
    ]);

    const nlResult = await getGitBlob({ cwd: repoDir, ref: sha, path: nlName });
    assertBlobStatus(nlResult, "ok");
    expect(nlResult.size).toBe(5);
    expect(Buffer.from(nlResult.base64Data, "base64")).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0a]),
    );

    const crResult = await getGitBlob({ cwd: repoDir, ref: sha, path: crName });
    assertBlobStatus(crResult, "ok");
    expect(crResult.size).toBe(5);
    expect(Buffer.from(crResult.base64Data, "base64")).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d]),
    );
  });
});
