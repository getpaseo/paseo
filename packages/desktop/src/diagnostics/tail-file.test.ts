import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tailFile } from "./tail-file";

function referenceTailFile(filePath: string, lines = 50): string {
  return readFileSync(filePath, "utf-8").split("\n").filter(Boolean).slice(-lines).join("\n");
}

let testDir = "";

describe("tailFile", () => {
  beforeEach(() => {
    testDir = mkdtempSync(path.join(tmpdir(), "paseo-tail-file-"));
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it("returns the requested tail lines", () => {
    const filePath = path.join(testDir, "main.log");
    writeFileSync(filePath, "one\ntwo\nthree\n");

    expect(tailFile(filePath, 2)).toBe("two\nthree");
  });

  it("handles empty files and newline-only files", () => {
    const emptyPath = path.join(testDir, "empty.log");
    writeFileSync(emptyPath, "");
    expect(tailFile(emptyPath, 10)).toBe("");

    const newlinesPath = path.join(testDir, "newlines.log");
    writeFileSync(newlinesPath, "\n\n\n\n");
    expect(tailFile(newlinesPath, 2)).toBe("");
  });

  it("handles files without a trailing newline and files with fewer lines than requested", () => {
    const filePath = path.join(testDir, "no-trailing.log");
    writeFileSync(filePath, "alpha\nbeta\ngamma");

    expect(tailFile(filePath, 2)).toBe("beta\ngamma");
    expect(tailFile(filePath, 50)).toBe("alpha\nbeta\ngamma");
  });

  it("matches baseline semantics for blank lines and CRLF endings", () => {
    const filePath = path.join(testDir, "crlf.log");
    writeFileSync(filePath, "one\r\n\r\ntwo\n\n\nthree\r\n\n");

    for (const lines of [1, 2, 3, 4, 10]) {
      expect(tailFile(filePath, lines)).toBe(referenceTailFile(filePath, lines));
    }
  });

  it("matches baseline semantics for lines <= 0", () => {
    const filePath = path.join(testDir, "non-positive.log");
    writeFileSync(filePath, "one\ntwo\nthree\n");

    expect(tailFile(filePath, 0)).toBe(referenceTailFile(filePath, 0));
    expect(tailFile(filePath, -1)).toBe(referenceTailFile(filePath, -1));
  });

  it("reads files larger than 16 KB across single and multiple chunks", () => {
    const filePath = path.join(testDir, "large.log");
    const logLines = Array.from({ length: 1_500 }, (_, index) => {
      return `2026-12-13T00:00:${String(index % 60).padStart(2, "0")}Z [info] line=${index} payload=${"x".repeat(60)}`;
    });
    writeFileSync(filePath, `${logLines.join("\n")}\n`);

    // Fits inside a single 16 KB chunk
    expect(tailFile(filePath, 50)).toBe(referenceTailFile(filePath, 50));
    // Spans multiple 16 KB chunks
    expect(tailFile(filePath, 400)).toBe(referenceTailFile(filePath, 400));
    // More lines than exist in the file
    expect(tailFile(filePath, 5_000)).toBe(referenceTailFile(filePath, 5_000));
  });

  it("handles chunk boundaries landing on newlines and inside multi-byte UTF-8 sequences", () => {
    const filePath = path.join(testDir, "utf8-boundary.log");
    // Place 4-byte emoji ("🚀" = F0 9F 9A 80) and 3-byte CJK ("漢" = E6 BC A2) right across
    // 16 KB boundaries from EOF so naive per-chunk decoding would corrupt them into U+FFFD.
    const prefix = `${"a".repeat(20_000)}\n`;
    const middleLine = `mid-${"🚀".repeat(500)}-${"漢".repeat(500)}-${"é".repeat(500)}`;
    const tailPadding = "b".repeat(16 * 1024 - 2);
    writeFileSync(filePath, `${prefix}keep-1\n${middleLine}\n🚀${tailPadding}\n`);

    for (const lines of [1, 2, 3, 4]) {
      const actual = tailFile(filePath, lines);
      expect(actual).toBe(referenceTailFile(filePath, lines));
      expect(actual).not.toContain("\uFFFD");
    }
  });

  it("handles a newline landing exactly at a 16 KB chunk boundary", () => {
    const filePath = path.join(testDir, "exact-boundary.log");
    const lastLine = "z".repeat(16 * 1024);
    writeFileSync(filePath, `first\nsecond\n${lastLine}`);

    expect(tailFile(filePath, 1)).toBe(lastLine);
    expect(tailFile(filePath, 2)).toBe(`second\n${lastLine}`);
  });

  it("skips >16 KB runs of blank lines while collecting non-empty lines", () => {
    const filePath = path.join(testDir, "blank-gap.log");
    writeFileSync(filePath, `older\nkeep-a\n${"\n".repeat(20_000)}keep-b\n\n\n`);

    expect(tailFile(filePath, 2)).toBe("keep-a\nkeep-b");
  });

  it("keeps missing files empty", () => {
    expect(tailFile(path.join(testDir, "missing.log"), 2)).toBe("");
    expect(tailFile(path.join(testDir, "missing.log"), 2, { throwOnReadError: true })).toBe("");
  });

  it("can propagate read failures", () => {
    expect(() => tailFile(testDir, 2, { throwOnReadError: true })).toThrow();
    expect(tailFile(testDir, 2)).toBe("");
  });
});
