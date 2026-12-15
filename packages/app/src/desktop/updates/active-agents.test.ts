import { describe, expect, it, vi } from "vitest";
import {
  countActiveAgentsForServer,
  countActiveAgentsInMap,
  createActiveAgentCountSelector,
  isAgentActiveForUpdate,
  type ActiveAgentEntry,
} from "./active-agents";

function makeAgent(overrides: Partial<ActiveAgentEntry> = {}): ActiveAgentEntry {
  return {
    status: "idle",
    archivedAt: null,
    turn: { phase: "idle", cancellationRequestId: null },
    ...overrides,
  };
}

describe("isAgentActiveForUpdate", () => {
  it("treats running, initializing, pending_next, and background-work agents as active", () => {
    expect(isAgentActiveForUpdate(makeAgent({ status: "running" }))).toBe(true);
    expect(isAgentActiveForUpdate(makeAgent({ status: "initializing" }))).toBe(true);
    expect(
      isAgentActiveForUpdate(
        makeAgent({ turn: { phase: "pending_next", cancellationRequestId: null } }),
      ),
    ).toBe(true);
    expect(isAgentActiveForUpdate(makeAgent({ waitingOn: 1 }))).toBe(true);
    expect(
      isAgentActiveForUpdate(makeAgent({ backgroundWork: { count: 1, runningCount: 1 } })),
    ).toBe(true);
    expect(isAgentActiveForUpdate(makeAgent({ backgroundWork: { count: 2 } }))).toBe(true);
  });

  it("excludes idle, error, closed, and archived agents", () => {
    expect(isAgentActiveForUpdate(makeAgent({ status: "idle" }))).toBe(false);
    expect(isAgentActiveForUpdate(makeAgent({ status: "error" }))).toBe(false);
    expect(isAgentActiveForUpdate(makeAgent({ status: "closed" }))).toBe(false);
    expect(isAgentActiveForUpdate(makeAgent({ status: "running", archivedAt: new Date() }))).toBe(
      false,
    );
    expect(
      isAgentActiveForUpdate(makeAgent({ backgroundWork: { count: 2, runningCount: 0 } })),
    ).toBe(false);
  });
});

describe("countActiveAgentsForServer", () => {
  it("counts active agents only on the targeted host and ignores remote hosts", () => {
    const state = {
      sessions: {
        local: {
          agents: new Map([
            ["a1", makeAgent({ status: "running" })],
            ["a2", makeAgent({ turn: { phase: "pending_next", cancellationRequestId: null } })],
            ["a3", makeAgent({ status: "idle" })],
            ["a4", makeAgent({ waitingOn: 1 })],
          ]),
        },
        remote: {
          agents: new Map([
            ["r1", makeAgent({ status: "running" })],
            ["r2", makeAgent({ status: "initializing" })],
          ]),
        },
      },
    };

    expect(countActiveAgentsForServer(state, "local")).toBe(3);
    expect(countActiveAgentsForServer(state, "remote")).toBe(2);
  });

  it("returns null when the targeted host session is absent or serverId is null", () => {
    const state = {
      sessions: {
        remote: {
          agents: new Map([["r1", makeAgent({ status: "running" })]]),
        },
      },
    };

    expect(countActiveAgentsForServer(state, "local")).toBeNull();
    expect(countActiveAgentsForServer(state, null)).toBeNull();
  });
});

describe("createActiveAgentCountSelector", () => {
  it("memoizes on the target host's agents Map reference and skips rescans on unrelated changes", () => {
    const counter = vi.fn(countActiveAgentsInMap);
    const select = createActiveAgentCountSelector("local", counter);

    const localAgents = new Map([["a1", makeAgent({ status: "running" })]]);
    const state1 = {
      sessions: {
        local: { agents: localAgents },
        remote: { agents: new Map([["r1", makeAgent({ status: "idle" })]]) },
      },
    };
    const state2 = {
      sessions: {
        local: { agents: localAgents },
        remote: { agents: new Map([["r1", makeAgent({ status: "running" })]]) },
      },
    };

    expect(select(state1)).toBe(1);
    expect(select(state2)).toBe(1);
    expect(counter).toHaveBeenCalledTimes(1);

    const state3 = {
      sessions: {
        local: { agents: new Map([["a1", makeAgent({ status: "idle" })]]) },
      },
    };
    expect(select(state3)).toBe(0);
    expect(counter).toHaveBeenCalledTimes(2);

    // Missing session (for example after clearHostReplica) invalidates the cache and returns null.
    expect(select({ sessions: {} })).toBeNull();
  });
});
