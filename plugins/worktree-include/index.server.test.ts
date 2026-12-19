import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginHookPayload, PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import contribute from "./index.server.js";

let root: string;
let source: string;
let worktree: string;

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "pipe" });
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "worktree-include-plugin-"));
  source = join(root, "source");
  worktree = join(root, "worktree");
  await mkdir(source);
  git(source, ["init", "-b", "main", "-q"]);
  await writeFile(join(source, ".gitignore"), ".env\n");
  await writeFile(join(source, ".worktreeinclude"), ".env\n");
  git(source, ["add", ".gitignore", ".worktreeinclude"]);
  git(source, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "-m",
    "initial",
  ]);
  await writeFile(join(source, ".env"), "SECRET=local");
  git(source, ["worktree", "add", "-q", "-b", "feature", worktree]);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function registerAfterHook() {
  let handler: ((payload: PluginHookPayload<"worktree.create.after">) => Promise<void>) | undefined;
  const server = {
    addHook(
      name: string,
      fn: (payload: PluginHookPayload<"worktree.create.after">) => Promise<void>,
    ) {
      if (name === "worktree.create.after") handler = fn;
      return () => {};
    },
  } as unknown as PluginServerContext;
  contribute(server);
  if (!handler) throw new Error("Expected worktree.create.after hook registration");
  return handler;
}

describe("worktree-include plugin", () => {
  it("skips copying .worktreeinclude files for untrusted worktrees", async () => {
    const onAfter = registerAfterHook();

    await onAfter({
      worktree: {
        path: worktree,
        branch: "fork-pr",
        sourceCheckout: source,
        untrusted: true,
      },
    });

    expect(existsSync(join(worktree, ".env"))).toBe(false);
  });

  it("copies .worktreeinclude files for trusted worktrees", async () => {
    const onAfter = registerAfterHook();

    await onAfter({
      worktree: {
        path: worktree,
        branch: "feature",
        sourceCheckout: source,
        untrusted: false,
      },
    });

    expect(await readFile(join(worktree, ".env"), "utf8")).toBe("SECRET=local");
  });
});
