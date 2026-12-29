import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createTerminalWorkerPool,
  type TerminalWorkerPool,
  type TerminalWorkerPoolMember,
} from "./terminal-worker-pool.js";
import type { DaemonTerminalManager } from "./worker-terminal-manager.js";

// A worker manager that answers requests already sent only when asked to wait for them.
function createFakeMember(): {
  member: TerminalWorkerPoolMember;
  answered: () => boolean;
  detached: () => boolean;
} {
  let answered = false;
  let detached = false;
  const manager = {
    listDirectories: () => ["/work"],
    getTerminal: () => undefined,
    subscribeTerminalsChanged: () => () => {},
    subscribeTerminalActivity: () => () => {},
    subscribeTerminalWorkspaceContributionChanged: () => () => {},
    async detach(options?: { afterPendingRequests?: boolean }) {
      await Promise.resolve();
      detached = true;
      if (options?.afterPendingRequests) answered = true;
    },
  } as unknown as DaemonTerminalManager;
  const member: TerminalWorkerPoolMember = {
    manager,
    workerPid: 1,
    exited: new Promise(() => {}),
    ready: async () => true,
    stopRecovery: () => {},
  };
  return { member, answered: () => answered, detached: () => detached };
}

const stops = [
  { stop: "closeTerminals", run: (pool: TerminalWorkerPool) => pool.closeTerminals() },
  { stop: "detach", run: (pool: TerminalWorkerPool) => pool.detach() },
];

// A pool with no worker yet, launching one that comes up only when the test says so.
function createLaunchingPool() {
  let finishStart!: (member: TerminalWorkerPoolMember) => void;
  const pool = createTerminalWorkerPool({
    current: null,
    draining: [],
    incompatible: null,
    startCurrent: () =>
      new Promise((resolve) => {
        finishStart = resolve;
      }),
    closeAll: async () => {},
  });
  void pool.launchWorker();
  return { pool, finishStart: (member: TerminalWorkerPoolMember) => finishStart(member) };
}

describe("createTerminalWorkerPool", () => {
  it("lets requests already sent get their answers before detaching, as the daemon manager promises", async () => {
    const current = createFakeMember();
    const draining = createFakeMember();
    const pool = createTerminalWorkerPool({
      current: current.member,
      draining: [draining.member],
      incompatible: null,
      closeAll: async () => {},
    });

    await pool.detach({ afterPendingRequests: true });

    expect(current.answered()).toBe(true);
    expect(draining.answered()).toBe(true);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(stops)("$stop waits for a start in flight and lets go of its worker", async ({ run }) => {
    const launched = createFakeMember();
    const { pool, finishStart } = createLaunchingPool();
    let stopped = false;
    const stopping = run(pool).then(() => {
      stopped = true;
      return undefined;
    });
    await new Promise(setImmediate);
    expect(stopped).toBe(false);

    finishStart(launched.member);
    await stopping;

    expect(launched.detached()).toBe(true);
  });

  it.each(stops)("$stop leaves a start behind after 5 s", async ({ run }) => {
    vi.useFakeTimers();
    const { pool } = createLaunchingPool();
    let stopped = false;
    void run(pool).then(() => {
      stopped = true;
      return undefined;
    });

    await vi.advanceTimersByTimeAsync(4_999);
    expect(stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(stopped).toBe(true);
  });
});
