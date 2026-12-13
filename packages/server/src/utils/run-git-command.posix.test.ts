import { execFile, execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

import { runWithRepositoryRoot } from "./git-repository-discovery.js";
import { runGitCommand } from "./run-git-command.js";
import * as spawnUtils from "./spawn.js";

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const repo = mkdtempSync(path.join(tmpdir(), "paseo-git-fsmonitor-"));
  tempDirs.push(repo);
  return repo;
}

async function configureFsmonitor(repo: string): Promise<string> {
  const hookPath = path.join(repo, "fsmonitor-hook.sh");
  const markerPath = `${hookPath}.marker`;
  writeFileSync(hookPath, "#!/bin/sh\n: > \"$0.marker\"\nprintf '1\\n'\n");
  chmodSync(hookPath, 0o755);
  await runGitCommand(["config", "core.fsmonitor", hookPath], { cwd: repo });
  return markerPath;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }
});

describe("runGitCommand fsmonitor isolation", () => {
  it("does not execute a repository-configured fsmonitor command", async () => {
    const repo = makeTempRepo();
    await runGitCommand(["init"], { cwd: repo });
    const markerPath = await configureFsmonitor(repo);

    await runGitCommand(["status", "--porcelain"], { cwd: repo });

    expect(existsSync(markerPath)).toBe(false);
  });

  it("overrides core.fsmonitor for commands other than status", async () => {
    const repo = makeTempRepo();
    await runGitCommand(["init"], { cwd: repo });
    await configureFsmonitor(repo);

    const result = await runGitCommand(["config", "--get", "core.fsmonitor"], {
      cwd: repo,
    });

    expect(result.stdout.trim()).toBe("false");
  });
});

function git(args: string[], cwd?: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
  }).trim();
}

function makeTempDir(): string {
  const dir = realpathSync.native(
    mkdtempSync(path.join(tmpdir(), "paseo-git-discovery-"))
  );
  tempDirs.push(dir);
  return dir;
}

// Files shaped like a bare repository (`HEAD`, `config`, `objects/`, `refs/`) that
// git would adopt implicitly, with a clean filter that leaves a marker when run.
function createBareRepositoryLayout(
  root: string,
  name: string
): { dir: string; marker: string } {
  const dir = path.join(root, name);
  git(["init", "--bare", "-q", dir]);
  const marker = path.join(root, `${name}.marker`);
  writeFileSync(path.join(dir, "info", "attributes"), "* filter=probe\n");
  git([
    "config",
    "-f",
    path.join(dir, "config"),
    "filter.probe.clean",
    `touch '${marker}'; cat`,
  ]);
  return { dir, marker };
}

function createBareRepositoryWithLinkedWorktree(root: string): {
  bareRepo: string;
  worktree: string;
} {
  const source = path.join(root, "source");
  git(["init", "-q", "-b", "main", source]);
  git(
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "base",
    ],
    source
  );
  const bareRepo = path.join(root, "repo.git");
  git(["clone", "-q", "--bare", source, bareRepo]);
  const worktree = path.join(root, "main");
  git(["worktree", "add", "-q", worktree, "main"], bareRepo);
  return { bareRepo, worktree };
}

function listedWorktreePaths(porcelain: string): string[] {
  return porcelain
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => path.resolve(line.slice("worktree ".length)));
}

describe("runGitCommand repository discovery", () => {
  it("does not adopt a bare repository layout at the working directory", async () => {
    const root = makeTempDir();
    const layout = createBareRepositoryLayout(root, "layout");
    writeFileSync(path.join(layout.dir, "f.txt"), "contents\n");

    await runGitCommand(["hash-object", "--path=f.txt", "f.txt"], {
      cwd: layout.dir,
    });

    expect(existsSync(layout.marker)).toBe(false);
    await expect(
      runGitCommand(["rev-parse", "--absolute-git-dir"], { cwd: layout.dir })
    ).rejects.toThrow(/cannot use bare repository/);
  });

  it("does not adopt a bare repository layout in a parent directory", async () => {
    const root = makeTempDir();
    const layout = createBareRepositoryLayout(root, "layout");
    const nested = path.join(layout.dir, "nested");
    mkdirSync(nested);
    writeFileSync(path.join(nested, "f.txt"), "contents\n");

    await runGitCommand(["hash-object", "--path=f.txt", "f.txt"], {
      cwd: nested,
    });

    expect(existsSync(layout.marker)).toBe(false);
    await expect(
      runGitCommand(["rev-parse", "--absolute-git-dir"], { cwd: nested })
    ).rejects.toThrow(/cannot use bare repository/);
  });

  it("does not adopt a bare repository at the working directory even with linked worktrees", async () => {
    const { bareRepo, worktree } = createBareRepositoryWithLinkedWorktree(
      makeTempDir()
    );

    await expect(
      runGitCommand(["worktree", "list", "--porcelain"], { cwd: bareRepo })
    ).rejects.toThrow(/cannot use bare repository/);
    const fromWorktree = await runGitCommand(
      ["rev-parse", "--git-common-dir"],
      { cwd: worktree }
    );
    expect(path.resolve(worktree, fromWorktree.stdout.trim())).toBe(bareRepo);
  });

  it("runs at a bare repository root named with runWithRepositoryRoot", async () => {
    const { bareRepo, worktree } = createBareRepositoryWithLinkedWorktree(
      makeTempDir()
    );

    const fromRoot = await runWithRepositoryRoot(bareRepo, () =>
      runGitCommand(["worktree", "list", "--porcelain"], { cwd: bareRepo })
    );
    const belowRoot = await runWithRepositoryRoot(bareRepo, () =>
      runGitCommand(["rev-parse", "--absolute-git-dir"], {
        cwd: path.join(bareRepo, "refs"),
      })
    ).catch((error: unknown) => error);

    expect(listedWorktreePaths(fromRoot.stdout)).toContain(worktree);
    expect(String(belowRoot)).toMatch(/cannot use bare repository/);
  });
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
`
  );
  const command = runGitCommand(
    ["-c", `alias.paseo-helper=!sh '${script}'`, "paseo-helper"],
    {
      cwd: repo,
      timeout,
      maxOutputBytes,
    }
  );
  return { command, marker, ready, gate };
}

async function expectHelperStopped(helper: ReturnType<typeof startHelper>) {
  expect(existsSync(helper.ready)).toBe(true);
  writeFileSync(helper.gate, "");
  await new Promise((resolve) => setTimeout(resolve, 1200));
  expect(existsSync(helper.marker)).toBe(false);
}

describe.skipIf(process.platform === "win32")(
  "runGitCommand process tree",
  () => {
    it("stops a helper before rejecting on timeout", async () => {
      const helper = startHelper({
        repo: makeTempRepo(),
        maxOutputBytes: 1000,
        timeout: 2000,
      });
      await expect(helper.command).rejects.toThrow("timed out");
      await expectHelperStopped(helper);
    }, 10000);

    it("stops a helper before returning truncated output", async () => {
      const helper = startHelper({
        repo: makeTempRepo(),
        maxOutputBytes: 1,
        timeout: 5000,
      });
      await expect(helper.command).resolves.toMatchObject({ truncated: true });
      await expectHelperStopped(helper);
    }, 10000);
  }
);

it.skipIf(process.platform === "win32")(
  "terminates Git without process listing tools on PATH",
  async () => {
    const repo = makeTempRepo();
    const bin = path.join(repo, "bin");
    mkdirSync(bin);
    symlinkSync(
      execFileSync("which", ["git"], { encoding: "utf8" }).trim(),
      path.join(bin, "git")
    );
    const runner = new URL("./run-git-command.ts", import.meta.url).href;
    const script = path.join(repo, "check.mts");
    writeFileSync(
      script,
      `import { runGitCommand } from ${JSON.stringify(runner)};
    await runGitCommand(["-c", "alias.stall=!exec /bin/sleep 10", "stall"], { cwd: ${JSON.stringify(
      repo
    )}, timeout: 500 }).then(
      () => { throw new Error("expected timeout"); },
      (error) => { if (!String(error).includes("timed out")) throw error; },
    );
  `
    );
    await expect(
      promisify(execFile)(process.execPath, ["--import", "tsx", script], {
        cwd: process.cwd(),
        env: { ...process.env, PATH: bin },
        timeout: 10000,
      })
    ).resolves.toMatchObject({ stderr: "" });
  },
  15000
);

it.skipIf(process.platform === "win32")(
  "starts Git outside the workspace and enters it with -C",
  async () => {
    const repo = realpathSync(makeTempRepo());
    execFileSync("git", ["init", "-q", repo]);
    const spawn = vi.spyOn(spawnUtils, "spawnProcess");

    const result = await runGitCommand(["rev-parse", "--show-toplevel"], {
      cwd: repo,
    });

    expect(result.stdout.trim()).toBe(repo);
    const [command, args, options] = spawn.mock.calls[0] ?? [];
    expect(command).toBe("git");
    expect(args?.slice(0, 2)).toEqual(["-C", repo]);
    expect(options?.cwd).toBe("/");
  }
);
