import { setProcessSpawnBackend } from "@getpaseo/plugin/internal/process-backend";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProcessLauncher } from "../process-launcher/index.js";
import { flushGitCommandTrace } from "./git-command-trace.js";
import { runGitCommand } from "./run-git-command.js";

// The proxy launcher returns a child before its pid is known, and can then report
// spawn, exit and close without yielding to promise continuations.
function spawnProxiedChildThatClosesImmediately(pid: number): ChildProcess {
  const child = Object.assign(new EventEmitter(), {
    pid: undefined as number | undefined,
    stdin: null,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  process.nextTick(() => {
    child.pid = pid;
    child.emit("spawn");
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
  });
  return child as unknown as ChildProcess;
}

describe("git command trace", () => {
  const tempDirectories: string[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(
      tempDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
    );
  });

  it("writes one asynchronous settlement record for a real git process", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-git-trace-"));
    tempDirectories.push(directory);
    const tracePath = path.join(directory, "git.jsonl");
    vi.stubEnv("PASEO_GIT_TRACE_FILE", tracePath);

    await runGitCommand(["--version"], { cwd: directory });
    await flushGitCommandTrace();

    const events = (await readFile(tracePath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "git_command",
      event: "settled",
      args: ["--version"],
      cwd: directory,
      queue: {
        submitted: { active: 0, pending: 0 },
        started: expect.objectContaining({
          active: expect.any(Number),
          pending: expect.any(Number),
        }),
      },
      queueWaitMs: expect.any(Number),
      spawnCallMs: expect.any(Number),
      pid: expect.any(Number),
      outcome: "closed",
      exitCode: 0,
      signal: null,
      durationMs: expect.any(Number),
    });
  });

  it("records the pid of a proxied child that closes as soon as it spawns", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-git-trace-fast-exit-"));
    tempDirectories.push(directory);
    const tracePath = path.join(directory, "git-fast-exit.jsonl");
    vi.stubEnv("PASEO_GIT_TRACE_FILE", tracePath);

    setProcessSpawnBackend({
      ...createProcessLauncher({ mode: "direct" }),
      spawn: () => spawnProxiedChildThatClosesImmediately(4242),
    });
    try {
      await runGitCommand(["--version"], { cwd: directory });
    } finally {
      setProcessSpawnBackend(null);
    }
    await flushGitCommandTrace();

    const events = (await readFile(tracePath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event: "settled", pid: 4242, outcome: "closed" });
  });

  it.runIf(process.platform === "linux")(
    "records the spawned pid on the async spawn event when the proxy process launcher is active",
    async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "paseo-git-trace-proxy-"));
      tempDirectories.push(directory);
      const tracePath = path.join(directory, "git-proxy.jsonl");
      vi.stubEnv("PASEO_GIT_TRACE_FILE", tracePath);

      const launcher = createProcessLauncher({ mode: "proxy" });
      await launcher.start();
      setProcessSpawnBackend(launcher);
      try {
        await runGitCommand(["--version"], { cwd: directory });
      } finally {
        setProcessSpawnBackend(null);
        await launcher.close();
      }
      await flushGitCommandTrace();

      const events = (await readFile(tracePath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        kind: "git_command",
        event: "settled",
        pid: expect.any(Number),
        outcome: "closed",
        exitCode: 0,
      });
    },
  );
});
