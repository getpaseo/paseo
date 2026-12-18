import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";

const execFileAsync = promisify(execFile);

test("paseo://app persists V8 bytecode cache and invalidates stale bundles across upgrades", async () => {
  const scriptPath = path.resolve(__dirname, "app-scheme-code-cache.e2e.mjs");
  const { stdout } = await execFileAsync(process.execPath, [scriptPath], {
    env: process.env,
  });
  expect(stdout).toContain("Verified paseo://app V8 bytecode caching and bundle invalidation");
});
