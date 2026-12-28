import type { ParsedDiffFile } from "@getpaseo/protocol/messages";
import type { TextMeasurer } from "../types";

/** Eight points for every character. */
export const monospace: TextMeasurer = { measure: (text) => text.length * 8 };

/** An added file with this many lines, and no hunk header. */
export function createTestDiffFileWithLines(
  path: string,
  lines: number,
  content = "const answer = 42;",
): ParsedDiffFile {
  return {
    path,
    isNew: true,
    isDeleted: false,
    additions: lines,
    deletions: 0,
    hunks: [
      {
        oldStart: 1,
        oldCount: 0,
        newStart: 1,
        newCount: lines,
        lines: Array.from({ length: lines }, () => ({ type: "add" as const, content })),
      },
    ],
  };
}
