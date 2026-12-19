import { describe, expect, it } from "vitest";
import type { Agent } from "@/stores/session-store";
import { buildWorkspaceAgentActivityIndex } from "./workspace-agent-activity";

function agent(input: {
  id: string;
  workspaceId?: string;
  status?: Agent["status"];
  turn?: Agent["turn"];
  updatedAt: string;
  attentionTimestamp?: string | null;
  requiresAttention?: boolean;
  attentionReason?: Agent["attentionReason"];
  pendingPermissionCount?: number;
  archivedAt?: string | null;
  parentAgentId?: string | null;
  background?: boolean;
  waitingOn?: number;
}): Agent {
  return {
    serverId: "host-a",
    id: input.id,
    provider: "codex",
    status: input.status ?? "idle",
    turn:
      input.turn ??
      (input.status === "running"
        ? {
            phase: "open",
            turnId: "turn-1",
            startedAt: null,
            cancellationRequestId: null,
          }
        : { phase: "idle", cancellationRequestId: null }),
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date(input.updatedAt),
    lastUserMessageAt: null,
    lastActivityAt: new Date(input.updatedAt),
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: Array.from({ length: input.pendingPermissionCount ?? 0 }, (_, index) => ({
      id: `permission-${index}`,
      provider: "codex",
      name: "shell",
      kind: "tool",
      input: {},
    })),
    persistence: null,
    title: null,
    cwd: "/repo",
    workspaceId: input.workspaceId,
    model: null,
    requiresAttention: input.requiresAttention,
    attentionReason: input.attentionReason,
    attentionTimestamp: input.attentionTimestamp ? new Date(input.attentionTimestamp) : null,
    archivedAt: input.archivedAt ? new Date(input.archivedAt) : null,
    parentAgentId: input.parentAgentId ?? null,
    background: input.background ?? false,
    waitingOn: input.waitingOn,
    labels: {},
  };
}

describe("workspace agent activity index", () => {
  it("uses turn liveness for running while preserving protocol lifecycle states", () => {
    const result = buildWorkspaceAgentActivityIndex(
      new Map([
        [
          "open",
          agent({
            id: "open",
            workspaceId: "workspace-open",
            status: "idle",
            turn: {
              phase: "open",
              turnId: null,
              startedAt: null,
              cancellationRequestId: null,
            },
            updatedAt: "2026-01-01T00:00:00.000Z",
          }),
        ],
        [
          "idle-error",
          agent({
            id: "idle-error",
            workspaceId: "workspace-error",
            status: "error",
            turn: { phase: "idle", cancellationRequestId: null },
            requiresAttention: true,
            attentionReason: "error",
            updatedAt: "2026-01-01T00:00:00.000Z",
          }),
        ],
      ]),
    );

    expect(result.get("workspace-open")?.status).toBe("running");
    expect(result.get("workspace-error")?.status).toBe("failed");
  });

  it("shows an agent waiting only on agents it started as waiting", () => {
    const result = buildWorkspaceAgentActivityIndex(
      new Map([
        [
          "lead",
          agent({
            id: "lead",
            workspaceId: "workspace-lead",
            status: "idle",
            waitingOn: 3,
            updatedAt: "2026-01-01T00:00:00.000Z",
          }),
        ],
      ]),
    );

    expect(result.get("workspace-lead")?.status).toBe("waiting");
  });

  it("derives activity for each workspace", () => {
    const index = buildWorkspaceAgentActivityIndex(
      new Map([
        [
          "older",
          agent({
            id: "older",
            workspaceId: "workspace-a",
            status: "running",
            updatedAt: "2026-06-01T10:00:00.000Z",
          }),
        ],
        [
          "permission",
          agent({
            id: "permission",
            workspaceId: "workspace-a",
            updatedAt: "2026-06-01T10:01:00.000Z",
            pendingPermissionCount: 1,
          }),
        ],
        [
          "attention",
          agent({
            id: "attention",
            workspaceId: "workspace-b",
            updatedAt: "2026-06-01T10:00:00.000Z",
            attentionTimestamp: "2026-06-01T10:02:00.000Z",
            requiresAttention: true,
            attentionReason: "finished",
          }),
        ],
      ]),
    );

    expect(index).toEqual(
      new Map([
        [
          "workspace-a",
          {
            agentId: "permission",
            status: "needs_input",
            enteredAt: new Date("2026-06-01T10:01:00.000Z"),
          },
        ],
        [
          "workspace-b",
          {
            agentId: "attention",
            status: "attention",
            enteredAt: new Date("2026-06-01T10:02:00.000Z"),
          },
        ],
      ]),
    );
  });

  it("keeps an older permission request over a newer running root", () => {
    const permission = agent({
      id: "permission",
      workspaceId: "workspace-a",
      updatedAt: "2026-06-01T10:00:00.000Z",
      pendingPermissionCount: 1,
    });
    const running = agent({
      id: "running",
      workspaceId: "workspace-a",
      status: "running",
      updatedAt: "2026-06-01T10:05:00.000Z",
    });

    for (const agents of [
      [permission, running],
      [running, permission],
    ]) {
      const index = buildWorkspaceAgentActivityIndex(
        new Map(agents.map((item) => [item.id, item])),
      );
      expect(index.get("workspace-a")).toEqual({
        agentId: "permission",
        status: "needs_input",
        enteredAt: new Date("2026-06-01T10:00:00.000Z"),
      });
    }
  });

  it("prefers a running root over a newer unread finish, matching the daemon order", () => {
    const running = agent({
      id: "running",
      workspaceId: "workspace-a",
      status: "running",
      updatedAt: "2026-06-01T10:00:00.000Z",
    });
    const finished = agent({
      id: "finished",
      workspaceId: "workspace-a",
      updatedAt: "2026-06-01T10:05:00.000Z",
      requiresAttention: true,
      attentionReason: "finished",
      attentionTimestamp: "2026-06-01T10:05:00.000Z",
    });

    for (const agents of [
      [running, finished],
      [finished, running],
    ]) {
      const index = buildWorkspaceAgentActivityIndex(
        new Map(agents.map((item) => [item.id, item])),
      );
      expect(index.get("workspace-a")).toEqual({
        agentId: "running",
        status: "running",
        enteredAt: new Date("2026-06-01T10:00:00.000Z"),
      });
    }
  });

  it("chooses the most recent activity when root statuses have equal urgency", () => {
    const older = agent({
      id: "older",
      workspaceId: "workspace-a",
      status: "running",
      updatedAt: "2026-06-01T10:00:00.000Z",
    });
    const newer = agent({
      id: "newer",
      workspaceId: "workspace-a",
      status: "running",
      updatedAt: "2026-06-01T10:05:00.000Z",
    });

    for (const agents of [
      [older, newer],
      [newer, older],
    ]) {
      const index = buildWorkspaceAgentActivityIndex(
        new Map(agents.map((item) => [item.id, item])),
      );
      expect(index.get("workspace-a")?.agentId).toBe("newer");
    }
  });

  it("does not let a running background agent change root workspace activity", () => {
    const index = buildWorkspaceAgentActivityIndex(
      new Map([
        [
          "root",
          agent({ id: "root", workspaceId: "workspace-a", updatedAt: "2026-06-01T10:00:00.000Z" }),
        ],
        [
          "classifier",
          agent({
            id: "classifier",
            workspaceId: "workspace-a",
            status: "running",
            updatedAt: "2026-06-01T10:05:00.000Z",
            background: true,
          }),
        ],
      ]),
    );

    expect(index.get("workspace-a")).toEqual({
      agentId: "root",
      status: "done",
      enteredAt: new Date("2026-06-01T10:00:00.000Z"),
    });
  });

  it("does not let archived or child agents change root workspace activity", () => {
    const index = buildWorkspaceAgentActivityIndex(
      new Map([
        [
          "root",
          agent({
            id: "root",
            workspaceId: "workspace-a",
            status: "running",
            updatedAt: "2026-06-01T10:00:00.000Z",
          }),
        ],
        [
          "child",
          agent({
            id: "child",
            workspaceId: "workspace-a",
            updatedAt: "2026-06-01T10:03:00.000Z",
            pendingPermissionCount: 1,
            parentAgentId: "root",
          }),
        ],
        [
          "archived",
          agent({
            id: "archived",
            workspaceId: "workspace-a",
            updatedAt: "2026-06-01T10:04:00.000Z",
            requiresAttention: true,
            attentionReason: "error",
            archivedAt: "2026-06-01T10:04:00.000Z",
          }),
        ],
      ]),
    );

    expect(index.get("workspace-a")).toEqual({
      agentId: "root",
      status: "running",
      enteredAt: new Date("2026-06-01T10:00:00.000Z"),
    });
  });

  it("treats a cross-workspace subagent as activity in its own workspace", () => {
    const index = buildWorkspaceAgentActivityIndex(
      new Map([
        [
          "parent",
          agent({
            id: "parent",
            workspaceId: "workspace-a",
            updatedAt: "2026-06-01T10:00:00.000Z",
          }),
        ],
        [
          "child",
          agent({
            id: "child",
            workspaceId: "workspace-b",
            status: "running",
            updatedAt: "2026-06-01T10:03:00.000Z",
            parentAgentId: "parent",
          }),
        ],
      ]),
    );

    expect(index).toEqual(
      new Map([
        [
          "workspace-a",
          {
            agentId: "parent",
            status: "done",
            enteredAt: new Date("2026-06-01T10:00:00.000Z"),
          },
        ],
        [
          "workspace-b",
          {
            agentId: "child",
            status: "running",
            enteredAt: new Date("2026-06-01T10:03:00.000Z"),
          },
        ],
      ]),
    );
  });

  it("preserves the activity index while the same agent remains in the same status", () => {
    const previous = buildWorkspaceAgentActivityIndex(
      new Map([
        [
          "root",
          agent({
            id: "root",
            workspaceId: "workspace-a",
            status: "running",
            updatedAt: "2026-06-01T10:00:00.000Z",
          }),
        ],
      ]),
    );

    const next = buildWorkspaceAgentActivityIndex(
      new Map([
        [
          "root",
          agent({
            id: "root",
            workspaceId: "workspace-a",
            status: "running",
            updatedAt: "2026-06-01T10:05:00.000Z",
          }),
        ],
      ]),
      previous,
    );

    expect(next).toBe(previous);
    expect(next.get("workspace-a")?.enteredAt).toEqual(new Date("2026-06-01T10:00:00.000Z"));
  });

  it("keeps the entry time while another agent in the same status becomes the latest", () => {
    const running = (id: string, updatedAt: string) =>
      agent({ id, workspaceId: "workspace-a", status: "running", updatedAt });
    const previous = buildWorkspaceAgentActivityIndex(
      new Map([
        ["first", running("first", "2026-06-01T10:00:00.000Z")],
        ["second", running("second", "2026-06-01T10:01:00.000Z")],
      ]),
    );

    const next = buildWorkspaceAgentActivityIndex(
      new Map([
        ["first", running("first", "2026-06-01T10:02:00.000Z")],
        ["second", running("second", "2026-06-01T10:01:00.000Z")],
      ]),
      previous,
    );

    expect(next.get("workspace-a")).toEqual({
      agentId: "first",
      status: "running",
      enteredAt: new Date("2026-06-01T10:01:00.000Z"),
    });
  });

  it("records a new entry time when another agent raises attention in the same status", () => {
    const attention = (id: string, at: string) =>
      agent({
        id,
        workspaceId: "workspace-a",
        updatedAt: at,
        attentionTimestamp: at,
        requiresAttention: true,
        attentionReason: "finished",
      });
    const previous = buildWorkspaceAgentActivityIndex(
      new Map([["first", attention("first", "2026-06-01T10:00:00.000Z")]]),
    );

    const next = buildWorkspaceAgentActivityIndex(
      new Map([
        ["first", attention("first", "2026-06-01T10:00:00.000Z")],
        ["second", attention("second", "2026-06-01T10:05:00.000Z")],
      ]),
      previous,
    );

    expect(previous.get("workspace-a")?.status).toBe("attention");
    expect(next.get("workspace-a")).toEqual({
      agentId: "second",
      status: "attention",
      enteredAt: new Date("2026-06-01T10:05:00.000Z"),
    });
  });

  it("records a new entry time when an agent changes status", () => {
    const previous = buildWorkspaceAgentActivityIndex(
      new Map([
        [
          "root",
          agent({
            id: "root",
            workspaceId: "workspace-a",
            status: "running",
            updatedAt: "2026-06-01T10:00:00.000Z",
          }),
        ],
      ]),
    );

    const next = buildWorkspaceAgentActivityIndex(
      new Map([
        [
          "root",
          agent({
            id: "root",
            workspaceId: "workspace-a",
            status: "idle",
            updatedAt: "2026-06-01T10:05:00.000Z",
            pendingPermissionCount: 1,
          }),
        ],
      ]),
      previous,
    );

    expect(next).not.toBe(previous);
    expect(next.get("workspace-a")).toEqual({
      agentId: "root",
      status: "needs_input",
      enteredAt: new Date("2026-06-01T10:05:00.000Z"),
    });
  });
});
