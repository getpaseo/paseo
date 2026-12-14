import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { createTempDirs, runPaseoCli, startTestDaemon } from "./helpers/test-daemon.ts";

const dirs = await createTempDirs();
const caller = join(dirs.workDir, "caller");
const source = join(dirs.workDir, "source.git");
const gitConfig = join(dirs.paseoHome, ".gitconfig");
const remote = "https://example.test/team/fixture.git";
await mkdir(caller);
execFileSync("git", ["init", "--bare", "--quiet", source]);
execFileSync("git", [
  "config",
  "--file",
  gitConfig,
  `url.${source.replaceAll("\\", "/")}.insteadOf`,
  remote,
]);
const ctx = await startTestDaemon({
  ...dirs,
  cwd: dirs.workDir,
  env: { GIT_CONFIG_GLOBAL: gitConfig },
});
try {
  for (const [args, parent] of [
    [[], caller],
    [["--host", ctx.wsUrl], dirs.workDir],
  ] as const) {
    const result = await runPaseoCli(
      ctx,
      ["clone", remote, "--dir", "./repos", "--json", ...args],
      { cwd: caller },
    );
    assert.equal(result.exitCode, 0, result.stderr);
    const checkout = JSON.parse(result.stdout).checkoutPath;
    assert.equal(await realpath(checkout), join(await realpath(parent), "repos", "fixture"));
    assert.equal(
      execFileSync("git", ["-C", checkout, "rev-parse", "--is-inside-work-tree"], {
        encoding: "utf8",
      }).trim(),
      "true",
    );
  }
} finally {
  await ctx.stop();
}
