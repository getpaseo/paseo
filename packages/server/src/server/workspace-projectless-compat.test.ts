import { describe, expect, test } from "vitest";
import type { SessionOutboundMessage, WorkspaceDescriptorPayload } from "./messages.js";
import { workspaceProjectlessForClient } from "./workspace-projectless-compat.js";

function ownedWorkspace(id = "wks_owned0000000001"): WorkspaceDescriptorPayload {
  return {
    id,
    projectId: "proj-1",
    projectDisplayName: "paseo",
    projectRootPath: "/repo",
    workspaceDirectory: "/repo",
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: "main",
    status: "done",
    statusEnteredAt: null,
    activityAt: null,
    diffStat: { additions: 0, deletions: 0 },
    scripts: [],
  };
}

function projectlessWorkspace(id = "wks_noproject000001"): WorkspaceDescriptorPayload {
  return {
    id,
    projectId: null,
    projectDisplayName: null,
    projectRootPath: null,
    workspaceDirectory: `/paseo/workspaces/${id}`,
    projectKind: null,
    workspaceKind: "directory",
    name: "Standalone",
    status: "done",
    statusEnteredAt: null,
    activityAt: null,
    diffStat: { additions: 0, deletions: 0 },
    scripts: [],
  };
}

const OWNED_PROJECT = {
  projectKey: "proj-1",
  projectName: "paseo",
  checkout: {
    cwd: "/repo",
    isGit: false as const,
    currentBranch: null,
    remoteUrl: null,
    worktreeRoot: null,
    isPaseoOwnedWorktree: false as const,
    mainRepoRoot: null,
  },
};

const AGENT_SNAPSHOT = {
  id: "agent-1",
  provider: "codex" as const,
  title: "Agent",
  cwd: "/paseo/workspaces/wks_noproject000001",
  workspaceId: "wks_noproject000001",
  status: "idle" as const,
  createdAt: "2026-07-01T00:00:00.000Z",
  updatedAt: "2026-07-01T00:00:00.000Z",
  currentModeId: null,
  availableModes: [],
  pendingPermissions: [],
  labels: {},
};

describe("workspaceProjectlessForClient", () => {
  test("passes projectless entries through when capability is advertised", () => {
    const msg: SessionOutboundMessage = {
      type: "fetch_workspaces_response",
      payload: {
        requestId: "req-1",
        entries: [ownedWorkspace(), projectlessWorkspace()],
      },
    };
    expect(workspaceProjectlessForClient(msg, true)).toBe(msg);
  });

  test("filters projectless workspaces and downgrades projectless upserts for legacy clients", () => {
    const owned = ownedWorkspace();
    const unowned = projectlessWorkspace();

    expect(
      workspaceProjectlessForClient(
        {
          type: "fetch_workspaces_response",
          payload: { requestId: "req-ws", entries: [owned, unowned] },
        },
        false,
      ),
    ).toEqual({
      type: "fetch_workspaces_response",
      payload: { requestId: "req-ws", entries: [owned] },
    });

    expect(
      workspaceProjectlessForClient(
        {
          type: "fetch_workspace_response",
          payload: { requestId: "req-one", workspace: unowned, error: null },
        },
        false,
      ),
    ).toEqual({
      type: "fetch_workspace_response",
      payload: { requestId: "req-one", workspace: null, error: null },
    });

    expect(
      workspaceProjectlessForClient(
        {
          type: "workspace_update",
          payload: {
            kind: "upsert",
            workspace: unowned,
            subscriptionId: "sub-1",
            generation: "gen-1",
            seq: 4,
          },
        },
        false,
      ),
    ).toEqual({
      type: "workspace_update",
      payload: {
        kind: "remove",
        id: unowned.id,
        subscriptionId: "sub-1",
        generation: "gen-1",
        seq: 4,
      },
    });

    expect(
      workspaceProjectlessForClient(
        {
          type: "workspace.archive.list.response",
          payload: {
            requestId: "req-arch",
            hasMore: false,
            workspaces: [
              {
                workspaceId: owned.id,
                name: "Owned",
                projectId: "proj-1",
                projectName: "paseo",
                branch: "main",
                archivedAt: "2026-07-01T00:00:00.000Z",
                agents: [],
              },
              {
                workspaceId: unowned.id,
                name: "Standalone",
                projectId: null,
                projectName: null,
                branch: null,
                archivedAt: "2026-07-01T00:00:00.000Z",
                agents: [],
              },
            ],
          },
        },
        false,
      ),
    ).toEqual({
      type: "workspace.archive.list.response",
      payload: {
        requestId: "req-arch",
        hasMore: false,
        workspaces: [
          {
            workspaceId: owned.id,
            name: "Owned",
            projectId: "proj-1",
            projectName: "paseo",
            branch: "main",
            archivedAt: "2026-07-01T00:00:00.000Z",
            agents: [],
          },
        ],
      },
    });

    for (const type of ["fetch_agents_response", "fetch_agent_history_response"] as const) {
      expect(
        workspaceProjectlessForClient(
          {
            type,
            payload: {
              requestId: `req-${type}`,
              entries: [
                {
                  agent: { ...AGENT_SNAPSHOT, id: "a-owned", workspaceId: owned.id },
                  project: OWNED_PROJECT,
                },
                { agent: AGENT_SNAPSHOT, project: null },
              ],
            },
          },
          false,
        ),
      ).toEqual({
        type,
        payload: {
          requestId: `req-${type}`,
          entries: [
            {
              agent: { ...AGENT_SNAPSHOT, id: "a-owned", workspaceId: owned.id },
              project: OWNED_PROJECT,
            },
          ],
        },
      });
    }

    expect(
      workspaceProjectlessForClient(
        {
          type: "agent_update",
          payload: {
            kind: "upsert",
            agent: AGENT_SNAPSHOT,
            project: null,
            subscriptionId: "sub-a",
            generation: "gen-a",
            seq: 9,
          },
        },
        false,
      ),
    ).toEqual({
      type: "agent_update",
      payload: {
        kind: "remove",
        agentId: AGENT_SNAPSHOT.id,
        subscriptionId: "sub-a",
        generation: "gen-a",
        seq: 9,
      },
    });

    expect(
      workspaceProjectlessForClient(
        {
          type: "open_project_response",
          payload: {
            requestId: "req-open",
            workspace: unowned,
            error: null,
          },
        },
        false,
      ),
    ).toEqual({
      type: "open_project_response",
      payload: {
        requestId: "req-open",
        workspace: null,
        error: "Projectless workspaces require a newer client",
      },
    });

    const creationSnapshot = {
      kind: "workspace" as const,
      idempotencyKey: "idem-1",
      revision: 2,
      phase: "completed" as const,
      workspaceId: unowned.id,
      agentId: AGENT_SNAPSHOT.id,
      workspace: unowned,
      agent: AGENT_SNAPSHOT,
      error: null,
    };

    expect(
      workspaceProjectlessForClient(
        {
          type: "workspace.create.response",
          payload: {
            requestId: "req-wc",
            workspace: unowned,
            agent: AGENT_SNAPSHOT,
            creation: creationSnapshot,
            setupTerminalId: null,
            error: null,
          },
        },
        false,
      ),
    ).toEqual({
      type: "workspace.create.response",
      payload: {
        requestId: "req-wc",
        workspace: null,
        creation: {
          kind: "workspace",
          idempotencyKey: "idem-1",
          revision: 2,
          phase: "completed",
          workspaceId: unowned.id,
          agentId: AGENT_SNAPSHOT.id,
          error: null,
        },
        setupTerminalId: null,
        error: "Projectless workspaces require a newer client",
      },
    });

    expect(
      workspaceProjectlessForClient(
        {
          type: "workspace.create.update",
          payload: {
            ...creationSnapshot,
            subscriptionId: "sub-c",
          },
        },
        false,
      ),
    ).toEqual({
      type: "workspace.create.update",
      payload: {
        kind: "workspace",
        idempotencyKey: "idem-1",
        revision: 2,
        phase: "completed",
        workspaceId: unowned.id,
        agentId: AGENT_SNAPSHOT.id,
        error: null,
        subscriptionId: "sub-c",
      },
    });

    expect(
      workspaceProjectlessForClient(
        {
          type: "agent.create.update",
          payload: {
            ...creationSnapshot,
            kind: "agent",
            subscriptionId: "sub-ca",
          },
        },
        false,
      ),
    ).toEqual({
      type: "agent.create.update",
      payload: {
        kind: "agent",
        idempotencyKey: "idem-1",
        revision: 2,
        phase: "completed",
        workspaceId: unowned.id,
        agentId: AGENT_SNAPSHOT.id,
        error: null,
        subscriptionId: "sub-ca",
      },
    });

    expect(
      workspaceProjectlessForClient(
        {
          type: "creation.subscribe.response",
          payload: {
            requestId: "req-sub",
            snapshot: creationSnapshot,
            error: null,
          },
        },
        false,
      ),
    ).toEqual({
      type: "creation.subscribe.response",
      payload: {
        requestId: "req-sub",
        snapshot: {
          kind: "workspace",
          idempotencyKey: "idem-1",
          revision: 2,
          phase: "completed",
          workspaceId: unowned.id,
          agentId: AGENT_SNAPSHOT.id,
          error: null,
        },
        error: null,
      },
    });

    const fetchAgentMsg: SessionOutboundMessage = {
      type: "fetch_agent_response",
      payload: {
        requestId: "req-agent",
        agent: AGENT_SNAPSHOT,
        project: null,
        error: null,
      },
    };
    expect(workspaceProjectlessForClient(fetchAgentMsg, false)).toBe(fetchAgentMsg);
  });

  test("archive heads drop projectless rows for clients that cannot show them", () => {
    const row = (workspaceId: string, projectId: string | null, seq: number) => ({
      seq,
      value: {
        workspaceId,
        name: workspaceId,
        projectId,
        projectName: projectId === null ? null : "paseo",
        branch: null,
        archivedAt: "2026-07-01T00:00:00.000Z",
        agents: [],
        background: false,
      },
    });
    const meta = { hasOlder: false, complete: true };
    const snapshot: SessionOutboundMessage = {
      type: "workspace.archive.sync.response",
      payload: {
        requestId: "req-heads",
        error: null,
        snapshot: { items: [row("owned", "proj-1", 1), row("loose", null, 2)], meta },
      },
    };
    const delta: SessionOutboundMessage = {
      type: "workspace.archive.update",
      payload: {
        epoch: "e",
        prevSeq: 2,
        seq: 3,
        event: { upserts: [row("loose", null, 3), row("owned-2", "proj-1", 3)], removals: [] },
      },
    };

    expect(workspaceProjectlessForClient(snapshot, false)).toMatchObject({
      payload: { snapshot: { items: [{ value: { workspaceId: "owned" } }], meta } },
    });
    expect(workspaceProjectlessForClient(delta, false)).toMatchObject({
      payload: { event: { upserts: [{ value: { workspaceId: "owned-2" } }] } },
    });
    expect(workspaceProjectlessForClient(snapshot, true)).toBe(snapshot);
    expect(workspaceProjectlessForClient(delta, true)).toBe(delta);
  });
});
