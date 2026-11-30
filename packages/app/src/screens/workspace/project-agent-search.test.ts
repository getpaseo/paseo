import { describe, expect, it } from "vitest";
import type { AggregatedAgent } from "@/hooks/use-aggregated-agents";
import {
  isUnderProjectRoot,
  selectProjectAgentMatches,
  type ProjectAgentSearchInput,
} from "@/screens/workspace/project-agent-search";

function agent(overrides: Partial<AggregatedAgent> & Pick<AggregatedAgent, "id">): AggregatedAgent {
  return {
    serverId: "srv",
    serverLabel: "Host",
    title: null,
    status: "idle",
    turn: null,
    lastActivityAt: new Date("2026-01-01T00:00:00Z"),
    cwd: "/projects/app",
    workspaceId: "ws-1",
    provider: "claude",
    requiresAttention: false,
    archivedAt: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    labels: {},
    projectPlacement: null,
    ...overrides,
  } as unknown as AggregatedAgent;
}

function baseInput(overrides: Partial<ProjectAgentSearchInput>): ProjectAgentSearchInput {
  return {
    agents: [],
    serverId: "srv",
    workspaceId: "ws-1",
    projectId: "project-a",
    workspaceProjectById: new Map([
      ["ws-1", "project-a"],
      ["ws-2", "project-a"],
      ["ws-other", "project-b"],
    ]),
    workspaceNameById: new Map([
      ["ws-1", "main"],
      ["ws-2", "feature"],
      ["ws-other", "unrelated"],
    ]),
    projectRootPath: "/projects/app",
    query: "fix",
    ...overrides,
  };
}

describe("isUnderProjectRoot", () => {
  it("accepts the root itself and children, ignoring separators and case", () => {
    expect(isUnderProjectRoot("C:\\Projects\\App", "c:/projects/app")).toBe(true);
    expect(isUnderProjectRoot("/projects/app/.worktrees/feature", "/projects/app")).toBe(true);
  });

  it("rejects siblings and empty input", () => {
    expect(isUnderProjectRoot("/projects/application", "/projects/app")).toBe(false);
    expect(isUnderProjectRoot(null, "/projects/app")).toBe(false);
    expect(isUnderProjectRoot("/projects/app", null)).toBe(false);
  });
});

describe("selectProjectAgentMatches", () => {
  it("returns nothing for an empty query", () => {
    const result = selectProjectAgentMatches(
      baseInput({ agents: [agent({ id: "a1", title: "Fix login" })], query: "   " }),
    );

    expect(result).toEqual([]);
  });

  it("lists recent project agents for an empty query when asked", () => {
    const result = selectProjectAgentMatches(
      baseInput({
        query: "",
        emptyQueryReturnsAll: true,
        agents: [
          agent({ id: "old", lastActivityAt: new Date("2026-01-01T00:00:00Z") }),
          agent({ id: "new", lastActivityAt: new Date("2026-03-01T00:00:00Z") }),
          agent({
            id: "other",
            workspaceId: "ws-other",
            lastActivityAt: new Date("2026-04-01T00:00:00Z"),
          }),
        ],
      }),
    );

    expect(result.map((entry) => entry.id)).toEqual(["new", "old"]);
  });

  it("keeps agents from every workspace of the same project", () => {
    const result = selectProjectAgentMatches(
      baseInput({
        agents: [
          agent({ id: "a1", title: "Fix login", workspaceId: "ws-1" }),
          agent({ id: "a2", title: "Fix signup", workspaceId: "ws-2" }),
          agent({ id: "a3", title: "Fix billing", workspaceId: "ws-other" }),
        ],
      }),
    );

    expect(result.map((entry) => entry.id)).toEqual(["a1", "a2"]);
  });

  it("includes archived agents", () => {
    const result = selectProjectAgentMatches(
      baseInput({
        agents: [
          agent({ id: "a1", title: "Fix archived", archivedAt: new Date("2026-02-01T00:00:00Z") }),
        ],
      }),
    );

    expect(result.map((entry) => entry.id)).toEqual(["a1"]);
  });

  it("falls back to the project root for workspaces missing from the map", () => {
    const result = selectProjectAgentMatches(
      baseInput({
        agents: [
          agent({
            id: "a1",
            title: "Fix old worktree",
            workspaceId: "ws-archived",
            cwd: "/projects/app/.worktrees/old",
          }),
          agent({
            id: "a2",
            title: "Fix unrelated",
            workspaceId: "ws-unknown",
            cwd: "/projects/other",
          }),
        ],
      }),
    );

    expect(result.map((entry) => entry.id)).toEqual(["a1"]);
  });

  it("searches ids and workspace names, and ignores other hosts", () => {
    const result = selectProjectAgentMatches(
      baseInput({
        workspaceNameById: new Map([
          ["ws-1", "main"],
          ["ws-2", "fixup-branch"],
        ]),
        agents: [
          agent({ id: "agent-fix-1", title: null }),
          agent({ id: "a2", title: "Unrelated", workspaceId: "ws-2" }),
          agent({ id: "a3", title: "Fix elsewhere", serverId: "other-host" }),
        ],
      }),
    );

    expect(result.map((entry) => entry.id)).toEqual(["agent-fix-1", "a2"]);
  });

  it("sorts by latest activity and respects the limit", () => {
    const result = selectProjectAgentMatches(
      baseInput({
        agents: [
          agent({ id: "old", title: "Fix old", lastActivityAt: new Date("2026-01-01T00:00:00Z") }),
          agent({ id: "new", title: "Fix new", lastActivityAt: new Date("2026-03-01T00:00:00Z") }),
          agent({ id: "mid", title: "Fix mid", lastActivityAt: new Date("2026-02-01T00:00:00Z") }),
        ],
        limit: 2,
      }),
    );

    expect(result.map((entry) => entry.id)).toEqual(["new", "mid"]);
  });

  it("falls back to the current workspace when the project is unknown", () => {
    const result = selectProjectAgentMatches(
      baseInput({
        projectId: null,
        agents: [
          agent({ id: "a1", title: "Fix here", workspaceId: "ws-1" }),
          agent({ id: "a2", title: "Fix sibling", workspaceId: "ws-2" }),
        ],
      }),
    );

    expect(result.map((entry) => entry.id)).toEqual(["a1"]);
  });
});
