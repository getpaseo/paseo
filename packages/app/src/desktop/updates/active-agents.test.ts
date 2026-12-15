import { describe, expect, it } from "vitest";
import { countActiveAgents, selectActiveAgentCount } from "./active-agents";

function makeAgent(
  status: "initializing" | "idle" | "running" | "error" | "closed",
  archivedAt: Date | null = null,
) {
  return { status, archivedAt };
}

describe("countActiveAgents", () => {
  it("counts running and initializing non-archived agents across all sessions", () => {
    const state = {
      sessions: {
        local: {
          agents: new Map([
            ["a1", makeAgent("running")],
            ["a2", makeAgent("idle")],
            ["a3", makeAgent("initializing")],
            ["a4", makeAgent("running", new Date())],
          ]),
        },
        remote: {
          agents: new Map([
            ["b1", makeAgent("running")],
            ["b2", makeAgent("error")],
            ["b3", makeAgent("closed")],
          ]),
        },
      },
    };

    expect(countActiveAgents(state)).toBe(3);
  });

  it("returns 0 when no agents are running or initializing", () => {
    const state = {
      sessions: {
        local: {
          agents: new Map([
            ["a1", makeAgent("idle")],
            ["a2", makeAgent("closed")],
          ]),
        },
        empty: undefined,
      },
    };

    expect(countActiveAgents(state)).toBe(0);
  });

  it("memoizes count across identical session agent maps", () => {
    const agents = new Map([["a1", makeAgent("running")]]);
    const state1 = { sessions: { local: { agents } } };
    const state2 = { sessions: { local: { agents } } };

    expect(selectActiveAgentCount(state1)).toBe(1);
    expect(selectActiveAgentCount(state2)).toBe(1);

    const state3 = { sessions: { local: { agents: new Map([["a1", makeAgent("idle")]]) } } };
    expect(selectActiveAgentCount(state3)).toBe(0);
  });
});
