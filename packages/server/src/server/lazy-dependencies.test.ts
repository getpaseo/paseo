import { execFile } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { beforeAll, describe, expect, test } from "vitest";

import type {
  DeferredDependency,
  LazyDependencyReport,
} from "./test-utils/lazy-dependencies/report.js";

const fixture = (name: string) =>
  fileURLToPath(new URL(`./test-utils/lazy-dependencies/${name}`, import.meta.url));

// Module loading is per process, so only a fresh process can show what a boot loads.
async function probeLazyDependencies(): Promise<LazyDependencyReport> {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      "--import",
      pathToFileURL(fixture("record-module-urls.mjs")).href,
      "--import",
      "tsx",
      fixture("probe.ts"),
    ],
    { timeout: 90_000 },
  );
  return JSON.parse(stdout.trim().split("\n").at(-1)!) as LazyDependencyReport;
}

describe("daemon heavy dependencies", () => {
  let report: LazyDependencyReport;

  beforeAll(async () => {
    report = await probeLazyDependencies();
  }, 120_000);

  test("are not loaded by booting the daemon, even with OpenAI speech configured", () => {
    expect(report.atBoot).toEqual([]);
  });

  test.each<[string, DeferredDependency[], unknown]>([
    ["claude", ["@anthropic-ai/claude-agent-sdk"], { command: true, models: ["fake-model"] }],
    ["openai speech", ["openai"], 4],
    ["pairing QR", ["pngjs", "qrcode"], true],
    ["structured response", ["ajv"], { title: "done" }],
    ["OpenCode structured output", [], true],
    ["timeline search", ["markdown-it"], [2]],
    ["OMP form", ["parse5"], ["answer"]],
    [
      "MCP client",
      ["@modelcontextprotocol/sdk/dist/esm/client"],
      [{ type: "text", text: "ECHO:hi" }],
    ],
    [
      "MCP server",
      ["@modelcontextprotocol/node", "@modelcontextprotocol/server"],
      { status: 200, initialized: true },
    ],
  ])("load on the first use of %s, when two arrive at once", (name, loaded, result) => {
    expect(report.firstUses[name]).toEqual({ loaded, results: [result, result] });
  });
});
