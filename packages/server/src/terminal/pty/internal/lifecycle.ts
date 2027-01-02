export interface PtyExit {
  exitCode: number | null;
  signal: number | null;
}

export interface PtySpawnRequest {
  command: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
  onOutput(data: string): void;
  /** Delivered at most once, strictly after all output and never before spawn() returns. */
  onExit(exit: PtyExit): void;
}

export interface PtyCloseBudget {
  gracefulTimeoutMs: number;
  forceTimeoutMs: number;
}

export interface Pty {
  /** Positive OS pid once the program runs, or null before start (or if startup monitoring timed out). Never 0. */
  readonly pid: number | null;
  /**
   * Resolves when startup settles: the program is running with a positive pid, has exited,
   * or backend startup monitoring reached its bounded cutoff (leaving `pid` as `null`).
   */
  readonly started: Promise<void>;
  /** Accepted before start; ignored after exit. */
  write(data: string): void;
  /** Ignored after exit or when racing process termination. */
  resize(cols: number, rows: number): void;
  /** Closes the console / sends SIGHUP at most once, however often it is called. */
  hangUp(): void;
  /**
   * Closes the PTY and waits for the program to end.
   * - Windows: forces the process tree first (when pid > 0), closes the console once, waits,
   *   and forces again on timeout or joins any late-starting tree kill.
   * - POSIX: sends SIGHUP once, waits, then sends SIGKILL to the terminal's own pid only
   *   (preserving detached/nohup children).
   * Concurrent calls share one run.
   */
  close(budget: PtyCloseBudget): Promise<void>;
}

export interface PtyBackend {
  /** The PTY keeps its own screen buffer, so the emulator must not pull history back on resize. */
  readonly keepsOwnScreen: boolean;
  /** Returns at once. No callback runs before it returns. Throws if the OS refuses immediately. */
  spawn(request: PtySpawnRequest): Pty;
}

export interface PtyDriverEvents {
  output(data: string): void;
  exit(exit: PtyExit): void;
}

/**
 * Runtime-specific adapter contract behind `createPty`.
 * All lifecycle transitions, single-close protection, callback ordering, and close escalation
 * live once in `createPty`.
 */
export interface PtyDriver {
  pid(): number | null;
  readonly started: Promise<void>;
  /** True on Windows, where the process tree must be terminated before closing the console. */
  readonly forceFirst: boolean;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  hangUp(): void;
  force(pid: number): Promise<void>;
}

type PtyLifecycleState = "starting" | "running" | "exited";

function normalizePositivePid(pid: number | null): number | null {
  return typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : null;
}

export function createPty(
  request: PtySpawnRequest,
  open: (events: PtyDriverEvents) => PtyDriver,
): Pty {
  let state: PtyLifecycleState = "starting";
  let spawned = false;
  let hungUp = false;
  let closeRequested = false;
  let closedBeforeStart = false;
  let forceKilledPid: number | null = null;
  let inFlightForce: Promise<void> | null = null;
  let inFlightClose: Promise<void> | null = null;
  let pendingCallbacks: Array<() => void> = [];
  let flushScheduled = false;

  let resolveExit!: () => void;
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });

  function dispatchCallback(callback: () => void): void {
    if (spawned && pendingCallbacks.length === 0) {
      callback();
      return;
    }
    pendingCallbacks.push(callback);
    if (!flushScheduled) {
      flushScheduled = true;
      queueMicrotask(() => {
        flushScheduled = false;
        const queued = pendingCallbacks;
        pendingCallbacks = [];
        for (const fn of queued) {
          fn();
        }
      });
    }
  }

  let driver: PtyDriver;

  function readPid(): number | null {
    return normalizePositivePid(driver.pid());
  }

  function markCloseRequested(): void {
    if (!closeRequested && readPid() === null) {
      closedBeforeStart = true;
    }
    closeRequested = true;
  }

  function needsLateForce(): boolean {
    if (!driver.forceFirst || !closedBeforeStart) {
      return false;
    }
    const livePid = readPid();
    return livePid !== null && (forceKilledPid !== livePid || inFlightForce !== null);
  }

  async function forcePid(pid: number): Promise<void> {
    if (forceKilledPid === pid && inFlightForce) {
      await inFlightForce;
      return;
    }
    forceKilledPid = pid;
    const run = Promise.resolve()
      .then(() => driver.force(pid))
      .catch(() => {})
      .finally(() => {
        if (inFlightForce === run) {
          inFlightForce = null;
        }
      });
    inFlightForce = run;
    await run;
  }

  async function forceCurrent(options: { allowAfterExit: boolean }): Promise<void> {
    if (!options.allowAfterExit && state === "exited") {
      return;
    }
    const pid = readPid();
    if (pid === null) {
      return;
    }
    await forcePid(pid);
  }

  function triggerLateForceIfClosed(): void {
    if (!driver.forceFirst || !closedBeforeStart) {
      return;
    }
    const livePid = readPid();
    if (livePid === null || forceKilledPid === livePid) {
      return;
    }
    void forcePid(livePid);
  }

  driver = open({
    output(data) {
      if (state === "exited" || !data) {
        return;
      }
      dispatchCallback(() => {
        request.onOutput(data);
      });
    },
    exit(exitEvent) {
      if (state === "exited") {
        return;
      }
      state = "exited";
      resolveExit();
      if (spawned) {
        triggerLateForceIfClosed();
      }
      const normalized: PtyExit = {
        exitCode: exitEvent.exitCode ?? null,
        signal: exitEvent.signal && exitEvent.signal > 0 ? exitEvent.signal : null,
      };
      dispatchCallback(() => {
        request.onExit(normalized);
      });
    },
  });

  if (state === "starting" && readPid() !== null) {
    state = "running";
  }

  async function waitForDriverStarted(): Promise<void> {
    try {
      await driver.started;
      if (state === "starting" && readPid() !== null) {
        state = "running";
      }
      triggerLateForceIfClosed();
    } catch {
      // Driver start failures settle via exit or caller timeout.
    }
  }

  const started = Promise.race([waitForDriverStarted(), exitPromise]);

  spawned = true;

  function hangUp(): void {
    markCloseRequested();
    if (state === "exited" || hungUp) {
      return;
    }
    hungUp = true;
    try {
      driver.hangUp();
    } catch {
      // Program may already be gone.
    }
  }

  function waitForExit(timeoutMs: number): Promise<boolean> {
    if (state === "exited") {
      return Promise.resolve(true);
    }
    if (timeoutMs <= 0) {
      return Promise.resolve(false);
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => {
        timer = null;
        resolve(false);
      }, timeoutMs);
    });
    const exited = (async (): Promise<boolean> => {
      await exitPromise;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      return true;
    })();
    return Promise.race([exited, timeout]);
  }

  async function runClose(budget: PtyCloseBudget): Promise<void> {
    markCloseRequested();

    if (state === "exited") {
      if (needsLateForce()) {
        await forceCurrent({ allowAfterExit: true });
      }
      return;
    }

    if (driver.forceFirst) {
      await forceCurrent({ allowAfterExit: false });
    }
    hangUp();

    const exitedGracefully = await waitForExit(budget.gracefulTimeoutMs);
    if (!exitedGracefully) {
      await forceCurrent({ allowAfterExit: false });
      await waitForExit(budget.forceTimeoutMs);
    }

    // On Windows, a slow-starting program can spawn during either the graceful or force wait
    // and report console exit while its tree kill is still pending or in flight. Join it
    // before resolving close so the program is gone when close() resolves.
    if (needsLateForce()) {
      await forceCurrent({ allowAfterExit: true });
    }
  }

  return {
    get pid() {
      return readPid();
    },
    started,
    write(data) {
      if (state === "exited") {
        return;
      }
      driver.write(data);
    },
    resize(cols, rows) {
      if (state === "exited") {
        return;
      }
      try {
        driver.resize(cols, rows);
      } catch {
        // Program ended between the check and resize; its exit event is on the way.
      }
    },
    hangUp,
    close(budget) {
      if (!inFlightClose) {
        inFlightClose = runClose(budget).finally(() => {
          inFlightClose = null;
        });
      }
      return inFlightClose;
    },
  };
}
