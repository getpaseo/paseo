import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

import { runGitCommand } from "./run-git-command.js";

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const repo = mkdtempSync(path.join(tmpdir(), "paseo-git-process-tree-"));
  tempDirs.push(repo);
  return repo;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function startHelper({
  repo,
  maxOutputBytes,
  timeout,
}: {
  repo: string;
  maxOutputBytes: number;
  timeout: number;
}) {
  const marker = path.join(repo, "marker");
  const ready = path.join(repo, "ready");
  const gate = path.join(repo, "gate");
  const script = path.join(repo, "helper.sh");
  writeFileSync(
    script,
    `#!/bin/sh
(while [ ! -f "${gate}" ]; do sleep 0.05; done; touch "${marker}") >/dev/null 2>&1 &
touch "${ready}"
printf 'too much output'
exec sleep 10
`,
  );
  const command = runGitCommand(["-c", `alias.paseo-helper=!sh '${script}'`, "paseo-helper"], {
    cwd: repo,
    timeout,
    maxOutputBytes,
  });
  return { command, marker, ready, gate };
}

async function expectHelperStopped(helper: ReturnType<typeof startHelper>) {
  expect(existsSync(helper.ready)).toBe(true);
  writeFileSync(helper.gate, "");
  await new Promise((resolve) => setTimeout(resolve, 1200));
  expect(existsSync(helper.marker)).toBe(false);
}

describe.skipIf(process.platform === "win32")("runGitCommand POSIX process tree", () => {
  it("stops a helper before rejecting on timeout", async () => {
    const helper = startHelper({ repo: makeTempRepo(), maxOutputBytes: 1000, timeout: 2000 });
    await expect(helper.command).rejects.toThrow("timed out");
    await expectHelperStopped(helper);
  }, 10000);

  it("stops a helper before returning truncated output", async () => {
    const helper = startHelper({ repo: makeTempRepo(), maxOutputBytes: 1, timeout: 5000 });
    await expect(helper.command).resolves.toMatchObject({ truncated: true });
    await expectHelperStopped(helper);
  }, 10000);

  it("terminates Git without process listing tools on PATH", async () => {
    const repo = makeTempRepo();
    const bin = path.join(repo, "bin");
    mkdirSync(bin);
    symlinkSync(execFileSync("which", ["git"], { encoding: "utf8" }).trim(), path.join(bin, "git"));
    const runner = new URL("./run-git-command.ts", import.meta.url).href;
    const script = path.join(repo, "check.mts");
    writeFileSync(
      script,
      `import { runGitCommand } from ${JSON.stringify(runner)};
    await runGitCommand(["-c", "alias.stall=!exec /bin/sleep 10", "stall"], { cwd: ${JSON.stringify(repo)}, timeout: 500 }).then(
      () => { throw new Error("expected timeout"); },
      (error) => { if (!String(error).includes("timed out")) throw error; },
    );
  `,
    );
    await expect(
      promisify(execFile)(process.execPath, ["--import", "tsx", script], {
        cwd: process.cwd(),
        env: { ...process.env, PATH: bin },
        timeout: 10000,
      }),
    ).resolves.toMatchObject({ stderr: "" });
  }, 15000);
});
