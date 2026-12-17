import type { ChildProcess } from "node:child_process";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

const spawnCalls = vi.hoisted(() => [] as Array<{ command: string; cwd: unknown }>);

vi.mock("@getpaseo/plugin/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@getpaseo/plugin/server")>();
  return {
    ...actual,
    spawnProcess: ((command: string, args: string[], options?: { cwd?: unknown }) => {
      spawnCalls.push({ command, cwd: options?.cwd });
      return actual.spawnProcess(command, args, options as never);
    }) as typeof actual.spawnProcess,
  };
});

const { execCommand, spawnProcess } = await import("./spawn.js");

const dirs: string[] = [];

function makeDir(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "neutral-cwd-spawn-")));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  spawnCalls.length = 0;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Outcome {
  events: string[];
  error: NodeJS.ErrnoException | null;
  close: unknown[] | null;
  stdout: string;
  fd3: string;
}

function run(child: ChildProcess): Promise<Outcome> {
  const outcome: Outcome = { events: [], error: null, close: null, stdout: "", fd3: "" };
  child.stdout?.on("data", (chunk: Buffer) => (outcome.stdout += chunk.toString()));
  const fd3 = child.stdio[3] as NodeJS.ReadableStream | null | undefined;
  fd3?.on("data", (chunk: Buffer) => (outcome.fd3 += chunk.toString()));
  return new Promise((resolve) => {
    child.on("spawn", () => outcome.events.push("spawn"));
    child.on("exit", () => outcome.events.push("exit"));
    child.on("error", (error) => {
      outcome.events.push("error");
      outcome.error = error;
    });
    child.on("close", (...args) => {
      outcome.events.push("close");
      outcome.close = args;
      resolve(outcome);
    });
  });
}

describe.skipIf(process.platform === "win32")("spawning with a workspace cwd", () => {
  test("starts in / and runs the command in cwd", async () => {
    const dir = makeDir();
    const child = spawnProcess("sh", ["-c", "pwd"], { cwd: dir, stdio: "pipe" });
    expect(child.pid).toBeTypeOf("number");
    const outcome = await run(child);

    expect(spawnCalls).toEqual([{ command: "/bin/sh", cwd: "/" }]);
    expect(outcome.stdout.trim()).toBe(dir);
    expect(outcome.events).toEqual(["spawn", "exit", "close"]);
    expect(outcome.close).toEqual([0, null]);
  });

  test("a missing command fails like a direct spawn", async () => {
    const child = spawnProcess("paseo-no-such-command", ["x"], { cwd: makeDir() });
    const outcome = await run(child);

    expect(outcome.events).toEqual(["error", "close"]);
    expect(outcome.error).toMatchObject({
      code: "ENOENT",
      errno: -2,
      syscall: "spawn paseo-no-such-command",
      path: "paseo-no-such-command",
    });
    expect(outcome.close).toEqual([-2, null]);
    expect(child.pid).toBeUndefined();
  });

  test("a missing cwd fails with ENOENT", async () => {
    const outcome = await run(spawnProcess("sh", ["-c", "true"], { cwd: "/paseo/no/such/dir" }));
    expect(outcome.events).toEqual(["error", "close"]);
    expect(outcome.error?.code).toBe("ENOENT");
  });

  test("a file that is not executable fails with EACCES", async () => {
    const dir = makeDir();
    const file = path.join(dir, "not-executable");
    writeFileSync(file, "#!/bin/sh\n");
    chmodSync(file, 0o644);
    const outcome = await run(spawnProcess(file, [], { cwd: dir }));
    expect(outcome.error?.code).toBe("EACCES");
    expect(outcome.close).toEqual([-13, null]);
  });

  test("a command that exits 127 by itself is not a launch error", async () => {
    const outcome = await run(spawnProcess("sh", ["-c", "exit 127"], { cwd: makeDir() }));
    expect(outcome.events).toEqual(["spawn", "exit", "close"]);
    expect(outcome.close).toEqual([127, null]);
  });

  test("shell commands and extra stdio pipes keep working", async () => {
    const dir = makeDir();
    const child = spawnProcess("echo $PWD; echo extra >&3", [], {
      cwd: dir,
      shell: true,
      stdio: ["ignore", "pipe", "pipe", "pipe"],
    });
    const outcome = await run(child);
    expect(outcome.stdout.trim()).toBe(dir);
    expect(outcome.fd3.trim()).toBe("extra");
  });

  test("buffered runs enter cwd and report a missing command as ENOENT", async () => {
    const dir = makeDir();
    await expect(execCommand("pwd", [], { cwd: dir })).resolves.toMatchObject({
      stdout: `${dir}\n`,
    });
    await expect(execCommand("paseo-no-such-command", [], { cwd: dir })).rejects.toMatchObject({
      code: "ENOENT",
      syscall: "spawn paseo-no-such-command",
    });
    await expect(execCommand("sh", ["-c", "exit 3"], { cwd: dir })).rejects.toMatchObject({
      code: 3,
    });
  });
});
