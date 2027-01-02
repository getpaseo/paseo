import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { copyWorktreeIncludes } from "./copy.js";

let root: string;
let source: string;
let worktree: string;

async function writeSource(files: Record<string, string>): Promise<void> {
  for (const [file, contents] of Object.entries(files)) {
    await mkdir(dirname(join(source, file)), { recursive: true });
    await writeFile(join(source, file), contents);
  }
  if (".gitignore" in files) {
    await writeFile(join(worktree, ".gitignore"), files[".gitignore"]!);
  }
}

// Total directories Git visits while listing files, read from its trace2 events.
async function directoriesVisited(run: () => Promise<unknown>): Promise<number> {
  const trace = join(root, "trace.json");
  process.env.GIT_TRACE2_EVENT = trace;
  try {
    await run();
  } finally {
    delete process.env.GIT_TRACE2_EVENT;
  }
  return (await readFile(trace, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { event: string; key?: string; value?: string })
    .filter((event) => event.event === "data" && event.key === "directories-visited")
    .reduce((total, event) => total + Number(event.value), 0);
}

async function copied(): Promise<string[]> {
  const result = await copyWorktreeIncludes(worktree, source);
  if (result.kind !== "copied") throw new Error(`expected a copy, got ${result.kind}`);
  return [...result.copied].sort();
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "worktree-include-"));
  source = join(root, "source");
  worktree = join(root, "worktree");
  await mkdir(source);
  await mkdir(worktree);
  execFileSync("git", ["init", "-q", source]);
  execFileSync("git", ["init", "-q", worktree]);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("copyWorktreeIncludes", () => {
  it("skips missing literal and glob entries while copying available ignored files", async () => {
    await writeSource({
      ".gitignore": ".env\n.env.keys\nconfig/\nmissing/\n",
      ".worktreeinclude":
        "# Optional local files\n.env\n.env.keys\nconfig/*.env\nconfig/missing/*.env\nmissing/**/*.env\n",
      ".env": "SECRET=present",
      "config/runtime.env": "RUNTIME=present",
    });

    expect(await copied()).toEqual([".env", "config/runtime.env"]);
    expect(await readFile(join(worktree, ".env"), "utf8")).toBe("SECRET=present");
    expect(await readFile(join(worktree, "config/runtime.env"), "utf8")).toBe("RUNTIME=present");
    expect(existsSync(join(worktree, ".env.keys"))).toBe(false);
    expect(existsSync(join(worktree, "config/missing"))).toBe(false);
    expect(existsSync(join(worktree, "missing"))).toBe(false);
  });

  it("succeeds when every include entry is missing", async () => {
    await writeSource({
      ".gitignore": ".env.keys\nmissing/\n",
      ".worktreeinclude": ".env.keys\nmissing/**/*.env\n",
    });

    expect(await copyWorktreeIncludes(worktree, source)).toEqual({
      kind: "copied",
      copied: [],
      skipped: [],
    });
    expect(existsSync(join(worktree, ".env.keys"))).toBe(false);
    expect(existsSync(join(worktree, "missing"))).toBe(false);
  });

  it("does not run a command the source repository configures as its fsmonitor", async () => {
    const marker = join(root, "fsmonitor.marker");
    const hook = join(root, "fsmonitor-hook.sh");
    await writeFile(hook, `#!/bin/sh\n: > '${marker}'\nprintf '1\\n'\n`);
    await chmod(hook, 0o755);
    await writeSource({ ".gitignore": ".env\n", ".worktreeinclude": ".env\n", ".env": "A=1" });
    execFileSync("git", ["add", ".gitignore", ".worktreeinclude"], { cwd: source });
    execFileSync("git", ["config", "core.fsmonitor", hook], { cwd: source });

    expect(await copied()).toEqual([".env"]);
    expect(existsSync(marker)).toBe(false);
  });

  it("does not search inside an ignored directory that no pattern names", async () => {
    await writeSource({
      ".gitignore": "node_modules/\n.env\n",
      ".worktreeinclude": ".env\n",
      ".env": "SECRET=root",
      "apps/web/.env": "SECRET=web",
      "node_modules/pkg/.env": "SECRET=package",
    });

    expect(await copied()).toEqual([".env", "apps/web/.env"]);
    expect(existsSync(join(worktree, "node_modules"))).toBe(false);
  });

  it("searches inside ignored directories for a pattern that starts with **/", async () => {
    await writeSource({
      ".gitignore": "node_modules/\n.env\n",
      ".worktreeinclude": "**/.env\n",
      ".env": "SECRET=root",
      "node_modules/pkg/.env": "SECRET=package",
    });

    expect(await copied()).toEqual([".env", "node_modules/pkg/.env"]);
  });

  it("copies a file in an untracked directory once when a **/ pattern also searches it", async () => {
    await writeSource({
      ".gitignore": ".env\n",
      ".worktreeinclude": "**/.env\nnew-package/.env\n",
      "new-package/.env": "SECRET=new",
    });

    const result = await copyWorktreeIncludes(worktree, source);
    expect(result).toEqual({
      kind: "copied",
      copied: ["new-package/.env"],
      skipped: [],
    });
  });

  it("copies a path a pattern names inside an ignored directory", async () => {
    await writeSource({
      ".gitignore": "node_modules/\n",
      ".worktreeinclude": "node_modules/pkg/.env\n",
      "node_modules/pkg/.env": "SECRET=package",
      "node_modules/other/.env": "SECRET=other",
    });

    expect(await copied()).toEqual(["node_modules/pkg/.env"]);
  });

  it("copies an ignored directory that a pattern names", async () => {
    await writeSource({
      ".gitignore": ".secrets/\nbuild/\n",
      ".worktreeinclude": ".secrets/\n",
      ".secrets/a.key": "a",
      ".secrets/nested/b.key": "b",
      "build/out.js": "built",
    });

    expect(await copied()).toEqual([".secrets/a.key", ".secrets/nested/b.key"]);
  });

  it("searches inside an ignored directory for a path a pattern names", async () => {
    await writeSource({
      ".gitignore": "config/\n",
      ".worktreeinclude": "config/*.local.json\n!config/production.local.json\n",
      "config/dev.local.json": "dev",
      "config/production.local.json": "production",
      "config/defaults.json": "defaults",
    });

    expect(await copied()).toEqual(["config/dev.local.json"]);
    expect(await readFile(join(worktree, "config/dev.local.json"), "utf8")).toBe("dev");
  });

  it("copies ignored files inside an untracked directory", async () => {
    await writeSource({
      ".gitignore": ".env\n",
      ".worktreeinclude": ".env\n",
      "new-package/.env": "SECRET=new",
    });

    expect(await copied()).toEqual(["new-package/.env"]);
  });

  it("copies nothing that is tracked or not ignored", async () => {
    await writeSource({
      ".gitignore": ".env\n",
      ".worktreeinclude": ".env\nnotes.txt\n",
      "notes.txt": "not ignored",
    });

    expect(await copied()).toEqual([]);
  });

  it("searches only the path a glob-free pattern names directly inside an ignored directory", async () => {
    const packages: Record<string, string> = {};
    for (let i = 0; i < 20; i++) packages[`node_modules/pkg${i}/lib/index.js`] = "code";
    await writeSource({
      ".gitignore": "node_modules/\n",
      ".worktreeinclude": "node_modules/.cache\n",
      "node_modules/.cache/state.json": "cache",
      ...packages,
    });

    let result: Awaited<ReturnType<typeof copyWorktreeIncludes>> | undefined;
    const visited = await directoriesVisited(async () => {
      result = await copyWorktreeIncludes(worktree, source);
    });

    expect(result).toEqual({
      kind: "copied",
      copied: ["node_modules/.cache/state.json"],
      skipped: [],
    });
    expect(visited).toBeLessThan(10);
  });

  it.skipIf(process.platform === "win32")(
    "copies includes when an ignored file is named like a Git pathspec",
    async () => {
      await writeSource({
        ".gitignore": "*.log\n.env\n",
        ".worktreeinclude": ".env\n",
        ".env": "SECRET=root",
        ":(oops.log": "log",
        ":!c.log": "log",
      });

      expect(await copied()).toEqual([".env"]);
    },
  );

  it("ignores exclude patterns from the user's git template", async () => {
    const template = join(root, "template");
    await mkdir(join(template, "info"), { recursive: true });
    await writeFile(join(template, "info", "exclude"), "*.log\n");
    await writeSource({
      ".gitignore": "*.log\n.env\n",
      ".worktreeinclude": ".env\n",
      ".env": "SECRET=root",
      "debug.log": "log",
    });

    process.env.GIT_TEMPLATE_DIR = template;
    try {
      expect(await copied()).toEqual([".env"]);
    } finally {
      delete process.env.GIT_TEMPLATE_DIR;
    }
  });

  it("does not search an ignored directory deeper than a pattern without ** can reach", async () => {
    const packages: Record<string, string> = {};
    for (let i = 0; i < 20; i++) packages[`apps/web/node_modules/pkg${i}/lib/index.js`] = "code";
    await writeSource({
      ".gitignore": "node_modules/\n.env\n",
      ".worktreeinclude": "apps/*/.env\n",
      "apps/web/.env": "SECRET=web",
      ...packages,
    });

    let result: Awaited<ReturnType<typeof copyWorktreeIncludes>> | undefined;
    const visited = await directoriesVisited(async () => {
      result = await copyWorktreeIncludes(worktree, source);
    });

    expect(result).toEqual({ kind: "copied", copied: ["apps/web/.env"], skipped: [] });
    expect(visited).toBeLessThan(10);
  });

  it("reads the first pattern after a UTF-8 byte order mark", async () => {
    await writeSource({
      ".gitignore": "node_modules/\n",
      ".worktreeinclude": "\uFEFFnode_modules/.cache/\n",
      "node_modules/.cache/state.json": "cache",
    });

    expect(await copied()).toEqual(["node_modules/.cache/state.json"]);
  });

  it("matches patterns case-insensitively when the source repo ignores case", async () => {
    execFileSync("git", ["-C", source, "config", "core.ignoreCase", "true"]);
    execFileSync("git", ["-C", worktree, "config", "core.ignoreCase", "true"]);
    await writeSource({
      ".gitignore": ".env\nconfig/\n",
      ".worktreeinclude": ".ENV\nCONFIG/a.json\n",
      ".env": "SECRET=root",
      "config/a.json": "a",
    });

    expect(await copied()).toEqual([".env", "config/a.json"]);
  });

  it("searches a pattern's path in the case it has on disk when the source repo ignores case", async () => {
    execFileSync("git", ["-C", source, "config", "core.ignoreCase", "true"]);
    execFileSync("git", ["-C", worktree, "config", "core.ignoreCase", "true"]);
    await writeSource({
      ".gitignore": "Config/\nÉTÉ/\n",
      ".worktreeinclude": "config/a.json\nÉTÉ/sub/.env\n",
      "Config/a.json": "a",
      "ÉTÉ/sub/.env": "SECRET=summer",
    });

    expect(await copied()).toEqual(["Config/a.json", "ÉTÉ/sub/.env"]);
  });

  // Each searched folder is one argument to Git. Windows caps a command line at 32,767
  // characters and Linux at 2 MB, so each platform gets enough folders to exceed its own
  // limit, with names short enough for Windows paths.
  it("searches more ignored folders than fit on one command line", async () => {
    const folders = process.platform === "win32" ? 300 : 15_000;
    const name = (i: number) => `${"x".repeat(150)}${i}`;
    await writeSource({
      ".gitignore": "x*/\n.env\n",
      ".worktreeinclude": "**/.env\n",
      [`${name(folders - 1)}/.env`]: "SECRET=last",
    });
    for (let i = 0; i < folders - 1; i++) {
      await mkdir(join(source, name(i)));
      await writeFile(join(source, name(i), "a"), "");
    }

    expect(await copied()).toEqual([`${name(folders - 1)}/.env`]);
  }, 60_000);

  it("copies ignored files inside an untracked directory a pattern names", async () => {
    await writeSource({
      ".gitignore": ".env\n",
      ".worktreeinclude": "newdir/\n",
      "newdir/.env": "SECRET=new",
      "newdir/notes.txt": "untracked",
    });

    expect(await copied()).toEqual(["newdir/.env"]);
  });

  it("rejects a symlinked parent directory in the destination worktree", async () => {
    const outside = join(root, "outside");
    await mkdir(outside);
    await writeSource({
      ".gitignore": "config/*.local.json\n",
      ".worktreeinclude": "config/*.local.json\n",
      "config/app.local.json": "SECRET=local",
    });
    await symlink(outside, join(worktree, "config"));

    await expect(copyWorktreeIncludes(worktree, source)).rejects.toThrow(/symlink/i);
    expect(existsSync(join(outside, "app.local.json"))).toBe(false);
  });

  it("rejects a dangling leaf symlink in the destination worktree", async () => {
    const outside = join(root, "outside");
    await mkdir(outside);
    const outsideTarget = join(outside, "stolen.env");
    await writeSource({
      ".gitignore": ".env\n",
      ".worktreeinclude": ".env\n",
      ".env": "SECRET=local",
    });
    await symlink(outsideTarget, join(worktree, ".env"));

    await expect(copyWorktreeIncludes(worktree, source)).rejects.toThrow(/symlink/i);
    expect(existsSync(outsideTarget)).toBe(false);
  });

  it("rejects a live leaf symlink in the destination worktree", async () => {
    const outside = join(root, "outside");
    await mkdir(outside);
    const outsideTarget = join(outside, "existing.env");
    await writeFile(outsideTarget, "ORIGINAL");
    await writeSource({
      ".gitignore": ".env\n",
      ".worktreeinclude": ".env\n",
      ".env": "SECRET=local",
    });
    await symlink(outsideTarget, join(worktree, ".env"));

    await expect(copyWorktreeIncludes(worktree, source)).rejects.toThrow(/symlink/i);
    expect(await readFile(outsideTarget, "utf8")).toBe("ORIGINAL");
  });

  it("skips a leaf symlink the worktree manager already copied from the source", async () => {
    await writeSource({
      ".gitignore": "node_modules\n",
      ".worktreeinclude": "node_modules\n",
      "node_modules/acorn/bin/acorn": "#!/usr/bin/env node",
    });
    for (const checkout of [source, worktree]) {
      await mkdir(join(checkout, "node_modules/.bin"), { recursive: true });
      await symlink("../acorn/bin/acorn", join(checkout, "node_modules/.bin/acorn"));
    }

    const result = await copyWorktreeIncludes(worktree, source);
    expect(result).toEqual({
      kind: "copied",
      copied: ["node_modules/acorn/bin/acorn"],
      skipped: ["node_modules/.bin/acorn"],
    });
    expect(await readlink(join(worktree, "node_modules/.bin/acorn"))).toBe(
      await readlink(join(source, "node_modules/.bin/acorn")),
    );
  });

  it("rejects a leaf symlink that differs from the source symlink", async () => {
    await writeSource({
      ".gitignore": "node_modules\n",
      ".worktreeinclude": "node_modules\n",
      "node_modules/acorn/bin/acorn": "#!/usr/bin/env node",
    });
    await mkdir(join(source, "node_modules/.bin"), { recursive: true });
    await symlink("../acorn/bin/acorn", join(source, "node_modules/.bin/acorn"));
    await mkdir(join(worktree, "node_modules/.bin"), { recursive: true });
    await symlink(join(root, "outside"), join(worktree, "node_modules/.bin/acorn"));

    await expect(copyWorktreeIncludes(worktree, source)).rejects.toThrow(/symlink/i);
  });

  it("skips files that are not gitignored in the destination worktree", async () => {
    await writeSource({
      ".gitignore": ".env\nconfig/*.local.json\n",
      ".worktreeinclude": ".env\nconfig/*.local.json\n",
      ".env": "SECRET=root",
      "config/app.local.json": "SECRET=config",
    });
    // Destination worktree only ignores .env, not config/*.local.json.
    await writeFile(join(worktree, ".gitignore"), ".env\n");

    const result = await copyWorktreeIncludes(worktree, source);
    expect(result).toEqual({
      kind: "copied",
      copied: [".env"],
      skipped: ["config/app.local.json"],
    });
    expect(existsSync(join(worktree, "config"))).toBe(false);
  });

  it("skips files that are tracked in the destination worktree even when deleted on disk", async () => {
    await writeSource({
      ".gitignore": ".env\nconfig/*.local.json\n",
      ".worktreeinclude": ".env\nconfig/*.local.json\n",
      ".env": "SECRET=source",
      "config/app.local.json": "SECRET=config",
    });
    await writeFile(join(worktree, ".gitignore"), ".env\nconfig/*.local.json\n");
    await writeFile(join(worktree, ".env"), "TRACKED=1");
    execFileSync("git", ["add", ".gitignore"], { cwd: worktree, stdio: "pipe" });
    execFileSync("git", ["add", "-f", ".env"], { cwd: worktree, stdio: "pipe" });
    await rm(join(worktree, ".env"));

    const result = await copyWorktreeIncludes(worktree, source);
    expect(result).toEqual({
      kind: "copied",
      copied: ["config/app.local.json"],
      skipped: [".env"],
    });
    expect(existsSync(join(worktree, ".env"))).toBe(false);
  });

  it("skips a tracked symlink in the destination worktree", async () => {
    await writeSource({
      ".gitignore": "local.json\n",
      ".worktreeinclude": "local.json\n",
      "local.json": '{"secret":true}',
    });
    await writeFile(join(worktree, ".gitignore"), "local.json\n");
    await writeFile(join(worktree, "shared.json"), '{"shared":true}');
    await symlink("shared.json", join(worktree, "local.json"));
    execFileSync("git", ["add", ".gitignore", "shared.json"], { cwd: worktree, stdio: "pipe" });
    execFileSync("git", ["add", "-f", "local.json"], { cwd: worktree, stdio: "pipe" });

    const result = await copyWorktreeIncludes(worktree, source);
    expect(result).toEqual({
      kind: "copied",
      copied: [],
      skipped: ["local.json"],
    });
    expect(await readFile(join(worktree, "shared.json"), "utf8")).toBe('{"shared":true}');
  });

  it("reports the Git error when Git stops before reading every path", async () => {
    // Git exits at the first path inside a submodule. The paths need more room than a pipe
    // holds, so the rest of the write fails after Git has gone.
    // Keep individual paths short enough for Git on Windows.
    await writeSource({ ".gitignore": "vendor/\n", ".worktreeinclude": "vendor/\n" });
    const vendor = join(source, "vendor");
    await mkdir(vendor);
    const prefix = "a".repeat(140);
    for (let i = 0; i < 1800; i++) {
      await writeFile(join(vendor, `${prefix}${i}`), "");
    }
    const commit = "1".repeat(40);
    execFileSync("git", ["update-index", "--add", "--cacheinfo", `160000,${commit},vendor`], {
      cwd: worktree,
    });

    await expect(copyWorktreeIncludes(worktree, source)).rejects.toThrow(
      "is in submodule 'vendor'",
    );
  });
});
