import { describe, expect, it } from "vitest";
import { createPty, type PtyDriver, type PtyDriverEvents, type PtyExit } from "./lifecycle.js";

function createTestDriver(
  options: {
    initialPid?: number | null;
    forceFirst?: boolean;
    onForce?: (pid: number, events: PtyDriverEvents) => Promise<void> | void;
    onHangUp?: (events: PtyDriverEvents) => void;
    onResize?: (cols: number, rows: number) => void;
  } = {},
) {
  let pid: number | null = options.initialPid ?? null;
  let resolveStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });
  let driverEvents!: PtyDriverEvents;
  const callOrder: string[] = [];
  let hangUpCount = 0;
  const forcedPids: number[] = [];
  const writes: string[] = [];

  const open = (events: PtyDriverEvents): PtyDriver => {
    driverEvents = events;
    return {
      pid: () => pid,
      started,
      forceFirst: options.forceFirst ?? false,
      write(data) {
        writes.push(data);
      },
      resize(cols, rows) {
        options.onResize?.(cols, rows);
      },
      hangUp() {
        hangUpCount += 1;
        callOrder.push("hangUp");
        options.onHangUp?.(events);
      },
      async force(targetPid) {
        forcedPids.push(targetPid);
        callOrder.push(`force:${targetPid}`);
        await options.onForce?.(targetPid, events);
      },
    };
  };

  return {
    open,
    callOrder,
    writes,
    forcedPids,
    get hangUpCount() {
      return hangUpCount;
    },
    setPid(nextPid: number | null) {
      pid = nextPid;
    },
    resolveStart(nextPid: number) {
      pid = nextPid;
      resolveStarted();
    },
    emitOutput(data: string) {
      driverEvents.output(data);
    },
    emitExit(exit: PtyExit) {
      driverEvents.exit(exit);
    },
  };
}

describe("PTY lifecycle state machine", () => {
  it("normalizes pid 0 to null and resolves started when a positive pid arrives", async () => {
    const driver = createTestDriver({ initialPid: 0 });
    const pty = createPty(
      {
        command: "sh",
        args: [],
        cwd: "/tmp",
        env: {},
        cols: 80,
        rows: 24,
        onOutput: () => {},
        onExit: () => {},
      },
      driver.open,
    );

    expect(pty.pid).toBeNull();
    pty.write("early-reply");
    expect(driver.writes).toEqual(["early-reply"]);

    driver.resolveStart(4321);
    await pty.started;
    expect(pty.pid).toBe(4321);
  });

  it("defers synchronous callbacks emitted during spawn until after spawn returns", async () => {
    const events: string[] = [];
    let returned = false;

    const pty = createPty(
      {
        command: "sh",
        args: [],
        cwd: "/tmp",
        env: {},
        cols: 80,
        rows: 24,
        onOutput(data) {
          events.push(`out:${returned}:${data}`);
        },
        onExit(exit) {
          events.push(`exit:${returned}:${exit.exitCode}`);
        },
      },
      (driverEvents) => {
        driverEvents.output("hello");
        driverEvents.exit({ exitCode: 7, signal: null });
        return {
          pid: () => 100,
          started: Promise.resolve(),
          forceFirst: false,
          write: () => {},
          resize: () => {},
          hangUp: () => {},
          force: async () => {},
        };
      },
    );
    returned = true;

    expect(events).toEqual([]);
    await pty.started;
    await Promise.resolve();
    expect(events).toEqual(["out:true:hello", "exit:true:7"]);
  });

  it("orders Windows close as force first, hangUp once, then wait", async () => {
    const driver = createTestDriver({
      initialPid: 777,
      forceFirst: true,
      onHangUp(events) {
        queueMicrotask(() => events.exit({ exitCode: 0, signal: null }));
      },
    });
    const pty = createPty(
      {
        command: "cmd.exe",
        args: [],
        cwd: "C:\\temp",
        env: {},
        cols: 80,
        rows: 24,
        onOutput: () => {},
        onExit: () => {},
      },
      driver.open,
    );

    await pty.close({ gracefulTimeoutMs: 500, forceTimeoutMs: 500 });

    expect(driver.callOrder).toEqual(["force:777", "hangUp"]);
    expect(driver.hangUpCount).toBe(1);
  });

  it("orders POSIX close as hangUp once first, then force on timeout", async () => {
    const driver = createTestDriver({
      initialPid: 888,
      forceFirst: false,
      onForce(_pid, events) {
        events.exit({ exitCode: 0, signal: 9 });
      },
    });
    const pty = createPty(
      {
        command: "sh",
        args: [],
        cwd: "/tmp",
        env: {},
        cols: 80,
        rows: 24,
        onOutput: () => {},
        onExit: () => {},
      },
      driver.open,
    );

    await pty.close({ gracefulTimeoutMs: 20, forceTimeoutMs: 500 });

    expect(driver.callOrder).toEqual(["hangUp", "force:888"]);
    expect(driver.hangUpCount).toBe(1);
  });

  it("never forces pid 0 on slow Windows start and joins an in-flight late tree kill before close resolves", async () => {
    let signalForceEntered!: () => void;
    const forceEntered = new Promise<void>((resolve) => {
      signalForceEntered = resolve;
    });
    let releaseForce!: () => void;
    const forcePending = new Promise<void>((resolve) => {
      releaseForce = resolve;
    });
    const driver = createTestDriver({
      initialPid: 0,
      forceFirst: true,
      async onForce() {
        signalForceEntered();
        await forcePending;
      },
    });
    const pty = createPty(
      {
        command: "cmd.exe",
        args: [],
        cwd: "C:\\temp",
        env: {},
        cols: 80,
        rows: 24,
        onOutput: () => {},
        onExit: () => {},
      },
      driver.open,
    );

    let closeResolved = false;
    const closePromise = (async () => {
      await pty.close({ gracefulTimeoutMs: 2_000, forceTimeoutMs: 500 });
      closeResolved = true;
    })();
    // Overlapping hangUp must not invoke driver.hangUp() a second time.
    pty.hangUp();

    expect(driver.forcedPids).toEqual([]);
    expect(driver.hangUpCount).toBe(1);

    // Late start appears and deferred console close emits exit while force is still running.
    driver.resolveStart(5555);
    driver.emitExit({ exitCode: 0, signal: null });
    await forceEntered;
    // Yield across a macrotask turn so an unjoined close would have resolved.
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(driver.forcedPids).toEqual([5555]);
    expect(closeResolved).toBe(false);

    releaseForce();
    await closePromise;
    expect(closeResolved).toBe(true);
    expect(driver.hangUpCount).toBe(1);
  });

  it("swallows resize throws racing process exit", () => {
    const driver = createTestDriver({
      initialPid: 999,
      onResize() {
        throw new Error("ESRCH: already exited");
      },
    });
    const pty = createPty(
      {
        command: "sh",
        args: [],
        cwd: "/tmp",
        env: {},
        cols: 80,
        rows: 24,
        onOutput: () => {},
        onExit: () => {},
      },
      driver.open,
    );

    expect(() => pty.resize(100, 40)).not.toThrow();
  });
});
