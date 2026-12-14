import { describe, expect, it } from "vitest";
import { createTerminalWorkerPool, type TerminalWorkerPoolMember } from "./terminal-worker-pool.js";
import type { DaemonTerminalManager } from "./worker-terminal-manager.js";

// A worker manager that answers requests already sent only when asked to wait for them.
function createFakeMember(): { member: TerminalWorkerPoolMember; answered: () => boolean } {
  let answered = false;
  const manager = {
    listDirectories: () => ["/work"],
    getTerminal: () => undefined,
    subscribeTerminalsChanged: () => () => {},
    subscribeTerminalActivity: () => () => {},
    subscribeTerminalWorkspaceContributionChanged: () => () => {},
    async detach(options?: { afterPendingRequests?: boolean }) {
      await Promise.resolve();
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
  return { member, answered: () => answered };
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
});
