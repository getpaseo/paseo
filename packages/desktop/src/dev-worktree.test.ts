import path from "node:path";
import { describe, expect, it } from "vitest";
import { detectDevWorktreeName } from "./dev-worktree";

function fakeGit(answers: { topLevel: string; commonDir: string }) {
  const calls: string[][] = [];
  const runGit = (args: string[]) => {
    calls.push(args);
    return args.includes("--show-toplevel") ? `${answers.topLevel}\n` : `${answers.commonDir}\n`;
  };
  return { calls, runGit };
}

describe("detectDevWorktreeName", () => {
  it("disables repository-configured helpers and implicit bare repositories", () => {
    const { calls, runGit } = fakeGit({ topLevel: "/src/paseo", commonDir: ".git" });

    detectDevWorktreeName(runGit);

    const safeCall = (flag: string) =>
      expect.stringMatching(
        `-c core.fsmonitor=false -c safe.bareRepository=explicit rev-parse ${flag}$`,
      );
    expect(calls.map((args) => args.join(" "))).toEqual([
      safeCall("--show-toplevel"),
      safeCall("--git-common-dir"),
    ]);
  });

  it("names a linked worktree", () => {
    const topLevel = path.resolve("/src/fix-branch");
    const commonDir = path.resolve("/src/paseo/.git");

    expect(detectDevWorktreeName(fakeGit({ topLevel, commonDir }).runGit)).toBe("fix-branch");
  });

  it("leaves the main checkout unnamed", () => {
    const { runGit } = fakeGit({ topLevel: path.resolve("/src/paseo"), commonDir: ".git" });

    expect(detectDevWorktreeName(runGit)).toBeNull();
  });
});
