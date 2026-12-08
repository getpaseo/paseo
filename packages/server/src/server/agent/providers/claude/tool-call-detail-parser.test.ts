import { describe, expect, test } from "vitest";

import { deriveClaudeToolDetail } from "./tool-call-detail-parser.js";

const CALLS_PER_ROUND = 2_000;
const ROUNDS = 3;

function fastestRoundMs(name: string, input: unknown, output: unknown): number {
  let fastest = Infinity;
  for (let round = 0; round < ROUNDS; round++) {
    const start = performance.now();
    for (let call = 0; call < CALLS_PER_ROUND; call++) {
      deriveClaudeToolDetail({ name, input, output, toolUseResult: undefined });
    }
    fastest = Math.min(fastest, performance.now() - start);
  }
  return fastest;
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
  // branch handles must not cost much more than a plain shell call. With a union that tries every
  // branch in turn it costs 40 to 100 times as much; picking the branch by name costs 1 to 8 times.
  test.each([
    ["an MCP tool with a result", "mcp__docs__search", { query: "zod" }, { hits: 3 }],
    ["an MCP tool still awaiting its result", "mcp__docs__search", { query: "zod" }, null],
  ])("derives %s about as fast as a shell call", (_label, name, input, output) => {
    const shell = fastestRoundMs("Bash", { command: "ls" }, { output: "a", exitCode: 0 });

    const other = fastestRoundMs(name, input, output);

    expect(other / shell).toBeLessThan(20);
  });
});
