import { afterEach, describe, expect, it } from "vitest";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { isPlatform } from "../test-utils/platform.js";
import { workerFrameCodecSnippet } from "./test-utils/worker-frame-fixture.js";
import { classifyTerminalProgramProcess } from "./terminal-worker-ownership.js";
import { currentBootId } from "../server/pid-lock.js";
import {
  collectDescendants,
  createTerminalWorkerProcessInspector,
  getProcessTableIndex,
  type ProcessTableEntry,
  type TerminalWorkerProcessInspector,
} from "./terminal-worker-processes.js";
import { TerminalCleanupNotConfirmedError } from "./terminal-cleanup-error.js";
import {
  collectTerminalCleanupCandidates,
  readUnconfirmedTerminalCleanup,
  reapTerminalWorkers,
  retryUnconfirmedTerminalCleanup,
} from "./terminal-worker-reaper.js";
import {
  readTerminalWorkerRecord,
  terminalCleanupRecordPath,
  terminalWorkerDirectory,
  writeTerminalWorkerRecord,
  writeTerminalCleanupRecord,
  type TerminalWorkerRecord,
} from "./terminal-worker-record.js";

// Real throwaway processes stand in for workers and terminal programs, so every signal the
// reaper sends lands on a process this test started. Nothing here uses invented pids.

const inspector = createTerminalWorkerProcessInspector();
const children: ChildProcess[] = [];
const extraPids: number[] = [];
const temporaryDirs: string[] = [];

function spawnIdle(
  script = "setInterval(() => {}, 1e9)",
  env: NodeJS.ProcessEnv = process.env,
): ChildProcess {
  const child = spawn(process.execPath, ["-e", script], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
    env,
  });
  children.push(child);
  return child;
}

// A program with one child of its own in a separate process group, so only the descendant walk
// (not the program's group kill) can reach it.
async function spawnProgramWithChild(): Promise<{ program: ChildProcess; childPid: number }> {
  const program = spawnIdle(`
    const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1e9)"], { stdio: "ignore", detached: true });
    process.stdout.write(String(child.pid) + "\\n");
    setInterval(() => {}, 1e9);
  `);
  const childPid = await new Promise<number>((resolve) => {
    program.stdout!.once("data", (chunk: Buffer) => resolve(Number(chunk.toString().trim())));
  });
  extraPids.push(childPid);
  return { program, childPid };
}

async function birthOf(pid: number): Promise<string> {
  const inspection = await inspector.inspect(pid);
  if (inspection.status !== "alive" || !inspection.snapshot.startedAt) {
    throw new Error(`cannot read birth time of ${pid}`);
  }
  return inspection.snapshot.startedAt;
}

async function goneProcessPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((resolve) => child.once("exit", resolve));
  return child.pid!;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilGone(pid: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (isAlive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// A member of the terminal "t1" carries its id, as every program a terminal starts does.
function terminalEnv(terminalId: string): NodeJS.ProcessEnv {
  return { ...process.env, PASEO_TERMINAL_ID: terminalId };
}

// A process's start environment: /proc where the real inspector reads it (Linux), `ps -E` on
// macOS, whose real inspector has no session walk and so never reads one.
function readEnvironment(pid: number): Promise<string[] | null> {
  if (process.platform === "linux") return inspector.readEnvironment(pid);
  return new Promise((resolve) => {
    execFile("ps", ["-E", "-ww", "-o", "command=", "-p", String(pid)], (error, stdout) => {
      resolve(error ? null : stdout.trim().split(/\s+/));
    });
  });
}

// The real process table as a Linux `ps` would print it for one session: `memberPid` belongs to
// the session `sessionId` led, and every other process to none this test knows. macOS `ps` has
// no session column, so this is the only way to run the Linux branch here; the member is a real
// process the test started. `reusedRoot` adds a process that took the session id's pid.
function withSessionMember(input: {
  memberPid: number;
  sessionId: number;
  reusedRoot?: boolean;
  environmentUnreadable?: boolean;
}): TerminalWorkerProcessInspector {
  return {
    reportsSessions: true,
    reportsBirthTimes: true,
    inspect: (pid) => inspector.inspect(pid),
    listProcesses: async () => {
      // A fresh snapshot each call, so it is rewritten in place.
      const snapshot = await inspector.listProcesses();
      for (const entry of snapshot) {
        entry.sessionId = entry.pid === input.memberPid ? input.sessionId : null;
      }
      if (input.reusedRoot) {
        snapshot.push({
          pid: input.sessionId,
          ppid: 1,
          startedAt: "Fri Jan  1 00:00:00 2100",
          sessionId: input.sessionId,
        });
      }
      return snapshot;
    },
    readEnvironment: (pid) =>
      input.environmentUnreadable
        ? Promise.reject(new Error("permission denied"))
        : readEnvironment(pid),
  };
}

// A record this process cannot open until another thread restores it, the way a worker's
// rename over its record ends a Windows sharing violation. The thread waits for `release()`, then
// restores the record while this thread is still inside the (synchronous) record read.
async function unreadableUntilReleased(
  recordPath: string,
): Promise<{ release: () => void; restored: Promise<void> }> {
  chmodSync(recordPath, 0);
  const signal = new Int32Array(new SharedArrayBuffer(8));
  const thread = new Worker(
    `
    const { parentPort, workerData } = require("node:worker_threads");
    const signal = new Int32Array(workerData.signal);
    parentPort.postMessage("ready");
    Atomics.wait(signal, 0, 0);
    Atomics.wait(signal, 1, 0, 30);
    require("node:fs").chmodSync(workerData.recordPath, 0o600);
    `,
    { eval: true, workerData: { recordPath, signal: signal.buffer } },
  );
  await new Promise((resolve) => thread.once("message", resolve));
  const restored = new Promise<void>((resolve, reject) => {
    thread.once("exit", () => resolve());
    thread.once("error", reject);
  });
  return {
    release: () => {
      Atomics.store(signal, 0, 1);
      Atomics.notify(signal, 0);
    },
    restored,
  };
}

function makeHome(): string {
  const home = mkdtempSync(path.join(tmpdir(), "tw-reaper-"));
  temporaryDirs.push(home);
  return home;
}

function writeRecord(
  home: string,
  input: Partial<TerminalWorkerRecord> & Pick<TerminalWorkerRecord, "pid">,
): string {
  const record: TerminalWorkerRecord = {
    recordId: "record-under-test",
    bootId: currentBootId(),
    createdAt: new Date().toISOString(),
    identity: {
      startedAt: "Thu Jan  1 00:00:00 1970",
      commandLine: "node terminal-worker --paseo-terminal-worker record-under-test",
    },
    protocolVersion: 1,
    paseoVersion: "0.0.0-test",
    socketPath: path.join(home, "missing.sock"),
    secret: "not-a-real-secret",
    terminals: [],
    ...input,
  };
  return writeTerminalWorkerRecord(home, record);
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.pid && isAlive(child.pid)) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }
  }
  for (const pid of extraPids.splice(0)) {
    if (isAlive(pid)) process.kill(pid, "SIGKILL");
  }
  for (const dir of temporaryDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe.skipIf(isPlatform("win32"))("terminal worker reaper", () => {
  it("ends the programs a dead worker left, and their children, then retires the record", async () => {
    const home = makeHome();
    const { program, childPid } = await spawnProgramWithChild();
    const recordPath = writeRecord(home, {
      pid: await goneProcessPid(),
      terminals: [{ id: "t1", pid: program.pid!, startedAt: await birthOf(program.pid!) }],
    });

    const result = await reapTerminalWorkers({ paseoHome: home, inspector });

    await waitUntilGone(program.pid!);
    await waitUntilGone(childPid);
    expect(isAlive(program.pid!)).toBe(false);
    expect(isAlive(childPid)).toBe(false);
    expect(result.signaled).toEqual(expect.arrayContaining([program.pid!, childPid]));
    expect(existsSync(recordPath)).toBe(false);
  });

  it("never signals a live process that reuses the worker pid, but still ends its programs", async () => {
    const home = makeHome();
    const reusedWorkerPid = spawnIdle().pid!;
    const program = spawnIdle();
    writeRecord(home, {
      pid: reusedWorkerPid,
      terminals: [{ id: "t1", pid: program.pid!, startedAt: await birthOf(program.pid!) }],
    });

    const result = await reapTerminalWorkers({ paseoHome: home, inspector });

    await waitUntilGone(program.pid!);
    expect(isAlive(program.pid!)).toBe(false);
    expect(isAlive(reusedWorkerPid)).toBe(true);
    expect(result.signaled).not.toContain(reusedWorkerPid);
  });

  it("leaves a program alive when its pid now belongs to a process with another birth time", async () => {
    const home = makeHome();
    const unrelated = spawnIdle();
    const original = { id: "t1", pid: unrelated.pid!, startedAt: "Thu Jan  1 00:00:00 1970" };
    const recordPath = writeRecord(home, {
      pid: await goneProcessPid(),
      terminals: [original],
    });

    await reapTerminalWorkers({ paseoHome: home, inspector, gracefulMs: 0 });

    expect(isAlive(unrelated.pid!)).toBe(true);
    // Completion means the recorded process is gone, even if its PID is occupied.
    await expect
      .poll(
        async () =>
          !isAlive(original.pid) ||
          classifyTerminalProgramProcess(original, await inspector.inspect(original.pid)).status ===
            "unrelated",
        { timeout: 10000 },
      )
      .toBe(true);
    expect(existsSync(recordPath)).toBe(false);
    expect(
      classifyTerminalProgramProcess(original, await inspector.inspect(original.pid)),
    ).toMatchObject({ status: "unrelated" });
  });

  it("retires a record from an earlier boot without signaling anything it names", async () => {
    const home = makeHome();
    const program = spawnIdle();
    const recordPath = writeRecord(home, {
      pid: spawnIdle().pid!,
      bootId: null,
      createdAt: "2000-01-01T00:00:00.000Z",
      terminals: [{ id: "t1", pid: program.pid!, startedAt: await birthOf(program.pid!) }],
    });

    await reapTerminalWorkers({ paseoHome: home, inspector });

    expect(isAlive(program.pid!)).toBe(true);
    expect(existsSync(recordPath)).toBe(false);
  });

  it("keeps a record of what it could not inspect and reports cleanup unconfirmed", async () => {
    const home = makeHome();
    const uninspectable = spawnIdle();
    const killable = spawnIdle();
    const failing: TerminalWorkerProcessInspector = {
      reportsSessions: inspector.reportsSessions,
      reportsBirthTimes: inspector.reportsBirthTimes,
      inspect: (pid) =>
        pid === uninspectable.pid
          ? Promise.resolve({ status: "error", error: new Error("ps unavailable") })
          : inspector.inspect(pid),
      listProcesses: () => inspector.listProcesses(),
      readEnvironment: (pid) => inspector.readEnvironment(pid),
    };
    const workerPid = await goneProcessPid();
    const recordPath = writeRecord(home, {
      pid: workerPid,
      terminals: [
        { id: "t1", pid: uninspectable.pid!, startedAt: await birthOf(uninspectable.pid!) },
        { id: "t2", pid: killable.pid!, startedAt: await birthOf(killable.pid!) },
      ],
    });

    let caught: unknown;
    try {
      await reapTerminalWorkers({ paseoHome: home, inspector: failing, confirmMs: 500 });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(TerminalCleanupNotConfirmedError);
    expect((caught as TerminalCleanupNotConfirmedError).unresolved).toEqual([
      expect.objectContaining({ pid: uninspectable.pid, reason: "inspection failed" }),
    ]);
    await waitUntilGone(killable.pid!);
    expect(isAlive(killable.pid!)).toBe(false);
    expect(isAlive(uninspectable.pid!)).toBe(true);
    // The closing state goes to the cleanup record; the worker's own record is left as it was.
    const kept = await readTerminalWorkerRecord(
      terminalCleanupRecordPath(home, "record-under-test"),
    );
    expect(kept.pid).toBe(workerPid);
    expect(kept.closing?.unresolved.length).toBeGreaterThan(0);
    expect(kept.terminals.map((entry) => entry.pid)).toEqual([uninspectable.pid]);
    expect((await readTerminalWorkerRecord(recordPath)).closing).toBeUndefined();
  });

  it("ends a session member its gone terminal program left behind, where sessions are reported", async () => {
    const home = makeHome();
    const member = spawnIdle(undefined, terminalEnv("t1"));
    const goneProgramPid = await goneProcessPid();
    const recordPath = writeRecord(home, {
      pid: await goneProcessPid(),
      terminals: [{ id: "t1", pid: goneProgramPid, startedAt: await birthOf(process.pid) }],
    });

    const result = await reapTerminalWorkers({
      paseoHome: home,
      inspector: withSessionMember({ memberPid: member.pid!, sessionId: goneProgramPid }),
    });

    await waitUntilGone(member.pid!);
    expect(isAlive(member.pid!)).toBe(false);
    expect(result.signaled).toContain(member.pid);
    expect(existsSync(recordPath)).toBe(false);
  });

  it("leaves alive a later session that reuses a gone terminal program's session id", async () => {
    const home = makeHome();
    // Born after the recorded program, as any member of a later session is; only the missing
    // terminal id tells it apart.
    const member = spawnIdle(undefined, terminalEnv("another-terminal"));
    const goneProgramPid = await goneProcessPid();
    const recordPath = writeRecord(home, {
      pid: await goneProcessPid(),
      terminals: [{ id: "t1", pid: goneProgramPid, startedAt: "Thu Jan  1 00:00:00 1970" }],
    });

    const result = await reapTerminalWorkers({
      paseoHome: home,
      inspector: withSessionMember({ memberPid: member.pid!, sessionId: goneProgramPid }),
    });

    expect(isAlive(member.pid!)).toBe(true);
    expect(result.signaled).toEqual([]);
    expect(existsSync(recordPath)).toBe(false);
  });

  it("signals no session member it cannot identify, and keeps the cleanup unconfirmed", async () => {
    const home = makeHome();
    const member = spawnIdle(undefined, terminalEnv("t1"));
    const goneProgramPid = await goneProcessPid();
    writeRecord(home, {
      pid: await goneProcessPid(),
      terminals: [{ id: "t1", pid: goneProgramPid, startedAt: "Thu Jan  1 00:00:00 1970" }],
    });

    await expect(
      reapTerminalWorkers({
        paseoHome: home,
        inspector: withSessionMember({
          memberPid: member.pid!,
          sessionId: goneProgramPid,
          environmentUnreadable: true,
        }),
      }),
    ).rejects.toBeInstanceOf(TerminalCleanupNotConfirmedError);

    expect(isAlive(member.pid!)).toBe(true);
    expect(await readUnconfirmedTerminalCleanup(home)).toEqual([
      expect.objectContaining({ pid: goneProgramPid, reason: "inspection failed" }),
    ]);
  });

  it("signals no session member whose environment carries no terminal id, and keeps the cleanup unconfirmed", async () => {
    const home = makeHome();
    // A job started with a scrubbed environment (`env -i`) carries no terminal id at all: it
    // may still be this terminal's, so it is neither signaled nor dismissed as unrelated.
    const member = spawnIdle(undefined, {});
    const goneProgramPid = await goneProcessPid();
    writeRecord(home, {
      pid: await goneProcessPid(),
      terminals: [{ id: "t1", pid: goneProgramPid, startedAt: "Thu Jan  1 00:00:00 1970" }],
    });
    const scrubbedMember = withSessionMember({ memberPid: member.pid!, sessionId: goneProgramPid });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(
        reapTerminalWorkers({ paseoHome: home, inspector: scrubbedMember }),
      ).rejects.toBeInstanceOf(TerminalCleanupNotConfirmedError);
      expect(isAlive(member.pid!)).toBe(true);
      expect(await readUnconfirmedTerminalCleanup(home)).toEqual([
        expect.objectContaining({
          pid: goneProgramPid,
          reason: "inspection failed",
          detail: expect.stringContaining(`session member ${member.pid}`),
        }),
      ]);
    }
    expect(existsSync(terminalCleanupRecordPath(home, "record-under-test"))).toBe(true);
  });

  it("does not walk a gone terminal program's pid that another process took before the table was read", async () => {
    const home = makeHome();
    const member = spawnIdle(undefined, terminalEnv("t1"));
    const goneProgramPid = await goneProcessPid();
    writeRecord(home, {
      pid: await goneProcessPid(),
      terminals: [{ id: "t1", pid: goneProgramPid, startedAt: "Thu Jan  1 00:00:00 1970" }],
    });

    const result = await reapTerminalWorkers({
      paseoHome: home,
      inspector: withSessionMember({
        memberPid: member.pid!,
        sessionId: goneProgramPid,
        reusedRoot: true,
      }),
    });

    expect(isAlive(member.pid!)).toBe(true);
    expect(result.signaled).toEqual([]);
  });

  // A kill cleanup that meets an unreadable worker record cannot check what it names and
  // leaves nothing else behind, so status and retry must keep reporting it after a respawn.
  it.each([
    ["cleanup", (home: string) => terminalCleanupRecordPath(home, "record-under-test")],
    ["worker", (home: string) => path.join(terminalWorkerDirectory(home), "4242.json")],
  ])("never reports an unreadable %s record as finished", async (_kind, recordPathIn) => {
    const home = makeHome();
    mkdirSync(terminalWorkerDirectory(home), { recursive: true });
    const unreadablePath = recordPathIn(home);
    writeFileSync(unreadablePath, "{ not json");

    for (const attempt of [
      async () => await readUnconfirmedTerminalCleanup(home),
      () => retryUnconfirmedTerminalCleanup(home),
      () => reapTerminalWorkers({ paseoHome: home, inspector }),
    ]) {
      let caught: unknown;
      try {
        await attempt();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TerminalCleanupNotConfirmedError);
      expect((caught as TerminalCleanupNotConfirmedError).unreadableRecords).toEqual([
        expect.objectContaining({ path: unreadablePath }),
      ]);
    }
    expect(existsSync(unreadablePath)).toBe(true);
  });

  it("signals nothing while the process table cannot be read, so a retry still ends the children", async () => {
    const home = makeHome();
    const { program, childPid } = await spawnProgramWithChild();
    const recordPath = writeRecord(home, {
      pid: await goneProcessPid(),
      terminals: [{ id: "t1", pid: program.pid!, startedAt: await birthOf(program.pid!) }],
    });
    const tableUnavailable: TerminalWorkerProcessInspector = {
      reportsSessions: inspector.reportsSessions,
      reportsBirthTimes: inspector.reportsBirthTimes,
      inspect: (pid) => inspector.inspect(pid),
      listProcesses: () => Promise.reject(new Error("ps timed out")),
      readEnvironment: (pid) => inspector.readEnvironment(pid),
    };

    await expect(
      reapTerminalWorkers({ paseoHome: home, inspector: tableUnavailable }),
    ).rejects.toBeInstanceOf(TerminalCleanupNotConfirmedError);

    expect(isAlive(program.pid!)).toBe(true);
    expect(isAlive(childPid)).toBe(true);
    const kept = await readTerminalWorkerRecord(
      terminalCleanupRecordPath(home, "record-under-test"),
    );
    expect(kept.closing?.unresolved.length).toBeGreaterThan(0);
    expect(kept.terminals.map((entry) => entry.pid)).toEqual([program.pid]);

    const retry = await reapTerminalWorkers({ paseoHome: home, inspector, gracefulMs: 0 });

    await waitUntilGone(program.pid!);
    await waitUntilGone(childPid);
    expect(isAlive(program.pid!)).toBe(false);
    expect(isAlive(childPid)).toBe(false);
    expect(retry.signaled).toEqual(expect.arrayContaining([program.pid!, childPid]));
    expect(existsSync(recordPath)).toBe(false);
    expect(existsSync(terminalCleanupRecordPath(home, "record-under-test"))).toBe(false);
  });

  it("escalates to SIGKILL a program that ignores SIGHUP and SIGTERM", async () => {
    const home = makeHome();
    const stubborn = spawnIdle(`
      process.on("SIGHUP", () => {});
      process.on("SIGTERM", () => {});
      setInterval(() => {}, 1e9);
    `);
    writeRecord(home, {
      pid: await goneProcessPid(),
      terminals: [{ id: "t1", pid: stubborn.pid!, startedAt: await birthOf(stubborn.pid!) }],
    });

    await reapTerminalWorkers({ paseoHome: home, inspector });

    await waitUntilGone(stubborn.pid!);
    expect(isAlive(stubborn.pid!)).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)(
    "keeps the daemon event loop responsive while status retries an unreadable record",
    async () => {
      const home = makeHome();
      const recordPath = writeRecord(home, { pid: process.pid });
      chmodSync(recordPath, 0);
      let serviced = false;
      setImmediate(() => {
        serviced = true;
      });
      try {
        await expect(
          Promise.resolve().then(() => readUnconfirmedTerminalCleanup(home)),
        ).rejects.toBeInstanceOf(TerminalCleanupNotConfirmedError);
        expect(serviced).toBe(true);
      } finally {
        chmodSync(recordPath, 0o600);
      }
    },
  );

  // chmod cannot make a file unreadable to root.
  describe.skipIf(process.getuid?.() === 0)("a record that cannot be opened for a moment", () => {
    // The reaper signals a worker only once its socket accepts, so wait for the listen.
    async function spawnListeningWorker(socketPath: string): Promise<ChildProcess> {
      const worker = spawn(
        process.execPath,
        [
          "-e",
          `require("node:net").createServer(() => {}).listen(${JSON.stringify(socketPath)}, () => process.stdout.write("listening\\n"));setInterval(() => {}, 1e9)`,
          "--",
          "--paseo-terminal-worker",
          "record-under-test",
        ],
        { detached: true, stdio: ["ignore", "pipe", "ignore"] },
      );
      children.push(worker);
      await new Promise((resolve) => worker.stdout!.once("data", resolve));
      return worker;
    }

    it("still ends a live worker it names, then retires the record", async () => {
      const home = makeHome();
      const worker = await spawnListeningWorker(path.join(home, "live-record-under-test.sock"));
      const recordPath = writeRecord(home, {
        pid: worker.pid!,
        socketPath: path.join(home, "live-record-under-test.sock"),
        identity: {
          startedAt: await birthOf(worker.pid!),
          commandLine: "node -e --paseo-terminal-worker record-under-test",
        },
      });
      const record = await unreadableUntilReleased(recordPath);

      record.release();
      const result = await reapTerminalWorkers({ paseoHome: home, inspector, gracefulMs: 0 });
      await record.restored;

      await waitUntilGone(worker.pid!);
      expect(isAlive(worker.pid!)).toBe(false);
      expect(result.signaled).toContain(worker.pid!);
      expect(existsSync(recordPath)).toBe(false);
    });

    it("confirms the cleanup of a worker that already exited, then retires the record", async () => {
      const home = makeHome();
      const program = spawnIdle();
      const recordPath = writeRecord(home, {
        pid: await goneProcessPid(),
        terminals: [{ id: "t1", pid: program.pid!, startedAt: await birthOf(program.pid!) }],
      });
      const record = await unreadableUntilReleased(recordPath);

      record.release();
      const result = await reapTerminalWorkers({ paseoHome: home, inspector, gracefulMs: 0 });
      await record.restored;

      await waitUntilGone(program.pid!);
      expect(isAlive(program.pid!)).toBe(false);
      expect(result.retired).toBe(1);
      expect(existsSync(recordPath)).toBe(false);
    });

    it("still reports a record that stays unreadable, and signals nothing it names", async () => {
      const home = makeHome();
      const worker = await spawnListeningWorker(path.join(home, "live-record-under-test.sock"));
      const recordPath = writeRecord(home, {
        pid: worker.pid!,
        socketPath: path.join(home, "live-record-under-test.sock"),
        identity: {
          startedAt: await birthOf(worker.pid!),
          commandLine: "node -e --paseo-terminal-worker record-under-test",
        },
      });
      chmodSync(recordPath, 0);

      let caught: unknown;
      try {
        await reapTerminalWorkers({ paseoHome: home, inspector, gracefulMs: 0 });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(TerminalCleanupNotConfirmedError);
      expect((caught as TerminalCleanupNotConfirmedError).unreadableRecords).toEqual([
        expect.objectContaining({ path: recordPath, error: expect.stringContaining("EACCES") }),
      ]);
      expect(isAlive(worker.pid!)).toBe(true);
      chmodSync(recordPath, 0o600);
      expect(existsSync(recordPath)).toBe(true);
    });
  });
});

// Real sockets identify workers on every platform, independently of program birth times.
describe("terminal worker reaper without process identity", () => {
  const noIdentity = createTerminalWorkerProcessInspector();

  // A live process standing in for a worker that cannot answer: it listens on the record's
  // socket and never replies to the hello.
  async function spawnSilentListener(socketPath: string): Promise<ChildProcess> {
    const listener = spawnIdle(`
      require("node:net").createServer(() => {}).listen(${JSON.stringify(socketPath)}, () => {
        process.stdout.write("listening\\n");
      });
    `);
    await new Promise((resolve) => listener.stdout!.once("data", resolve));
    return listener;
  }

  it("retires the record of a gone worker and its gone programs without the identity query", async () => {
    const home = makeHome();
    const recordPath = writeRecord(home, {
      pid: await goneProcessPid(),
      terminals: [{ id: "t1", pid: await goneProcessPid(), startedAt: null }],
    });

    const result = await reapTerminalWorkers({ paseoHome: home, inspector: noIdentity });

    expect(result).toEqual({ records: 1, retired: 1, signaled: [] });
    expect(existsSync(recordPath)).toBe(false);
  });

  it("does not kill a newer legacy worker when a stale cleanup secret is rejected", async () => {
    const home = makeHome();
    const socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\paseo-legacy-${Date.now()}`
        : path.join(home, "legacy.sock");
    const listener = spawnIdle(`
      require("node:net").createServer(socket => socket.on("data", () => socket.destroy())).listen(${JSON.stringify(socketPath)}, () => process.stdout.write("ready"));
    `);
    await new Promise((resolve) => listener.stdout!.once("data", resolve));
    const stalePath = writeRecord(home, { pid: listener.pid!, socketPath, secret: "stale-secret" });
    const stale = await readTerminalWorkerRecord(stalePath);
    const cleanupPath = await writeTerminalCleanupRecord(home, {
      ...stale,
      closing: {
        unresolved: [
          { pid: listener.pid!, role: "worker", reason: "still alive", detail: "old cleanup" },
        ],
      },
    });
    writeRecord(home, {
      pid: listener.pid!,
      recordId: "newer-worker",
      socketPath,
      secret: "new-secret",
    });
    await expect(
      reapTerminalWorkers({
        paseoHome: home,
        gracefulMs: 0,
        confirmMs: 50,
        recordPaths: [cleanupPath],
      }),
    ).rejects.toBeInstanceOf(TerminalCleanupNotConfirmedError);
    expect(isAlive(listener.pid!)).toBe(true);
  });

  it("force kills a worker whose socket accepts but never answers", async () => {
    const home = makeHome();
    const socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\paseo-test-${Date.now()}-record-under-test`
        : path.join(home, "w-record-under-test.sock");
    const listener = await spawnSilentListener(socketPath);
    writeRecord(home, {
      pid: listener.pid!,
      socketPath,
    });

    const result = await reapTerminalWorkers({
      paseoHome: home,
      inspector: noIdentity,
      gracefulMs: 300,
    });
    expect(result.signaled).toContain(listener.pid);
    await waitUntilGone(listener.pid!);
    expect(isAlive(listener.pid!)).toBe(false);
    expect(await readUnconfirmedTerminalCleanup(home)).toEqual([]);
  });

  it("treats a live unrelated pid with nothing on the worker's socket as another process, signals it never, and retires the record", async () => {
    const home = makeHome();
    const reusedWorkerPid = spawnIdle().pid!;
    const recordPath = writeRecord(home, {
      pid: reusedWorkerPid,
      identity: undefined,
    });

    const result = await reapTerminalWorkers({ paseoHome: home, inspector: noIdentity });

    expect(result).toEqual({ records: 1, retired: 1, signaled: [] });
    expect(isAlive(reusedWorkerPid)).toBe(true);
    expect(existsSync(recordPath)).toBe(false);
  });

  it("force kills a stranded live worker whose socket is refused instead of retiring it unsignaled", async () => {
    const home = makeHome();
    const worker = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1e9)", "--", "--paseo-terminal-worker", "record-under-test"],
      { detached: true, stdio: "ignore" },
    );
    children.push(worker);
    const socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\paseo-test-refused-${Date.now()}-record-under-test`
        : path.join(home, "missing-record-under-test.sock");
    const recordPath = writeRecord(home, {
      pid: worker.pid!,
      socketPath,
      identity: undefined,
    });

    const result = await reapTerminalWorkers({
      paseoHome: home,
      inspector: noIdentity,
      gracefulMs: 0,
    });

    expect(result.signaled).toContain(worker.pid);
    await waitUntilGone(worker.pid!);
    expect(isAlive(worker.pid!)).toBe(false);
    expect(existsSync(recordPath)).toBe(false);
    expect(await readUnconfirmedTerminalCleanup(home)).toEqual([]);
  });

  it("force kills a live owned worker that closes its socket during authentication instead of retiring it unsignaled", async () => {
    const home = makeHome();
    const socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\paseo-test-close-on-auth-${Date.now()}-record-under-test`
        : path.join(home, "close-on-auth-record-under-test.sock");
    const worker = spawn(
      process.execPath,
      [
        "-e",
        `
          const net = require("node:net");
          const server = net.createServer((socket) => {
            socket.on("error", () => {});
            socket.once("data", () => {
              socket.destroy();
              server.close();
            });
          });
          server.listen(${JSON.stringify(socketPath)}, () => process.stdout.write("listening\\n"));
          setInterval(() => {}, 1e9);
        `,
        "--",
        "--paseo-terminal-worker",
        "record-under-test",
      ],
      { detached: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    children.push(worker);
    await new Promise((resolve) => worker.stdout!.once("data", resolve));
    const recordPath = writeRecord(home, {
      pid: worker.pid!,
      socketPath,
      identity: undefined,
    });

    const result = await reapTerminalWorkers({
      paseoHome: home,
      inspector: noIdentity,
      gracefulMs: 300,
    });

    expect(result.signaled).toContain(worker.pid);
    await waitUntilGone(worker.pid!);
    expect(isAlive(worker.pid!)).toBe(false);
    expect(existsSync(recordPath)).toBe(false);
    expect(await readUnconfirmedTerminalCleanup(home)).toEqual([]);
  });

  it("logs a warning and retires an unverified refused-socket record without signaling when process inspection fails", async () => {
    const home = makeHome();
    const live = spawnIdle();
    const socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\paseo-test-unverified-${Date.now()}-record-under-test`
        : path.join(home, "unverified-record-under-test.sock");
    const recordPath = writeRecord(home, {
      pid: live.pid!,
      socketPath,
      identity: undefined,
    });
    const unavailableInspector: TerminalWorkerProcessInspector = {
      reportsSessions: false,
      reportsBirthTimes: false,
      inspect: async () => ({
        status: "error",
        error: new Error("process inspection unavailable"),
      }),
      listProcesses: async () => [],
      readEnvironment: async () => null,
    };
    const logs: Array<{ message: string; fields?: Record<string, unknown> }> = [];

    const result = await reapTerminalWorkers({
      paseoHome: home,
      inspector: unavailableInspector,
      gracefulMs: 200,
      confirmMs: 100,
      log: (message, fields) => logs.push({ message, fields }),
    });

    expect(result).toEqual({ records: 1, retired: 1, signaled: [] });
    expect(isAlive(live.pid!)).toBe(true);
    expect(existsSync(recordPath)).toBe(false);
    expect(await readUnconfirmedTerminalCleanup(home)).toEqual([]);
    expect(logs).toContainEqual(
      expect.objectContaining({
        message: expect.stringContaining("Cannot verify live terminal worker pid"),
        fields: expect.objectContaining({
          pid: live.pid!,
          reason: expect.stringContaining("process inspection unavailable"),
        }),
      }),
    );
  });

  it.each([7, 8, 9, 10])(
    "gracefully shuts down a protocol %i worker socket over its matching frame codec without SIGKILL",
    async (protocolVersion) => {
      const home = makeHome();
      const socketPath =
        process.platform === "win32"
          ? `\\\\.\\pipe\\paseo-test-graceful-v${protocolVersion}-${Date.now()}-record-under-test`
          : path.join(home, `graceful-v${protocolVersion}-record-under-test.sock`);
      const secret = `secret-v${protocolVersion}`;
      const worker = spawn(
        process.execPath,
        [
          "-e",
          `
            const net = require("node:net");
            ${workerFrameCodecSnippet(protocolVersion)}
            const server = net.createServer((socket) => {
              socket.on("error", () => {});
              let buf = Buffer.alloc(0);
              socket.on("data", (chunk) => {
                buf = Buffer.concat([buf, chunk]);
                while (buf.length >= 4) {
                  const len = buf.readUInt32BE(0);
                  if (buf.length < 4 + len) break;
                  const msg = decodePayload(buf.subarray(4, 4 + len));
                  buf = buf.subarray(4 + len);
                  if (msg.type === "hello" && msg.secret === ${JSON.stringify(secret)}) {
                    sendFrame(socket, {
                      type: "helloAck",
                      pid: process.pid,
                      protocolVersion: ${protocolVersion},
                    });
                  } else if (msg.type === "shutdown") {
                    sendFrame(socket, { type: "response", requestId: msg.requestId, ok: true });
                    server.close(() => process.exit(0));
                  }
                }
              });
            });
            server.listen(${JSON.stringify(socketPath)}, () => process.stdout.write("ready\\n"));
            setInterval(() => {}, 1e9);
          `,
          "--",
          "--paseo-terminal-worker",
          "record-under-test",
        ],
        { detached: true, stdio: ["ignore", "pipe", "ignore"] },
      );
      children.push(worker);
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve) => {
          worker.once("exit", (code, signal) => resolve({ code, signal }));
        },
      );
      await new Promise((resolve) => worker.stdout!.once("data", resolve));
      const recordPath = writeRecord(home, {
        pid: worker.pid!,
        protocolVersion,
        socketPath,
        secret,
        identity: undefined,
      });

      const result = await reapTerminalWorkers({
        paseoHome: home,
        inspector: noIdentity,
        gracefulMs: 5_000,
      });

      expect(result).toEqual({ records: 1, retired: 1, signaled: [] });
      // Only the authenticated shutdown handler exits with code 0 and no signal.
      expect(await exited).toEqual({ code: 0, signal: null });
      expect(isAlive(worker.pid!)).toBe(false);
      expect(existsSync(recordPath)).toBe(false);
      expect(await readUnconfirmedTerminalCleanup(home)).toEqual([]);
    },
  );

  it.skipIf(isPlatform("win32"))(
    "never signals a live terminal program recorded without a birth time",
    async () => {
      const home = makeHome();
      const program = spawnIdle();
      writeRecord(home, {
        pid: await goneProcessPid(),
        terminals: [{ id: "t1", pid: program.pid!, startedAt: null }],
      });

      await expect(
        reapTerminalWorkers({ paseoHome: home, inspector, confirmMs: 200 }),
      ).rejects.toBeInstanceOf(TerminalCleanupNotConfirmedError);

      expect(isAlive(program.pid!)).toBe(true);
      expect(await readUnconfirmedTerminalCleanup(home)).toEqual([
        expect.objectContaining({ pid: program.pid!, role: "terminal program" }),
      ]);
    },
  );
});

function baselineCollectDescendants(
  snapshot: readonly ProcessTableEntry[],
  rootPid: number,
): ProcessTableEntry[] {
  const childrenByParent = new Map<number, ProcessTableEntry[]>();
  for (const entry of snapshot) {
    const siblings = childrenByParent.get(entry.ppid) ?? [];
    siblings.push(entry);
    childrenByParent.set(entry.ppid, siblings);
  }
  const found = new Map<number, ProcessTableEntry>();
  const queue = [rootPid];
  for (const entry of snapshot) {
    if (entry.sessionId === rootPid && entry.pid !== rootPid) {
      found.set(entry.pid, entry);
      queue.push(entry.pid);
    }
  }
  while (queue.length > 0) {
    const parent = queue.shift()!;
    for (const child of childrenByParent.get(parent) ?? []) {
      if (child.pid === rootPid || found.has(child.pid)) continue;
      found.set(child.pid, child);
      queue.push(child.pid);
    }
  }
  return Array.from(found.values());
}

describe("collectDescendants and process table index equivalence", () => {
  const birth = "Mon Jan  1 00:00:00 2026";

  it("caches the process table index per snapshot array and preserves first-match byPid semantics", () => {
    const first: ProcessTableEntry = { pid: 100, ppid: 1, startedAt: birth, sessionId: 100 };
    const duplicate: ProcessTableEntry = {
      pid: 100,
      ppid: 1,
      startedAt: "Tue Jan  2 00:00:00 2026",
      sessionId: 100,
    };
    const snapshot: ProcessTableEntry[] = [first, duplicate];

    const idx1 = getProcessTableIndex(snapshot);
    const idx2 = getProcessTableIndex(snapshot);
    const idxOther = getProcessTableIndex([...snapshot]);

    expect(idx1).toBe(idx2);
    expect(idx1).not.toBe(idxOther);
    expect(idx1.byPid.get(100)).toBe(first);
  });

  it("matches baseline exactly on deep process chains", () => {
    const snapshot: ProcessTableEntry[] = [{ pid: 100, ppid: 1, startedAt: birth, sessionId: 100 }];
    for (let i = 1; i <= 250; i += 1) {
      snapshot.push({
        pid: 100 + i,
        ppid: 100 + i - 1,
        startedAt: birth,
        sessionId: i % 5 === 0 ? 100 : 999,
      });
    }
    snapshot.push({ pid: 9999, ppid: 1, startedAt: birth, sessionId: 9999 });

    const actual = collectDescendants(snapshot, 100);
    const expected = baselineCollectDescendants(snapshot, 100);

    expect(actual).toEqual(expected);
    expect(actual).toHaveLength(250);
  });

  it("matches baseline exactly on wide multi-level trees", () => {
    const snapshot: ProcessTableEntry[] = [{ pid: 10, ppid: 1, startedAt: birth, sessionId: null }];
    let nextPid = 100;
    for (let c = 0; c < 40; c += 1) {
      const childPid = nextPid++;
      snapshot.push({ pid: childPid, ppid: 10, startedAt: birth, sessionId: null });
      for (let g = 0; g < 6; g += 1) {
        snapshot.push({ pid: nextPid++, ppid: childPid, startedAt: birth, sessionId: null });
      }
    }
    // Unrelated subtree
    snapshot.push({ pid: 5000, ppid: 1, startedAt: birth, sessionId: null });
    snapshot.push({ pid: 5001, ppid: 5000, startedAt: birth, sessionId: null });

    const actual = collectDescendants(snapshot, 10);
    const expected = baselineCollectDescendants(snapshot, 10);

    expect(actual).toEqual(expected);
    expect(actual).toHaveLength(40 + 40 * 6);
  });

  it("matches baseline exactly for sessionId matches, reparented orphans, and descendants of session members", () => {
    const snapshot: ProcessTableEntry[] = [
      { pid: 500, ppid: 1, startedAt: birth, sessionId: 500 }, // root itself (must be excluded)
      { pid: 501, ppid: 500, startedAt: birth, sessionId: 500 }, // direct child + session member
      { pid: 502, ppid: 1, startedAt: birth, sessionId: 500 }, // reparented orphan in root's session
      { pid: 503, ppid: 502, startedAt: birth, sessionId: 900 }, // child of orphan in a new session
      { pid: 504, ppid: 501, startedAt: birth, sessionId: 901 }, // child of direct child in a new session
      { pid: 505, ppid: 500, startedAt: birth, sessionId: 902 }, // direct child in a new session
      { pid: 600, ppid: 1, startedAt: birth, sessionId: 600 }, // unrelated
    ];

    expect(collectDescendants(snapshot, 500)).toEqual(baselineCollectDescendants(snapshot, 500));
    expect(collectDescendants(snapshot, 500).map((entry) => entry.pid)).toEqual([
      501, 502, 505, 504, 503,
    ]);
  });

  it("matches baseline exactly for missing roots with and without session members", () => {
    const snapshot: ProcessTableEntry[] = [
      { pid: 1, ppid: 0, startedAt: birth, sessionId: 1 },
      { pid: 701, ppid: 1, startedAt: birth, sessionId: 700 },
      { pid: 702, ppid: 701, startedAt: birth, sessionId: 700 },
      { pid: 703, ppid: 702, startedAt: birth, sessionId: 800 },
      { pid: 704, ppid: 700, startedAt: birth, sessionId: 800 },
    ];

    expect(collectDescendants(snapshot, 700)).toEqual(baselineCollectDescendants(snapshot, 700));
    expect(collectDescendants(snapshot, 99999)).toEqual([]);
  });

  it("matches baseline exactly when the process table contains cycles", () => {
    const snapshot: ProcessTableEntry[] = [
      { pid: 10, ppid: 12, startedAt: birth, sessionId: 10 }, // cycle back to root
      { pid: 11, ppid: 10, startedAt: birth, sessionId: 10 },
      { pid: 12, ppid: 11, startedAt: birth, sessionId: 10 },
      { pid: 13, ppid: 13, startedAt: birth, sessionId: 10 }, // self-cycle in session
      { pid: 14, ppid: 15, startedAt: birth, sessionId: 10 }, // 2-node cycle in session
      { pid: 15, ppid: 14, startedAt: birth, sessionId: 99 },
      { pid: 16, ppid: 15, startedAt: birth, sessionId: 99 },
    ];

    const actual = collectDescendants(snapshot, 10);
    const expected = baselineCollectDescendants(snapshot, 10);

    expect(actual).toEqual(expected);
    expect(actual.map((entry) => entry.pid)).not.toContain(10);
    expect(actual.map((entry) => entry.pid)).toEqual([11, 12, 13, 14, 15, 16]);
  });

  it("collectTerminalCleanupCandidates handles live roots, reused pids, missing roots, and session proofs", async () => {
    const birthA = "Mon Jan  1 00:00:00 2026";
    const birthReused = "Tue Jan  2 00:00:00 2026";
    const snapshot: ProcessTableEntry[] = [
      // Live root 1000 with child 1001 and grandchild 1002
      { pid: 1000, ppid: 1, startedAt: birthA, sessionId: 1000 },
      { pid: 1001, ppid: 1000, startedAt: birthA, sessionId: 1000 },
      { pid: 1002, ppid: 1001, startedAt: birthA, sessionId: 1000 },
      // Reused root 2000 (startedAt differs in table) with unrelated child 2001
      { pid: 2000, ppid: 1, startedAt: birthReused, sessionId: 2000 },
      { pid: 2001, ppid: 2000, startedAt: birthReused, sessionId: 2000 },
      // Gone root 3000 (not in table) with 3 session members: owned, unrelated, scrubbed
      { pid: 3001, ppid: 1, startedAt: birthA, sessionId: 3000 },
      { pid: 3002, ppid: 1, startedAt: birthA, sessionId: 3000 },
      { pid: 3003, ppid: 1, startedAt: birthA, sessionId: 3000 },
      // Missing root 4000 with no descendants
    ];

    const mockInspector: TerminalWorkerProcessInspector = {
      reportsSessions: true,
      reportsBirthTimes: true,
      inspect: async (pid) => {
        if (pid === 1000 || pid === 2000) {
          return {
            status: "alive",
            snapshot: { pid, startedAt: birthA, commandLine: "sh" },
          };
        }
        return { status: "not-found" };
      },
      listProcesses: async () => snapshot,
      readEnvironment: async (pid) => {
        if (pid === 3001) return ["PASEO_TERMINAL_ID=t-gone"];
        if (pid === 3002) return ["PASEO_TERMINAL_ID=t-other"];
        if (pid === 3003) return ["PATH=/usr/bin"];
        return null;
      },
    };

    const record: TerminalWorkerRecord = {
      recordId: "test-record",
      bootId: currentBootId(),
      createdAt: new Date().toISOString(),
      identity: { startedAt: birthA, commandLine: "node terminal-worker" },
      protocolVersion: 1,
      paseoVersion: "0.0.0-test",
      socketPath: "/tmp/test.sock",
      secret: "secret",
      pid: 999,
      terminals: [
        { id: "t-live", pid: 1000, startedAt: birthA },
        { id: "t-reused", pid: 2000, startedAt: birthA },
        { id: "t-gone", pid: 3000, startedAt: birthA },
        { id: "t-empty", pid: 4000, startedAt: birthA },
      ],
    };

    const discovery = await collectTerminalCleanupCandidates(record, mockInspector);

    expect(discovery.tableError).toBeNull();
    expect(discovery.candidates.map((c) => c.pid)).toEqual([
      1000, 2000, 3000, 4000, 1001, 1002, 3001,
    ]);
    expect(discovery.candidates.find((c) => c.pid === 3000)?.descendantsUnconfirmed).toContain(
      "session member 3003",
    );
    expect(discovery.candidates.find((c) => c.pid === 1001)?.terminalId).toBe("t-live");
    expect(discovery.candidates.find((c) => c.pid === 3001)?.terminalId).toBe("t-gone");
  });
});
