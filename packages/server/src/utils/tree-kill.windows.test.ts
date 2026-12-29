import { describe, expect, test } from "vitest";
import { killProcessTree, type KillProcessTreeDeps } from "./tree-kill.js";

type ExecFile = NonNullable<KillProcessTreeDeps["execFile"]>;

describe("killProcessTree on Windows", () => {
  test("runs taskkill with windowsHide so a console-less daemon does not flash a window", async () => {
    const calls: Parameters<ExecFile>[] = [];
    const execFile: ExecFile = (...args) => {
      calls.push(args);
      args[3](null);
    };

    await killProcessTree(4242, "SIGKILL", { platform: "win32", execFile });

    expect(calls).toEqual([
      ["taskkill.exe", ["/pid", "4242", "/T", "/F"], { windowsHide: true }, expect.any(Function)],
    ]);
  });

  test("rejects when taskkill fails so callers can fall back to the direct child", async () => {
    const failure = new Error("taskkill failed");
    const execFile: ExecFile = (_file, _args, _options, callback) => {
      callback(failure);
    };

    await expect(killProcessTree(4242, "SIGKILL", { platform: "win32", execFile })).rejects.toBe(
      failure,
    );
  });
});
