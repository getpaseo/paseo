import { describe, expect, it } from "vitest";
import type { Agent } from "@/stores/session-store";
import { compactPathTail, listMovableAgents, pickDefaultAgentId } from "./move-agent-candidates";

function agent(id: string, minute: number, overrides: Partial<Agent> = {}): Agent {
  return {
    id,
    provider: "claude",
    persistence: { provider: "claude", sessionId: `session-${id}` },
    lastActivityAt: new Date(2027, 0, 1, 12, minute),
    ...overrides,
  } as Agent;
}

describe("move conversation candidates", () => {
  it("lists movable conversations, most recently active first", () => {
    const candidates = listMovableAgents([
      agent("older", 1),
      agent("newer", 2),
      agent("archived", 3, { archivedAt: new Date() }),
      agent("subagent", 4, { parentAgentId: "newer" }),
      agent("background", 5, { background: true }),
      agent("unsaved", 6, { persistence: null }),
      agent("other-provider", 7, { provider: "opencode" }),
    ]);

    expect(candidates.map((candidate) => candidate.id)).toEqual(["newer", "older"]);
  });

  it("preselects the focused conversation, else the most recent one", () => {
    const candidates = listMovableAgents([agent("older", 1), agent("newer", 2)]);

    expect(pickDefaultAgentId(candidates, "older")).toBe("older");
    expect(pickDefaultAgentId(candidates, "gone")).toBe("newer");
    expect(pickDefaultAgentId([], null)).toBeUndefined();
  });

  it("keeps the distinguishing end of a long path", () => {
    expect(compactPathTail("~/Projects/app/.dev/workspaces/wks_1")).toBe("…/workspaces/wks_1");
    expect(compactPathTail("~/Projects/app")).toBe("~/Projects/app");
    expect(compactPathTail("C:\\Users\\me\\code\\app\\wks_1")).toBe("…/app/wks_1");
  });
});
