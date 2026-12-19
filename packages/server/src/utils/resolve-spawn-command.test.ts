import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  clearSpawnCommandResolutions,
  configureSpawnCommandResolution,
  resolveSpawnCommand,
  settleSpawnCommandResolutions,
  type IsExecutableCandidate,
  type SpawnCommandResolutionLogger,
} from "./resolve-spawn-command.js";
import { createTempDirSync, removeTempDirSync } from "../test-utils/temp-dir.js";

let root: string;

function directory(name: string): string {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function tool(dir: string): string {
  const file = path.join(dir, "tool");
  writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return file;
}

async function resolveSettled(
  pathValue: string | undefined,
  options: { platform?: NodeJS.Platform; nowMs?: number } = {},
): Promise<string> {
  const request = { command: "tool", pathValue, platform: "darwin" as const, ...options };
  resolveSpawnCommand(request);
  await settleSpawnCommandResolutions();
  return resolveSpawnCommand(request);
}

function deferred(): { promise: Promise<boolean>; resolve: (value: boolean) => void } {
  let resolve!: (value: boolean) => void;
  const promise = new Promise<boolean>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

beforeEach(() => {
  root = createTempDirSync("resolve-spawn-command-", { cleanup: "manual" });
  clearSpawnCommandResolutions();
  configureSpawnCommandResolution({});
});

afterEach(() => {
  configureSpawnCommandResolution({});
  removeTempDirSync(root);
});

describe("resolveSpawnCommand", () => {
  test("returns the bare name until the PATH search finishes, then the first executable file", async () => {
    const empty = directory("empty");
    const directoryNamedTool = directory("subdir");
    directory("subdir/tool");
    const expected = tool(directory("bin"));
    const later = tool(directory("later"));
    const pathValue = [empty, directoryNamedTool, path.dirname(expected), path.dirname(later)].join(
      path.delimiter,
    );
    const request = { command: "tool", pathValue, platform: "darwin" as const };

    expect(resolveSpawnCommand(request)).toBe("tool");
    await settleSpawnCommandResolutions();
    expect(resolveSpawnCommand(request)).toBe(expected);
  });

  test("leaves commands it should not resolve unchanged", async () => {
    const bin = directory("bin");
    tool(bin);

    expect(await resolveSettled(bin, { platform: "win32" })).toBe("tool");
    expect(resolveSpawnCommand({ command: "./tool", pathValue: bin, platform: "darwin" })).toBe(
      "./tool",
    );
    expect(await resolveSettled(undefined)).toBe("tool");
    // An empty or relative entry resolves against the child's cwd, which only the spawn knows.
    expect(await resolveSettled(["", bin].join(path.delimiter))).toBe("tool");
    expect(await resolveSettled(["rel", bin].join(path.delimiter))).toBe("tool");
    expect(await resolveSettled(directory("nothing-here"))).toBe("tool");
  });

  test.skipIf(process.platform === "win32")(
    "follows a symlink before `..` in a PATH entry, as the kernel does",
    async () => {
      // root/current -> root/versions/v1, so root/current/../bin is root/versions/bin.
      const versioned = tool(directory("versions/bin"));
      directory("versions/v1");
      symlinkSync(path.join(root, "versions", "v1"), path.join(root, "current"));
      // A lexically normalized entry would find this one instead.
      tool(directory("bin"));
      const entry = `${root}/current/../bin`;

      const resolved = await resolveSettled(entry);
      expect(resolved).toBe(`${entry}/tool`);
      // realpathSync.native asks the OS; the JS realpathSync collapses `..` first.
      expect(realpathSync.native(resolved)).toBe(versioned);
    },
  );

  test("searches PATH again once a resolution expires", async () => {
    const early = directory("early");
    const late = tool(directory("late"));
    const pathValue = [early, path.dirname(late)].join(path.delimiter);
    const request = { command: "tool", pathValue, platform: "darwin" as const };

    expect(await resolveSettled(pathValue, { nowMs: 0 })).toBe(late);
    const installed = tool(early);
    expect(await resolveSettled(pathValue, { nowMs: 5_000 })).toBe(late);
    // The expired result is still returned while the new search runs.
    expect(resolveSpawnCommand({ ...request, nowMs: 20_000 })).toBe(late);
    await settleSpawnCommandResolutions();
    expect(resolveSpawnCommand({ ...request, nowMs: 20_001 })).toBe(installed);

    rmSync(installed);
    rmSync(late);
    expect(await resolveSettled(pathValue, { nowMs: 40_000 })).toBe("tool");
  });

  test("checks PATH entries in order and stops at the first executable", async () => {
    const checked: string[] = [];
    const isExecutable: IsExecutableCandidate = async (candidate) => {
      checked.push(candidate);
      return candidate === `/second${path.sep}tool`;
    };
    configureSpawnCommandResolution({ isExecutable });

    const pathValue = ["/first", "/second", "/third", "/fourth"].join(path.delimiter);

    expect(await resolveSettled(pathValue)).toBe(`/second${path.sep}tool`);
    expect(checked).toEqual([`/first${path.sep}tool`, `/second${path.sep}tool`]);
  });

  test("limits candidate checks across concurrent searches", async () => {
    const pending: Array<{ resolve: (value: boolean) => void }> = [];
    let active = 0;
    let maxActive = 0;
    const isExecutable: IsExecutableCandidate = async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      const check = deferred();
      pending.push(check);
      const result = await check.promise;
      active -= 1;
      return result;
    };
    configureSpawnCommandResolution({ isExecutable });

    for (const command of ["git", "gh", "node", "claude", "codex"]) {
      resolveSpawnCommand({
        command,
        pathValue: ["/hung", "/bin"].join(path.delimiter),
        platform: "darwin",
      });
    }
    const settled = settleSpawnCommandResolutions();
    // Five searches over two entries each, every one a miss.
    for (let answered = 0; answered < 10; answered += 1) {
      await vi.waitFor(() => expect(pending.length).toBeGreaterThan(0));
      expect(active).toBeLessThanOrEqual(2);
      pending.shift()?.resolve(false);
    }
    await settled;
    expect(maxActive).toBe(2);
  });

  test("reports an unexpected search failure and falls back to the bare name", async () => {
    const failure = Object.assign(new Error("input/output error"), { code: "EIO" });
    const isExecutable: IsExecutableCandidate = async () => {
      throw failure;
    };
    const warn = vi.fn<SpawnCommandResolutionLogger["warn"]>();
    configureSpawnCommandResolution({ isExecutable, logger: { warn } });

    expect(await resolveSettled("/bin")).toBe("tool");
    expect(warn).toHaveBeenCalledWith(
      { err: failure, command: "tool" },
      "Failed to resolve spawn command from PATH",
    );
  });
});
