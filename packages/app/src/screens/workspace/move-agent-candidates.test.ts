import { describe, expect, it } from "vitest";
import type { Agent, WorkspaceDescriptor } from "@/stores/session-store";
import {
  compareNewestFirst,
  destinationPath,
  listMovableAgents,
  pickDefaultAgentId,
} from "./move-agent-candidates";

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

  it("lists destinations newest first", () => {
    const workspaces = [1, 3, 2].map(
      (day) => ({ id: `wks_${day}`, createdAt: new Date(2027, 0, day) }) as WorkspaceDescriptor,
    );

    expect(workspaces.sort(compareNewestFirst).map((w) => w.id)).toEqual([
      "wks_3",
      "wks_2",
      "wks_1",
    ]);
  });

  it("shows a folder only when it says something, keeping its end", () => {
    expect(destinationPath("wks_1", "~/.paseo/workspaces/wks_1")).toBeNull();
    expect(destinationPath("wks_1", "~/Projects/app")).toBe("~/Projects/app");
    expect(destinationPath("wks_1", "~/Projects/app/packages/server")).toBe("…/packages/server");
    expect(destinationPath("wks_1", "C:\\Users\\me\\code\\app")).toBe("…/code/app");
  });
});
