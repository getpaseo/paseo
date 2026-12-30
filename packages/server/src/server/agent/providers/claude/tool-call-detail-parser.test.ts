import { describe, expect, test } from "vitest";

import { deriveClaudeToolDetail } from "./tool-call-detail-parser.js";

function deriveRecordingInputReads({
  name,
  input,
  output,
}: {
  name: string;
  input: object;
  output: unknown;
}): string[] {
  const reads: string[] = [];
  const recorded = new Proxy(input, {
    get(target, key, receiver) {
      reads.push(String(key));
      return Reflect.get(target, key, receiver);
    },
  });
  deriveClaudeToolDetail({ name, input: recorded, output, toolUseResult: undefined });
  return reads;
}

describe("deriveClaudeToolDetail", () => {
  test("falls back to an unknown detail for a tool no branch handles", () => {
    expect(
      deriveClaudeToolDetail({
        name: "mcp__docs__search",
        input: { query: "zod" },
        output: { hits: 3 },
        toolUseResult: undefined,
      }),
    ).toEqual({ type: "unknown", input: { query: "zod" }, output: { hits: 3 } });
  });

  // Reloading a long session derives a detail for every tool call in the transcript. A tool no
  // branch handles must not run any branch: trying each in turn made it 40 to 100 times as slow as a
  // shell call. A branch that runs reads the input, so the reads show whether one did.
  test.each([
    ["with a result", { hits: 3 }],
    ["still awaiting its result", null],
  ])("tries no known tool's schema on an MCP tool %s", (_label, output) => {
    expect(
      deriveRecordingInputReads({ name: "mcp__docs__search", input: { query: "zod" }, output }),
    ).toEqual([]);
  });

  test("reads the input of a tool a branch handles", () => {
    expect(
      deriveRecordingInputReads({ name: "Bash", input: { command: "ls" }, output: null }),
    ).toContain("command");
  });
});
