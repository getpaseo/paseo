import { describe, expect, it } from "vitest";
import { TURN_LIVENESS_IDLE, type TurnLiveness } from "@/timeline/turn-liveness";
import {
  summarizeProjectRemoveImpact,
  summarizeWorkspaceArchiveImpact,
  type ArchiveImpactSessions,
} from "@/workspace/archive-impact";

function workspace(input: {
  id: string;
  projectId: string;
  background?: boolean;
  archivingAt?: string | null;
}) {
  return {
    id: input.id,
    projectId: input.projectId,
    background: input.background ?? false,
    archivingAt: input.archivingAt ?? null,
  };
}

function agent(input: {
  id: string;
  workspaceId?: string;
  status?: "initializing" | "idle" | "running" | "error" | "closed";
  turn?: TurnLiveness;
  archivedAt?: Date | null;
  background?: boolean;
}) {
  return {
    id: input.id,
    workspaceId: input.workspaceId,
    status: input.status ?? "idle",
    turn:
      input.turn ??
      (input.status === "running"
        ? { phase: "open" as const, turnId: "turn-1", startedAt: null, cancellationRequestId: null }
        : TURN_LIVENESS_IDLE),
    archivedAt: input.archivedAt ?? null,
    background: input.background ?? false,
  };
}

describe("summarizeWorkspaceArchiveImpact", () => {
  it("returns zero counts when the host or workspace has no active agents", () => {
    const sessions: ArchiveImpactSessions = {
      "host-a": {
        workspaces: new Map([["ws-1", workspace({ id: "ws-1", projectId: "prj-1" })]]),
        agents: new Map(),
      },
    };

    expect(
      summarizeWorkspaceArchiveImpact(sessions, { serverId: "host-a", workspaceId: "ws-1" }),
    ).toEqual({
      activeAgentCount: 0,
      runningAgentCount: 0,
    });
    expect(
      summarizeWorkspaceArchiveImpact(sessions, { serverId: "missing", workspaceId: "ws-1" }),
    ).toEqual({
      activeAgentCount: 0,
      runningAgentCount: 0,
    });
  });

  it("counts active and running agents in the target workspace including background agents, while skipping archived and foreign ones", () => {
    const sessions: ArchiveImpactSessions = {
      "host-a": {
        workspaces: new Map([
          ["ws-1", workspace({ id: "ws-1", projectId: "prj-1" })],
          ["ws-2", workspace({ id: "ws-2", projectId: "prj-1" })],
        ]),
        agents: new Map([
          // Active, running via open turn even if protocol status still says idle
          [
            "a-open",
            agent({
              id: "a-open",
              workspaceId: "ws-1",
              status: "idle",
              turn: { phase: "open", turnId: "t-1", startedAt: null, cancellationRequestId: null },
            }),
          ],
          // Active, running via pending_next turn
          [
            "a-pending-next",
            agent({
              id: "a-pending-next",
              workspaceId: "ws-1",
              status: "idle",
              turn: { phase: "pending_next", cancellationRequestId: null },
            }),
          ],
          // Active, idle (closed turn overrides lagging status: running)
          [
            "a-lagging-idle",
            agent({
              id: "a-lagging-idle",
              workspaceId: "ws-1",
              status: "running",
              turn: { phase: "idle", cancellationRequestId: null, closedTurnId: "t-old" },
            }),
          ],
          // Active, closed lifecycle still belongs to workspace
          ["a-closed", agent({ id: "a-closed", workspaceId: "ws-1", status: "closed" })],
          // Archived agent is ignored
          [
            "a-archived",
            agent({
              id: "a-archived",
              workspaceId: "ws-1",
              status: "running",
              archivedAt: new Date("2026-12-01T00:00:00.000Z"),
            }),
          ],
          // Background agent in the workspace is also stopped on archive, so it is counted
          [
            "a-bg-helper",
            agent({ id: "a-bg-helper", workspaceId: "ws-1", status: "running", background: true }),
          ],
          // Agent in another workspace is ignored
          ["a-other-ws", agent({ id: "a-other-ws", workspaceId: "ws-2", status: "running" })],
        ]),
      },
    };

    expect(
      summarizeWorkspaceArchiveImpact(sessions, { serverId: "host-a", workspaceId: "ws-1" }),
    ).toEqual({
      activeAgentCount: 5,
      runningAgentCount: 3,
    });
  });

  it("includes background agents when the workspace itself is a background workspace", () => {
    const sessions: ArchiveImpactSessions = {
      "host-a": {
        workspaces: new Map([
          ["ws-bg", workspace({ id: "ws-bg", projectId: "prj-1", background: true })],
        ]),
        agents: new Map([
          [
            "a-bg",
            agent({ id: "a-bg", workspaceId: "ws-bg", status: "running", background: true }),
          ],
        ]),
      },
    };

    expect(
      summarizeWorkspaceArchiveImpact(sessions, { serverId: "host-a", workspaceId: "ws-bg" }),
    ).toEqual({
      activeAgentCount: 1,
      runningAgentCount: 1,
    });
  });
});

describe("summarizeProjectRemoveImpact", () => {
  it("sums workspaces, active agents, and running agents across participating hosts", () => {
    const sessions: ArchiveImpactSessions = {
      "host-a": {
        workspaces: new Map([
          ["ws-a1", workspace({ id: "ws-a1", projectId: "prj-a" })],
          ["ws-a2", workspace({ id: "ws-a2", projectId: "prj-a" })],
          // Already archiving workspace is excluded
          [
            "ws-a3",
            workspace({
              id: "ws-a3",
              projectId: "prj-a",
              archivingAt: "2026-12-12T00:00:00.000Z",
            }),
          ],
          // Different project on same host is excluded
          ["ws-other", workspace({ id: "ws-other", projectId: "prj-other" })],
        ]),
        agents: new Map([
          ["a1", agent({ id: "a1", workspaceId: "ws-a1", status: "running" })],
          ["a2", agent({ id: "a2", workspaceId: "ws-a1", status: "idle" })],
          ["a3", agent({ id: "a3", workspaceId: "ws-a2", status: "error" })],
          [
            "a-archived",
            agent({
              id: "a-archived",
              workspaceId: "ws-a2",
              status: "running",
              archivedAt: new Date("2026-12-01T00:00:00.000Z"),
            }),
          ],
          ["a-other-prj", agent({ id: "a-other-prj", workspaceId: "ws-other", status: "running" })],
        ]),
      },
      "host-b": {
        workspaces: new Map([["ws-b1", workspace({ id: "ws-b1", projectId: "prj-b" })]]),
        agents: new Map([
          ["b1", agent({ id: "b1", workspaceId: "ws-b1", status: "running" })],
          ["b2", agent({ id: "b2", workspaceId: "ws-b1", status: "running" })],
        ]),
      },
    };

    expect(
      summarizeProjectRemoveImpact(sessions, [
        { serverId: "host-a", projectId: "prj-a" },
        { serverId: "host-b", projectId: "prj-b" },
        // Duplicate host target should not double count
        { serverId: "host-a", projectId: "prj-a" },
      ]),
    ).toEqual({
      workspaceCount: 3,
      activeAgentCount: 5,
      runningAgentCount: 3,
    });
  });

  it("returns zeroes for an empty or unhydrated project", () => {
    const sessions: ArchiveImpactSessions = {
      "host-a": {
        workspaces: new Map(),
        agents: new Map(),
      },
    };

    expect(
      summarizeProjectRemoveImpact(sessions, [{ serverId: "host-a", projectId: "prj-empty" }]),
    ).toEqual({
      workspaceCount: 0,
      activeAgentCount: 0,
      runningAgentCount: 0,
    });
  });
});
