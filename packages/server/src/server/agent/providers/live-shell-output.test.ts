import { describe, expect, test } from "vitest";
import { sliceLiveShellOutputTail } from "./live-shell-output.js";

describe("sliceLiveShellOutputTail", () => {
  test("returns output unchanged when within maxBytes", () => {
    expect(sliceLiveShellOutputTail("hello\nworld\n", 1024)).toBe("hello\nworld\n");
  });

  test("returns empty string for empty output or non-positive limit", () => {
    expect(sliceLiveShellOutputTail("", 16)).toBe("");
    expect(sliceLiveShellOutputTail("abc", 0)).toBe("");
  });

  test("slices trailing bytes on a clean UTF-8 character boundary", () => {
    // "😀" is 4 bytes in UTF-8, "ab" is 2 bytes -> total 6 bytes; limit 3 drops partial emoji bytes.
    expect(sliceLiveShellOutputTail("😀ab", 3)).toBe("ab");
    expect(sliceLiveShellOutputTail("你好世界", 6)).toBe("世界");
  });
});
