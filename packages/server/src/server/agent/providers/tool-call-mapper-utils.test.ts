import { describe, expect, it } from "vitest";

import { extractCodexShellOutput, stripReadLineNumberGutter } from "./tool-call-mapper-utils.js";

describe("extractCodexShellOutput", () => {
  it("returns undefined for undefined or empty input", () => {
    expect(extractCodexShellOutput(undefined)).toBeUndefined();
    expect(extractCodexShellOutput("")).toBeUndefined();
  });

  it("returns non-matching plain shell output unchanged (preserving CRLF)", () => {
    const plain = "hello world\r\nsecond line\r\n";
    expect(extractCodexShellOutput(plain)).toBe(plain);
    expect(extractCodexShellOutput("single line output")).toBe("single line output");
  });

  it("returns input unchanged when chunk id header is missing wall time or exit code", () => {
    const missingExit = "Chunk ID: abc123\nWall time: 0.2s\nOutput:\nhello";
    expect(extractCodexShellOutput(missingExit)).toBe(missingExit);

    const missingWall = "Chunk ID: abc123\nProcess exited with code 0\nOutput:\nhello";
    expect(extractCodexShellOutput(missingWall)).toBe(missingWall);

    const singleLineChunk = "Chunk ID: abc123";
    expect(extractCodexShellOutput(singleLineChunk)).toBe(singleLineChunk);
  });

  it("extracts body after Output: marker from Codex shell envelope", () => {
    const input = [
      "Chunk ID: 42ab",
      "Wall time: 0.12 seconds",
      "Process exited with code 0",
      "Original token count: 120",
      "Output:",
      "line 1",
      "line 2",
    ].join("\n");

    expect(extractCodexShellOutput(input)).toBe("line 1\nline 2");
  });

  it("handles CRLF line endings and leading/trailing whitespace in headers and Output: marker", () => {
    const input = [
      "  CHUNK ID: 99ff",
      "  Wall Time: 1.5s",
      "  Process Exited With Code 1",
      "  Output:   ",
      "err line 1",
      "err line 2",
      "",
    ].join("\r\n");

    expect(extractCodexShellOutput(input)).toBe("err line 1\nerr line 2\n");
  });

  it("extracts body when there is no Output: marker by skipping envelope header lines", () => {
    const input = [
      "Chunk ID: 42ab",
      "Wall time: 0.12 seconds",
      "Process exited with code 0",
      "Original token count: 120",
      "direct body line 1",
      "direct body line 2",
    ].join("\r\n");

    expect(extractCodexShellOutput(input)).toBe("direct body line 1\ndirect body line 2");
  });

  it("ignores inline Output: text and finds a standalone Output: line later", () => {
    const input = [
      "Chunk ID: 42ab",
      "Wall time: 0.12 seconds",
      "Process exited with code 0",
      "note: Output: not a marker",
      "Output:",
      "real output",
    ].join("\n");

    expect(extractCodexShellOutput(input)).toBe("real output");
  });

  it("handles empty body and trailing newline edge cases", () => {
    expect(
      extractCodexShellOutput("Chunk ID: 1\nWall time: 0.1s\nProcess exited with code 0\nOutput:"),
    ).toBeUndefined();
    expect(
      extractCodexShellOutput(
        "Chunk ID: 1\nWall time: 0.1s\nProcess exited with code 0\nOutput:\n",
      ),
    ).toBeUndefined();
    expect(
      extractCodexShellOutput(
        "Chunk ID: 1\nWall time: 0.1s\nProcess exited with code 0\nOutput:\n\n",
      ),
    ).toBe("\n");
    expect(
      extractCodexShellOutput("Chunk ID: 1\nWall time: 0.1s\nProcess exited with code 0"),
    ).toBeUndefined();
    expect(
      extractCodexShellOutput("Chunk ID: 1\nWall time: 0.1s\nProcess exited with code 0\n"),
    ).toBeUndefined();
    expect(
      extractCodexShellOutput("Chunk ID: 1\nWall time: 0.1s\nProcess exited with code 0\n\n"),
    ).toBe("\n");
  });
});

describe("stripReadLineNumberGutter edge cases", () => {
  it("normalizes CRLF line endings in guttered output and preserves trailing newlines", () => {
    const input = "  1\tconst a = 1;\r\n  2\tconst b = 2;\r\n";
    expect(stripReadLineNumberGutter(input)).toEqual({
      content: "const a = 1;\nconst b = 2;\n",
      startLine: 1,
    });
  });

  it("preserves leading and interior empty lines", () => {
    const input = "\n\n10\tfirst\n\n11\tsecond\n";
    expect(stripReadLineNumberGutter(input)).toEqual({
      content: "\n\nfirst\n\nsecond\n",
      startLine: 10,
    });
  });

  it("returns undefined for whitespace-only or newline-only content", () => {
    expect(stripReadLineNumberGutter("\n\n\r\n")).toBeUndefined();
    expect(stripReadLineNumberGutter("   \n  \t  ")).toBeUndefined();
  });

  it("rejects non-monotonic or gapped line numbers", () => {
    expect(stripReadLineNumberGutter("1\ta\n2\tb\n2\tc")).toBeUndefined();
    expect(stripReadLineNumberGutter("3\ta\n2\tb")).toBeUndefined();
    expect(stripReadLineNumberGutter("1\ta\n3\tb")).toBeUndefined();
  });

  it("rejects partial guttered content when fewer than half of non-empty lines match", () => {
    const input = ["1\tfirst", "plain 1", "plain 2"].join("\n");
    expect(stripReadLineNumberGutter(input)).toBeUndefined();
  });

  it("accepts partial guttered content when at least half of non-empty lines match sequentially", () => {
    const input = ["1\tfirst", "2\tsecond", "plain 1", "plain 2"].join("\n");
    expect(stripReadLineNumberGutter(input)).toEqual({
      content: "first\nsecond\nplain 1\nplain 2",
      startLine: 1,
    });
  });

  it("rejects non-guttered outputs that start with digits without a tab", () => {
    expect(
      stripReadLineNumberGutter("2026-12-13 INFO started\n2026-12-13 INFO ok"),
    ).toBeUndefined();
    expect(stripReadLineNumberGutter("1: const a = 1;\n2: const b = 2;")).toBeUndefined();
    expect(stripReadLineNumberGutter("1 | const a = 1;\n2 | const b = 2;")).toBeUndefined();
  });

  it("handles lone carriage returns inside a line identically to regex dot semantics", () => {
    expect(stripReadLineNumberGutter("1\tfoo\rbar\n2\tbaz")).toBeUndefined();
    expect(stripReadLineNumberGutter("1\tfoo\n2\tbar\r\n3\tbaz")).toEqual({
      content: "foo\nbar\nbaz",
      startLine: 1,
    });
  });
});
