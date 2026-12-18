import { describe, expect, test } from "vitest";
import type { AgentSnapshotPayload, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import {
  deriveAgentStateBucket,
  getWorkspaceStateBucketPriority,
} from "@getpaseo/protocol/agent-state-bucket";
import { LegacyWorkspaces } from "./legacy-workspaces.js";

type AgentEntry = Extract<
  SessionOutboundMessage,
  { type: "fetch_agents_response" }
>["payload"]["entries"][number];
type Workspace = Extract<
  SessionOutboundMessage,
  { type: "fetch_workspaces_response" }
>["payload"]["entries"][number];
type WorkspaceUpdate = Extract<SessionOutboundMessage, { type: "workspace_update" }>;

function legacyWorkspaceId(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/\/+$/, "") || "/";
}

function baselineWorkspaceId(entry: AgentEntry): string {
  return (
    entry.agent.workspaceId ?? legacyWorkspaceId(entry.project?.checkout.cwd ?? entry.agent.cwd)
  );
}

type AgentProject = NonNullable<AgentEntry["project"]>;

function baselineWorkspaceKind(checkout: AgentProject["checkout"]): Workspace["workspaceKind"] {
  if (!checkout.isGit) return "directory";
  if (checkout.isPaseoOwnedWorktree) return "worktree";
  return "checkout";
}

function baselineWorkspaceName(entry: AgentEntry, id: string): string {
  const name = entry.project?.workspaceName?.trim();
  if (name) return name;
  const branch = entry.project?.checkout.currentBranch?.trim();
  if (branch && branch !== "HEAD") return branch;
  return id.slice(id.lastIndexOf("/") + 1);
}

function baselineGitRuntime(checkout: AgentProject["checkout"]): Workspace["gitRuntime"] {
  if (!checkout.isGit) return null;
  return {
    currentBranch: checkout.currentBranch,
    remoteUrl: checkout.remoteUrl,
    isPaseoOwnedWorktree: checkout.isPaseoOwnedWorktree,
    isDirty: null,
    aheadBehind: null,
    aheadOfOrigin: null,
    behindOfOrigin: null,
  };
}

class BaselineLegacyWorkspaces {
  private readonly agents = new Map<string, AgentEntry>();

  read(entries: AgentEntry[], reset: boolean): Workspace[] {
    if (reset) this.agents.clear();
    for (const entry of entries) this.agents.set(entry.agent.id, entry);
    const pageIds = new Set(entries.map(baselineWorkspaceId));
    return [...this.workspaces().values()].filter((workspace) => pageIds.has(workspace.id));
  }

  update(message: SessionOutboundMessage): WorkspaceUpdate[] {
    if (message.type !== "agent_update") return [];
    const before = this.workspaces();
    const update = message.payload;
    if (update.kind === "remove") this.agents.delete(update.agentId);
    else {
      const project = update.project ?? this.agents.get(update.agent.id)?.project;
      if (update.agent.archivedAt) this.agents.delete(update.agent.id);
      else if (project) this.agents.set(update.agent.id, { agent: update.agent, project });
    }
    const after = this.workspaces();
    const changes: WorkspaceUpdate[] = [];
    for (const [id, workspace] of after) {
      if (JSON.stringify(before.get(id)) !== JSON.stringify(workspace))
        changes.push({
          type: "workspace_update",
          payload: { kind: "upsert", workspace },
        });
    }
    for (const id of before.keys())
      if (!after.has(id))
        changes.push({
          type: "workspace_update",
          payload: { kind: "remove", id },
        });
    return changes;
  }

  private workspaces(): Map<string, Workspace> {
    const workspaces = new Map<string, Workspace>();
    for (const entry of this.agents.values()) {
      const { agent, project } = entry;
      if (!project) continue;
      const { checkout } = project;
      const id = baselineWorkspaceId(entry);
      const status = deriveAgentStateBucket({
        status: agent.status,
        pendingPermissionCount: agent.pendingPermissions.length,
        requiresAttention: agent.requiresAttention,
        attentionReason: agent.attentionReason,
        backgroundWork: agent.backgroundWork,
      });
      const existing = workspaces.get(id);
      if (
        existing &&
        getWorkspaceStateBucketPriority(existing.status) <= getWorkspaceStateBucketPriority(status)
      )
        continue;
      workspaces.set(id, {
        id,
        projectId: project.projectKey,
        projectDisplayName: project.projectName,
        projectCustomName: null,
        projectRootPath: checkout.mainRepoRoot ?? checkout.worktreeRoot ?? checkout.cwd,
        workspaceDirectory: checkout.cwd,
        projectKind: checkout.isGit ? "git" : "non_git",
        workspaceKind: baselineWorkspaceKind(checkout),
        name: baselineWorkspaceName(entry, id),
        title: null,
        status,
        statusEnteredAt: agent.attentionTimestamp ?? agent.updatedAt,
        activityAt: agent.updatedAt,
        archivingAt: null,
        diffStat: null,
        scripts: [],
        gitRuntime: baselineGitRuntime(checkout),
        githubRuntime: null,
        project,
      });
    }
    return workspaces;
  }
}

function makeProject(input: {
  cwd: string;
  projectKey?: string;
  projectName?: string;
  workspaceName?: string | null;
  isGit?: boolean;
  currentBranch?: string | null;
  remoteUrl?: string | null;
  isPaseoOwnedWorktree?: boolean;
  mainRepoRoot?: string | null;
}): AgentProject {
  if (input.isGit === false) {
    return {
      projectKey: input.projectKey ?? input.cwd,
      projectName: input.projectName ?? "dir",
      workspaceName: input.workspaceName,
      checkout: {
        cwd: input.cwd,
        isGit: false,
        currentBranch: null,
        remoteUrl: null,
        worktreeRoot: null,
        isPaseoOwnedWorktree: false,
        mainRepoRoot: null,
      },
    };
  }
  if (input.isPaseoOwnedWorktree) {
    return {
      projectKey: input.projectKey ?? "/repo",
      projectName: input.projectName ?? "repo",
      workspaceName: input.workspaceName,
      checkout: {
        cwd: input.cwd,
        isGit: true,
        currentBranch: input.currentBranch === undefined ? "feat" : input.currentBranch,
        remoteUrl: input.remoteUrl === undefined ? "git@example.com:org/repo.git" : input.remoteUrl,
        worktreeRoot: input.cwd,
        isPaseoOwnedWorktree: true,
        mainRepoRoot: input.mainRepoRoot ?? "/repo",
      },
    };
  }
  return {
    projectKey: input.projectKey ?? "/repo",
    projectName: input.projectName ?? "repo",
    workspaceName: input.workspaceName,
    checkout: {
      cwd: input.cwd,
      isGit: true,
      currentBranch: input.currentBranch === undefined ? "main" : input.currentBranch,
      remoteUrl: input.remoteUrl === undefined ? "git@example.com:org/repo.git" : input.remoteUrl,
      worktreeRoot: input.cwd,
      isPaseoOwnedWorktree: false,
      mainRepoRoot: input.mainRepoRoot === undefined ? "/repo" : input.mainRepoRoot,
    },
  };
}

function makeEntry(input: {
  id: string;
  cwd: string;
  workspaceId?: string;
  status?: AgentSnapshotPayload["status"];
  updatedAt?: string;
  requiresAttention?: boolean;
  attentionReason?: AgentSnapshotPayload["attentionReason"];
  attentionTimestamp?: string | null;
  archivedAt?: string | null;
  project?: AgentEntry["project"];
}): AgentEntry {
  const updatedAt = input.updatedAt ?? "2026-06-18T10:00:00.000Z";
  return {
    agent: {
      id: input.id,
      provider: "claude",
      cwd: input.cwd,
      ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
      model: null,
      createdAt: updatedAt,
      updatedAt,
      lastUserMessageAt: null,
      status: input.status ?? "idle",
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
      pendingPermissions: [],
      persistence: null,
      title: null,
      labels: {},
      ...(input.requiresAttention !== undefined
        ? { requiresAttention: input.requiresAttention }
        : {}),
      ...(input.attentionReason !== undefined ? { attentionReason: input.attentionReason } : {}),
      ...(input.attentionTimestamp !== undefined
        ? { attentionTimestamp: input.attentionTimestamp }
        : {}),
      ...(input.archivedAt !== undefined ? { archivedAt: input.archivedAt } : {}),
    },
    project: input.project === undefined ? makeProject({ cwd: input.cwd }) : input.project,
  };
}

function upsertMessage(entry: AgentEntry, includeProject = true): SessionOutboundMessage {
  return {
    type: "agent_update",
    payload: {
      kind: "upsert",
      agent: entry.agent,
      ...(includeProject ? { project: entry.project } : {}),
    },
  };
}

function removeMessage(agentId: string): SessionOutboundMessage {
  return {
    type: "agent_update",
    payload: { kind: "remove", agentId },
  };
}

function createPair() {
  const opt = new LegacyWorkspaces((value) => value as AgentSnapshotPayload);
  const base = new BaselineLegacyWorkspaces();
  return {
    read(entries: AgentEntry[], reset: boolean) {
      const actual = opt.read(entries, reset);
      const expected = base.read(entries, reset);
      expect(actual).toEqual(expected);
      return actual;
    },
    update(message: SessionOutboundMessage) {
      const actual = opt.update(message);
      const expected = base.update(message);
      expect(actual).toEqual(expected);
      return actual;
    },
  };
}

describe("LegacyWorkspaces", () => {
  test("creates, updates, ignores no-op updates, and deletes workspaces", () => {
    const pair = createPair();
    const e1 = makeEntry({ id: "a1", cwd: "/repo/ws1", status: "idle" });

    // Non-agent_update message is a no-op
    expect(
      pair.update({
        type: "status",
        payload: { status: "pong" },
      } as SessionOutboundMessage),
    ).toEqual([]);

    // Unknown agent without project is a no-op
    expect(pair.update(upsertMessage(e1, false))).toEqual([]);

    // Insert creates workspace
    const created = pair.update(upsertMessage(e1));
    expect(created).toHaveLength(1);
    expect(created[0]!.payload.kind).toBe("upsert");

    // Identical update is a no-op
    expect(pair.update(upsertMessage(e1))).toEqual([]);
    expect(pair.update(upsertMessage(e1, false))).toEqual([]);

    // Status change emits upsert
    const e1Running = makeEntry({
      id: "a1",
      cwd: "/repo/ws1",
      status: "running",
      updatedAt: "2026-06-18T10:01:00.000Z",
    });
    const promoted = pair.update(upsertMessage(e1Running, false));
    expect(promoted).toHaveLength(1);
    expect(promoted[0]!.payload).toMatchObject({
      kind: "upsert",
      workspace: {
        id: "/repo/ws1",
        status: "running",
        activityAt: "2026-06-18T10:01:00.000Z",
      },
    });

    // Removing unknown agent is a no-op
    expect(pair.update(removeMessage("does-not-exist"))).toEqual([]);

    // Removing last agent emits remove
    expect(pair.update(removeMessage("a1"))).toEqual([
      {
        type: "workspace_update",
        payload: { kind: "remove", id: "/repo/ws1" },
      },
    ]);
  });

  test("emits only the remote change when the timestamp stays fixed", () => {
    const pair = createPair();
    const cwd = "/repo/ws1";
    const entry = (remoteUrl: string) =>
      makeEntry({
        id: "a1",
        cwd,
        project: makeProject({ cwd, remoteUrl }),
      });
    pair.read([entry("https://example.org/a")], true);
    expect(pair.update(upsertMessage(entry("https://example.org/a")))).toEqual([]);
    const remoteUrl = "https://example.org/b";
    expect(pair.update(upsertMessage(entry(remoteUrl)))).toMatchObject([
      { payload: { kind: "upsert", workspace: { project: { checkout: { remoteUrl } } } } },
    ]);
  });

  test("leaves projectless agents out of legacy workspaces", () => {
    const pair = createPair();
    const a1 = makeEntry({ id: "a1", cwd: "/repo/ws1" });
    const a2 = makeEntry({ id: "a2", cwd: "/repo/ws1", status: "running" });
    expect(pair.read([a1, a2], true).map((workspace) => workspace.status)).toEqual(["running"]);
    const a2Projectless = makeEntry({
      id: "a2",
      cwd: "/repo/ws1",
      status: "running",
      project: null,
    });
    expect(pair.read([a2Projectless], false).map((workspace) => workspace.status)).toEqual([
      "done",
    ]);
    expect(pair.read([a1], false).map((workspace) => workspace.status)).toEqual(["done"]);
    // a2 keeps its place ahead of a3 when its project returns.
    const a3 = makeEntry({ id: "a3", cwd: "/repo/ws1", updatedAt: "2026-06-18T10:05:00.000Z" });
    pair.read([a3], false);
    pair.update(removeMessage("a1"));
    expect(pair.read([makeEntry({ id: "a2", cwd: "/repo/ws1" })], false)).toHaveLength(1);
    expect(pair.read([makeEntry({ id: "a4", cwd: "/scratch", project: null })], true)).toEqual([]);
  });

  test("handles priority promotion, demotion, and insertion-order tie-breaking", () => {
    const pair = createPair();
    const a1 = makeEntry({
      id: "a1",
      cwd: "/repo/ws1",
      status: "idle",
      updatedAt: "2026-06-18T10:00:00.000Z",
    });
    const a2 = makeEntry({
      id: "a2",
      cwd: "/repo/ws1",
      status: "idle",
      updatedAt: "2026-06-18T10:01:00.000Z",
    });
    const a3 = makeEntry({
      id: "a3",
      cwd: "/repo/ws1",
      status: "running",
      updatedAt: "2026-06-18T10:02:00.000Z",
    });

    pair.read([a1, a2], true);

    // Updating non-winning equal-priority agent is a no-op
    expect(
      pair.update(
        upsertMessage(
          makeEntry({
            id: "a2",
            cwd: "/repo/ws1",
            status: "idle",
            updatedAt: "2026-06-18T10:05:00.000Z",
          }),
        ),
      ),
    ).toEqual([]);

    // Adding higher-priority agent promotes it to winner
    const added = pair.update(upsertMessage(a3));
    expect(added).toHaveLength(1);
    expect(added[0]!.payload).toMatchObject({
      kind: "upsert",
      workspace: {
        id: "/repo/ws1",
        status: "running",
        activityAt: "2026-06-18T10:02:00.000Z",
      },
    });

    // Demoting winner back to idle restores a1 (earliest insertion order), not a2
    const demoted = pair.update(
      upsertMessage(
        makeEntry({
          id: "a3",
          cwd: "/repo/ws1",
          status: "idle",
          updatedAt: "2026-06-18T10:06:00.000Z",
        }),
      ),
    );
    expect(demoted).toHaveLength(1);
    expect(demoted[0]!.payload).toMatchObject({
      kind: "upsert",
      workspace: {
        id: "/repo/ws1",
        status: "done",
        activityAt: "2026-06-18T10:00:00.000Z",
      },
    });

    // Archiving a1 promotes a2 (order 1 < order 2)
    const archived = pair.update(
      upsertMessage(
        makeEntry({
          id: "a1",
          cwd: "/repo/ws1",
          status: "idle",
          archivedAt: "2026-06-18T10:07:00.000Z",
        }),
      ),
    );
    expect(archived).toHaveLength(1);
    expect(archived[0]!.payload).toMatchObject({
      kind: "upsert",
      workspace: {
        id: "/repo/ws1",
        status: "done",
        activityAt: "2026-06-18T10:05:00.000Z",
      },
    });
  });

  test("handles agent moving between workspaces with exact event ordering and tie-breaking", () => {
    const pair = createPair();
    // Insert a1 (order 0) in ws1, a2 (order 1) in ws1, a3 (order 2) in ws2
    pair.read(
      [
        makeEntry({
          id: "a1",
          cwd: "/repo/ws1",
          status: "idle",
          updatedAt: "2026-06-18T10:00:00.000Z",
        }),
        makeEntry({
          id: "a2",
          cwd: "/repo/ws1",
          status: "idle",
          updatedAt: "2026-06-18T10:01:00.000Z",
        }),
        makeEntry({
          id: "a3",
          cwd: "/repo/ws2",
          status: "idle",
          updatedAt: "2026-06-18T10:02:00.000Z",
        }),
      ],
      true,
    );

    // Move a1 (order 0) from ws1 to ws2:
    // - ws1 loses its winner a1 -> a2 (order 1) becomes ws1 winner (minOrder = 1)
    // - ws2 gains a1 (order 0 < a3 order 2) -> a1 becomes ws2 winner (minOrder = 0)
    // Both ws1 and ws2 emit upserts; ws2 must come FIRST because minOrder 0 < 1!
    const movedBoth = pair.update(
      upsertMessage(
        makeEntry({
          id: "a1",
          cwd: "/repo/ws2",
          status: "idle",
          updatedAt: "2026-06-18T10:03:00.000Z",
        }),
      ),
    );
    expect(movedBoth).toHaveLength(2);
    expect(
      movedBoth.map((u) => (u.payload.kind === "upsert" ? u.payload.workspace.id : "")),
    ).toEqual(["/repo/ws2", "/repo/ws1"]);

    // Move sole remaining agent a2 from ws1 to ws3 -> ws3 upsert first, ws1 remove second
    const movedEmpty = pair.update(
      upsertMessage(
        makeEntry({
          id: "a2",
          cwd: "/repo/ws3",
          status: "running",
          updatedAt: "2026-06-18T10:04:00.000Z",
        }),
      ),
    );
    expect(movedEmpty).toHaveLength(2);
    expect(movedEmpty[0]!.payload.kind).toBe("upsert");
    expect(movedEmpty[1]!.payload).toEqual({ kind: "remove", id: "/repo/ws1" });
  });

  test("read(entries, reset) preserves workspace order across paginated reads and duplicate IDs", () => {
    const pair = createPair();
    const page1 = pair.read(
      [
        makeEntry({
          id: "a1",
          cwd: "/repo/ws1",
          updatedAt: "2026-06-18T10:00:00.000Z",
        }),
        makeEntry({
          id: "a2",
          cwd: "/repo/ws2",
          updatedAt: "2026-06-18T10:01:00.000Z",
        }),
      ],
      true,
    );
    expect(page1.map((w) => w.id)).toEqual(["/repo/ws1", "/repo/ws2"]);

    // Page 2 mentions ws3 first and ws1 second; ws1 was already seen earlier so ws1 comes first
    const page2 = pair.read(
      [
        makeEntry({
          id: "a3",
          cwd: "/repo/ws3",
          updatedAt: "2026-06-18T10:02:00.000Z",
        }),
        makeEntry({
          id: "a4",
          cwd: "/repo/ws1",
          status: "running",
          updatedAt: "2026-06-18T10:03:00.000Z",
        }),
      ],
      false,
    );
    expect(page2.map((w) => w.id)).toEqual(["/repo/ws1", "/repo/ws3"]);
    expect(page2[0]!.status).toBe("running");

    // Duplicate agent ID moving workspaces within a single reset read
    const dupPage = pair.read(
      [
        makeEntry({
          id: "x1",
          cwd: "/repo/old",
          updatedAt: "2026-06-18T10:00:00.000Z",
        }),
        makeEntry({
          id: "x2",
          cwd: "/repo/mid",
          updatedAt: "2026-06-18T10:01:00.000Z",
        }),
        makeEntry({
          id: "x1",
          cwd: "/repo/new",
          updatedAt: "2026-06-18T10:02:00.000Z",
        }),
      ],
      true,
    );
    expect(dupPage.map((w) => w.id)).toEqual(["/repo/new", "/repo/mid"]);
  });

  test("matches baseline across 600 randomized reads, upserts, moves, archives, and removes", () => {
    const pair = createPair();
    let seed = 0x51a7c0de;
    const nextInt = (max: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % max;
    };

    const statuses: AgentSnapshotPayload["status"][] = ["idle", "running", "error"];
    const workspaces = Array.from({ length: 12 }, (_, i) => `/repo/ws-${i}`);
    const agentIds = Array.from({ length: 30 }, (_, i) => `agent-${i}`);
    let tick = 0;

    const randomEntry = (id: string, wsIdx: number): AgentEntry => {
      tick++;
      const cwd = workspaces[wsIdx]!;
      const status = statuses[nextInt(statuses.length)]!;
      const requiresAttention = nextInt(5) === 0;
      const isGit = wsIdx % 4 !== 0;
      const isWorktree = isGit && wsIdx % 3 === 0;
      let currentBranch: string | null = null;
      if (isGit) {
        currentBranch = nextInt(4) === 0 ? "HEAD" : `branch-${nextInt(3)}`;
      }
      const project = makeProject({
        cwd,
        projectKey: `/proj-${wsIdx % 3}`,
        projectName: `proj-${wsIdx % 3}`,
        workspaceName: nextInt(3) === 0 ? `custom-${wsIdx}` : null,
        isGit,
        currentBranch,
        isPaseoOwnedWorktree: isWorktree,
      });
      return makeEntry({
        id,
        cwd,
        workspaceId: nextInt(3) === 0 ? undefined : cwd,
        status,
        updatedAt: `2026-06-18T10:${String(Math.floor(tick / 60) % 60).padStart(
          2,
          "0",
        )}:${String(tick % 60).padStart(2, "0")}.000Z`,
        requiresAttention,
        attentionReason: requiresAttention ? "finished" : null,
        attentionTimestamp: requiresAttention
          ? `2026-06-18T11:00:${String(tick % 60).padStart(2, "0")}.000Z`
          : null,
        project,
      });
    };

    // Initial snapshot
    const initial = Array.from({ length: 15 }, (_, i) => randomEntry(agentIds[i]!, i % 6));
    pair.read(initial, true);

    for (let step = 0; step < 600; step++) {
      const op = nextInt(100);
      if (op < 8) {
        // Paginated or reset read
        const count = 1 + nextInt(6);
        const batch = Array.from({ length: count }, () =>
          randomEntry(agentIds[nextInt(agentIds.length)]!, nextInt(workspaces.length)),
        );
        pair.read(batch, op < 2);
      } else if (op < 25) {
        // Remove agent
        pair.update(removeMessage(agentIds[nextInt(agentIds.length)]!));
      } else if (op < 35) {
        // Archive agent
        const entry = randomEntry(agentIds[nextInt(agentIds.length)]!, nextInt(workspaces.length));
        entry.agent.archivedAt = "2026-06-18T12:00:00.000Z";
        pair.update(upsertMessage(entry, nextInt(2) === 0));
      } else {
        // Upsert (create, same-ws update, or cross-ws move)
        const entry = randomEntry(agentIds[nextInt(agentIds.length)]!, nextInt(workspaces.length));
        pair.update(upsertMessage(entry, nextInt(4) !== 0));
      }
    }
  });
});
