import { afterEach, describe, expect, it, vi } from "vitest";
import { createInMemoryPtyBackend } from "./pty/testing/in-memory-pty.js";
import { createTerminalManager } from "./terminal-manager.js";
import { createTerminal, TerminalCommandNotFoundError } from "./terminal.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("terminal session with in-memory PTY backend", () => {
  it("handles slow start: pid starts null, then resolves once the program starts", async () => {
    const backend = createInMemoryPtyBackend({ autoStart: false, keepsOwnScreen: true });
    // Release start right after createTerminal enters its wait budget.
    const sessionPromise = createTerminal({
      ptyBackend: backend,
      workspaceId: "ws-mem",
      cwd: "/workspace",
      command: "shell",
    });

    await expect.poll(() => backend.spawns.length, { timeout: 5_000 }).toBe(1);
    const handle = backend.lastSpawn();
    expect(handle.pid).toBeNull();

    handle.start(4321);
    const session = await sessionPromise;
    expect(session.pid).toBe(4321);
    await session.killAndWait();
  });

  it("answers terminal queries via write() before started resolves", async () => {
    const backend = createInMemoryPtyBackend({ autoStart: false, keepsOwnScreen: true });
    const sessionPromise = createTerminal({
      ptyBackend: backend,
      workspaceId: "ws-mem",
      cwd: "/workspace",
      command: "shell",
    });

    await expect.poll(() => backend.spawns.length, { timeout: 5_000 }).toBe(1);
    const handle = backend.lastSpawn();

    // Emit DSR cursor position query while pid is still null and started is pending.
    handle.emitOutput("\x1b[6n");
    expect(handle.written.join("")).toContain("\x1b[1;1R");

    handle.start(5001);
    const session = await sessionPromise;
    await session.killAndWait();
  });

  it("forwards close before start through the session without forcing pid 0 and joins late force-kill", async () => {
    vi.useFakeTimers();
    const backend = createInMemoryPtyBackend({
      autoStart: false,
      keepsOwnScreen: true,
      forceFirst: true,
      exitOnHangUp: false,
    });
    const sessionPromise = createTerminal({
      ptyBackend: backend,
      workspaceId: "ws-mem",
      cwd: "/workspace",
      command: "shell",
    });

    // Advance past createTerminal's 5 s startup budget + 50 ms shell init delay so createTerminal
    // returns while the PTY is still starting with pid === null.
    await vi.advanceTimersByTimeAsync(5_100);
    const session = await sessionPromise;
    const handle = backend.lastSpawn();
    expect(session.pid).toBeNull();
    expect(session.isClosing).toBe(false);

    let signalForceEntered!: () => void;
    const forceEntered = new Promise<void>((resolve) => {
      signalForceEntered = resolve;
    });
    let releaseForce!: () => void;
    const forcePending = new Promise<void>((resolve) => {
      releaseForce = resolve;
    });
    handle.onForce(async () => {
      signalForceEntered();
      await forcePending;
    });

    let closeResolved = false;
    const closeA = (async () => {
      await session.killAndWait({ gracefulTimeoutMs: 2_000, forceTimeoutMs: 500 });
      closeResolved = true;
    })();
    const closeB = session.killAndWait({ gracefulTimeoutMs: 2_000, forceTimeoutMs: 500 });
    session.kill();

    expect(session.isClosing).toBe(true);
    expect(handle.forcePids).toEqual([]);
    expect(handle.hangUpCount).toBe(1);

    // Late start appears and deferred console close emits exit while force is still pending.
    handle.start(7777);
    handle.emitExit({ exitCode: 0, signal: null });
    await forceEntered;
    await vi.advanceTimersByTimeAsync(50);

    expect(handle.forcePids).toEqual([7777]);
    expect(closeResolved).toBe(false);

    releaseForce();
    await Promise.all([closeA, closeB]);
    expect(closeResolved).toBe(true);
    expect(handle.hangUpCount).toBe(1);
    expect(handle.isAlive).toBe(false);
  });

  it("ignores resize throws racing exit while updating the emulator dimensions", async () => {
    const backend = createInMemoryPtyBackend();
    const session = await createTerminal({
      ptyBackend: backend,
      workspaceId: "ws-mem",
      cwd: "/workspace",
      command: "shell",
      rows: 24,
      cols: 80,
    });
    const handle = backend.lastSpawn();
    handle.setResizeError(new Error("ESRCH: process already exited"));

    expect(() => session.send({ type: "resize", rows: 40, cols: 120 })).not.toThrow();
    expect(session.getSize()).toEqual({ rows: 40, cols: 120 });

    handle.emitExit({ exitCode: 0, signal: null });
    await session.killAndWait();
  });

  it("delivers trailing output before exit and preserves it in exitInfo.lastOutputLines", async () => {
    const backend = createInMemoryPtyBackend();
    const session = await createTerminal({
      ptyBackend: backend,
      workspaceId: "ws-mem",
      cwd: "/workspace",
      command: "build",
    });
    const handle = backend.lastSpawn();
    const exits: Array<{ exitCode: number | null; lastOutputLines: string[] }> = [];
    session.onExit((info) => {
      exits.push({ exitCode: info.exitCode, lastOutputLines: info.lastOutputLines });
    });

    handle.emitOutput("step 1\r\nfinal error line\r\n");
    handle.emitExit({ exitCode: 2, signal: null });
    // Post-exit output is ignored by the PTY lifecycle.
    handle.emitOutput("should not appear\r\n");

    expect(exits).toHaveLength(1);
    expect(exits[0].exitCode).toBe(2);
    expect(exits[0].lastOutputLines).toContain("final error line");
    expect(exits[0].lastOutputLines).not.toContain("should not appear");
  });

  it("honors keepsOwnScreen capability without platform checks when growing rows", async () => {
    async function measureRetainedHistory(keepsOwnScreen: boolean): Promise<{
      before: number;
      after: number;
    }> {
      const backend = createInMemoryPtyBackend({ keepsOwnScreen });
      const session = await createTerminal({
        ptyBackend: backend,
        workspaceId: "ws-mem",
        cwd: "/workspace",
        command: "shell",
        rows: 4,
        cols: 40,
      });
      const handle = backend.lastSpawn();
      const lines = Array.from({ length: 20 }, (_, i) => `line-${i}\r\n`).join("");
      handle.emitOutput(lines);

      const before = session.serializeReplay().metadata.retainedHistoryLines;
      session.send({ type: "resize", rows: 12, cols: 40 });
      const after = session.serializeReplay().metadata.retainedHistoryLines;
      await session.killAndWait();
      return { before, after };
    }

    const pullsHistory = await measureRetainedHistory(false);
    expect(pullsHistory.after).toBe(pullsHistory.before - 8);

    const keepsHistory = await measureRetainedHistory(true);
    expect(keepsHistory.after).toBeGreaterThanOrEqual(keepsHistory.before);
  });

  it("translates spawn ENOENT into TerminalCommandNotFoundError through TerminalManager", async () => {
    const backend = createInMemoryPtyBackend({
      onSpawn(handle) {
        const error = new Error(`spawn ${handle.request.command} ENOENT`) as NodeJS.ErrnoException;
        error.code = "ENOENT";
        throw error;
      },
    });
    const manager = createTerminalManager({ ptyBackend: backend });

    await expect(
      manager.createTerminal({
        cwd: "/workspace",
        workspaceId: "ws-mem",
        command: "missing-cli",
      }),
    ).rejects.toThrow(TerminalCommandNotFoundError);
    expect(await manager.getTerminals("/workspace")).toHaveLength(0);
  });
});
