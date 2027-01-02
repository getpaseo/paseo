import { expect, it } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { WorkspaceDescriptorPayload } from "@getpaseo/protocol/messages";
import {
  normalizeProjectDescriptor,
  normalizeWorkspaceDescriptor,
  useSessionStore,
} from "@/stores/session-store";
import {
  clearWorkspaceArchivePending,
  markWorkspaceArchivePending,
  markWorkspaceArchiveUndoPending,
  settleWorkspaceArchiveIntent,
} from "@/contexts/session-workspace-upserts";
import { useWorkspaceSetupStore } from "@/stores/workspace-setup-store";
import { WorkspaceDirectoryReplica } from "./workspace-replica";

function workspace(id: string, projectId = "project"): WorkspaceDescriptorPayload {
  return {
    id,
    projectId,
    projectDisplayName: projectId,
    projectRootPath: `/repo/${projectId}`,
    workspaceDirectory: `/repo/${projectId}/${id}`,
    projectKind: "git",
    workspaceKind: "worktree",
    name: id,
    title: id,
    status: "done",
    activityAt: null,
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
  };
}

it("commits workspace and project-parent state with filtered removals", () => {
  const serverId = "workspace-replica";
  const store = useSessionStore.getState();
  store.initializeSession(serverId, null as unknown as DaemonClient);
  const replica = new WorkspaceDirectoryReplica(serverId);
  const empty = normalizeProjectDescriptor({
    projectId: "empty",
    projectDisplayName: "Empty",
    projectRootPath: "/repo/empty",
    projectKind: "git",
  });
  replica.commitSnapshot(
    {
      workspaces: new Map([
        ["kept", normalizeWorkspaceDescriptor(workspace("kept"))],
        ["filtered", normalizeWorkspaceDescriptor(workspace("filtered", "filtered-project"))],
      ]),
      projects: new Map([[empty.projectId, empty]]),
    },
    [{ kind: "remove", id: "filtered", removedProjectId: "filtered-project" }],
  );

  const session = useSessionStore.getState().sessions[serverId];
  expect(Array.from(session?.workspaces.keys() ?? [])).toEqual(["kept"]);
  expect(Array.from(session?.projects.keys() ?? [])).toEqual(["empty"]);
  store.clearSession(serverId);
});

it("keeps a workspace with no project through project updates and removals", () => {
  const serverId = "no-project-replica";
  const store = useSessionStore.getState();
  store.initializeSession(serverId, null as unknown as DaemonClient);
  const replica = new WorkspaceDirectoryReplica(serverId);
  const scratch = normalizeWorkspaceDescriptor({
    ...workspace("scratch"),
    projectId: null,
    projectDisplayName: null,
    projectRootPath: null,
    projectKind: null,
    workspaceDirectory: "/managed/scratch",
  });
  const owned = normalizeWorkspaceDescriptor(workspace("owned", "paseo"));
  const paseo = normalizeProjectDescriptor({
    projectId: "paseo",
    projectDisplayName: "Paseo",
    projectRootPath: "/repo/paseo",
    projectKind: "git",
  });

  replica.commitSnapshot(
    {
      workspaces: new Map([
        [scratch.id, scratch],
        [owned.id, owned],
      ]),
      projects: new Map([[paseo.projectId, paseo]]),
    },
    [
      {
        kind: "upsert",
        project: {
          projectId: "paseo",
          projectDisplayName: "Renamed",
          projectRootPath: "/repo/paseo",
          projectKind: "git",
        },
      },
      { kind: "remove", projectId: "paseo" },
    ],
  );

  const session = useSessionStore.getState().sessions[serverId];
  expect(Array.from(session?.workspaces.keys() ?? [])).toEqual(["scratch"]);
  expect(session?.workspaces.get("scratch")).toMatchObject({
    projectId: null,
    projectDisplayName: null,
  });
  store.clearSession(serverId);
});

it("commits the authoritative snapshot before buffered project updates", () => {
  const serverId = "project-update-replica";
  const store = useSessionStore.getState();
  store.initializeSession(serverId, null as unknown as DaemonClient);
  const replica = new WorkspaceDirectoryReplica(serverId);
  const attachedMain = normalizeWorkspaceDescriptor(workspace("attached-main", "attached"));
  const attachedFeature = normalizeWorkspaceDescriptor(workspace("attached-feature", "attached"));
  const removed = normalizeWorkspaceDescriptor(workspace("removed", "removed"));
  const unrelated = normalizeWorkspaceDescriptor(workspace("unrelated", "unrelated"));
  const staleAttachedProject = normalizeProjectDescriptor({
    projectId: "attached",
    projectDisplayName: "Stale attached project",
    projectRootPath: "/repo/attached",
    projectKind: "git",
  });
  const removedProject = normalizeProjectDescriptor({
    projectId: "removed",
    projectDisplayName: "Removed project",
    projectRootPath: "/repo/removed",
    projectKind: "git",
  });
  const unchangedEmptyProject = normalizeProjectDescriptor({
    projectId: "unchanged-empty",
    projectDisplayName: "Unchanged empty project",
    projectRootPath: "/repo/unchanged-empty",
    projectKind: "git",
  });

  replica.commitSnapshot(
    {
      workspaces: new Map([
        [attachedMain.id, attachedMain],
        [attachedFeature.id, attachedFeature],
        [removed.id, removed],
        [unrelated.id, unrelated],
      ]),
      projects: new Map([
        [staleAttachedProject.projectId, staleAttachedProject],
        [removedProject.projectId, removedProject],
        [unchangedEmptyProject.projectId, unchangedEmptyProject],
      ]),
    },
    [
      {
        kind: "upsert",
        project: {
          projectId: "attached",
          projectKey: "remote:github.com/acme/attached",
          projectDisplayName: "Renamed attached project",
          projectCustomName: "Personal name",
          projectRootPath: "/moved/attached",
          projectKind: "directory",
        },
      },
      {
        kind: "upsert",
        project: {
          projectId: "new-empty",
          projectDisplayName: "New empty project",
          projectRootPath: "/repo/new-empty",
          projectKind: "directory",
        },
      },
      { kind: "remove", projectId: "removed" },
    ],
  );

  const session = useSessionStore.getState().sessions[serverId];
  expect(session?.workspaces.get(attachedMain.id)).toMatchObject({
    projectDisplayName: "Renamed attached project",
    projectCustomName: "Personal name",
    projectRootPath: "/moved/attached",
    projectKind: "directory",
  });
  expect(session?.workspaces.get(attachedFeature.id)).toMatchObject({
    projectDisplayName: "Renamed attached project",
    projectRootPath: "/moved/attached",
  });
  expect(session?.workspaces.has(removed.id)).toBe(false);
  expect(session?.workspaces.get(unrelated.id)).toBe(unrelated);
  expect(Array.from(session?.projects.keys() ?? [])).toEqual([
    "attached",
    "unchanged-empty",
    "new-empty",
  ]);
  expect(session?.projects.get("unchanged-empty")).toBe(unchangedEmptyProject);
  expect(session?.projects.get("new-empty")).toMatchObject({
    projectDisplayName: "New empty project",
    projectRootPath: "/repo/new-empty",
  });
  store.clearSession(serverId);
});

it("preserves unchanged project identity when another project changes", () => {
  const serverId = "project-identity";
  const store = useSessionStore.getState();
  store.initializeSession(serverId, null as unknown as DaemonClient);
  const replica = new WorkspaceDirectoryReplica(serverId);
  const first = normalizeProjectDescriptor({
    projectId: "first",
    projectDisplayName: "First",
    projectRootPath: "/repo/first",
    projectKind: "git",
  });
  const second = normalizeProjectDescriptor({
    projectId: "second",
    projectDisplayName: "Second",
    projectRootPath: "/repo/second",
    projectKind: "git",
  });
  replica.commitSnapshot(
    {
      workspaces: new Map(),
      projects: new Map([
        ["first", first],
        ["second", second],
      ]),
    },
    [],
  );
  const previousSecond = useSessionStore.getState().sessions[serverId]?.projects.get("second");

  replica.commitSnapshot(
    {
      workspaces: new Map(),
      projects: new Map([
        ["first", { ...first, projectDisplayName: "Updated" }],
        ["second", { ...second }],
      ]),
    },
    [],
  );

  expect(useSessionStore.getState().sessions[serverId]?.projects.get("second")).toBe(
    previousSecond,
  );
  store.clearSession(serverId);
});

it("does not invent a null-key project from a workspace update", () => {
  const serverId = "workspace-before-project-update";
  const store = useSessionStore.getState();
  store.initializeSession(serverId, null as unknown as DaemonClient);
  const replica = new WorkspaceDirectoryReplica(serverId);

  replica.applyDelta({ kind: "upsert", workspace: workspace("main", "fresh-project") });

  const session = useSessionStore.getState().sessions[serverId];
  expect(session?.workspaces.has("main")).toBe(true);
  expect(session?.projects.has("fresh-project")).toBe(false);
  store.clearSession(serverId);
});

it("does not restore a targeted cached workspace while its archive is pending", () => {
  const serverId = "cached-workspace-during-archive";
  const workspaceId = "archived-workspace";
  const store = useSessionStore.getState();
  store.initializeSession(serverId, null as unknown as DaemonClient);
  const replica = new WorkspaceDirectoryReplica(serverId);
  markWorkspaceArchivePending({ serverId, workspaceId });

  try {
    replica.commitCachedWorkspace(normalizeWorkspaceDescriptor(workspace(workspaceId)), undefined);

    expect(useSessionStore.getState().sessions[serverId]?.workspaces.has(workspaceId)).toBe(false);
  } finally {
    clearWorkspaceArchivePending({ serverId, workspaceId });
    store.clearSession(serverId);
  }
});

it("setup metadata from directory snapshots and transitions resets failure surfacing without details", () => {
  const serverId = "setup-metadata";
  useSessionStore.getState().initializeSession(serverId, null as unknown as DaemonClient);
  const replica = new WorkspaceDirectoryReplica(serverId);
  const identity = { serverId, workspaceId: "setup" };
  const store = useWorkspaceSetupStore.getState();
  replica.commitSnapshot(
    {
      workspaces: new Map([
        ["setup", normalizeWorkspaceDescriptor({ ...workspace("setup"), setupStatus: "blocked" })],
      ]),
      projects: new Map(),
    },
    [],
  );
  expect(useSessionStore.getState().sessions[serverId].workspaces.get("setup")?.setupStatus).toBe(
    "blocked",
  );
  expect(store.claimFailedSetupSurface({ ...identity, status: "blocked" })).toBe(true);
  replica.applyDelta({
    kind: "upsert",
    workspace: { ...workspace("setup"), setupStatus: "running" },
  });
  replica.applyDelta({
    kind: "upsert",
    workspace: { ...workspace("setup"), setupStatus: "failed" },
  });
  expect(useSessionStore.getState().sessions[serverId].workspaces.get("setup")?.setupStatus).toBe(
    "failed",
  );
  expect(store.claimFailedSetupSurface({ ...identity, status: "failed" })).toBe(true);
  expect(store.claimFailedSetupSurface({ ...identity, status: "failed" })).toBe(false);
  expect(useWorkspaceSetupStore.getState().snapshots).toEqual({});
});

it("keeps a live workspace update when an older creation snapshot arrives", () => {
  const serverId = "workspace-create-after-pin";
  const store = useSessionStore.getState();
  store.initializeSession(serverId, null as unknown as DaemonClient);
  const replica = new WorkspaceDirectoryReplica(serverId);
  const initial = workspace("new");
  const pinned = {
    ...initial,
    pinnedAt: "2026-09-26T00:00:00.000Z",
    title: "Updated title",
  };

  try {
    replica.applyDelta({ kind: "upsert", workspace: pinned });
    const accepted = useSessionStore.getState().sessions[serverId]?.workspaces.get(initial.id);

    expect(replica.acceptWorkspaces([normalizeWorkspaceDescriptor(initial)])).toEqual([]);
    expect(replica.snapshot().workspaces.get(initial.id)).toEqual(
      normalizeWorkspaceDescriptor(pinned),
    );
    expect(useSessionStore.getState().sessions[serverId]?.workspaces.get(initial.id)).toBe(
      accepted,
    );
  } finally {
    store.clearSession(serverId);
  }
});

it("seeds missing workspaces before live updates and in a mixed creation batch", () => {
  const serverId = "workspace-create-before-pin";
  const store = useSessionStore.getState();
  store.initializeSession(serverId, null as unknown as DaemonClient);
  const replica = new WorkspaceDirectoryReplica(serverId);
  const initial = normalizeWorkspaceDescriptor(workspace("new"));
  const second = normalizeWorkspaceDescriptor(workspace("second"));
  const pinned = { ...workspace(initial.id), pinnedAt: "2026-09-26T00:00:00.000Z" };

  try {
    expect(replica.acceptWorkspaces([initial])).toEqual([
      { kind: "workspace", type: "upsert", id: initial.id, value: initial },
    ]);
    expect(useSessionStore.getState().sessions[serverId]?.workspaces.get(initial.id)).toEqual(
      initial,
    );

    replica.applyDelta({ kind: "upsert", workspace: pinned });
    expect(replica.acceptWorkspaces([initial, second])).toEqual([
      { kind: "workspace", type: "upsert", id: second.id, value: second },
    ]);
    expect([...useSessionStore.getState().sessions[serverId]!.workspaces.values()]).toEqual([
      normalizeWorkspaceDescriptor(pinned),
      second,
    ]);
  } finally {
    store.clearSession(serverId);
  }
});

it("keeps a manual unpin when a stale pinned snapshot arrives", () => {
  const serverId = "workspace-manual-unpin";
  const store = useSessionStore.getState();
  store.initializeSession(serverId, null as unknown as DaemonClient);
  const replica = new WorkspaceDirectoryReplica(serverId);
  const pinned = { ...workspace("new"), pinnedAt: "2026-09-26T00:00:00.000Z" };
  const unpinned = { ...pinned, pinnedAt: null };

  try {
    replica.acceptWorkspaces([normalizeWorkspaceDescriptor(pinned)]);
    replica.applyDelta({ kind: "upsert", workspace: unpinned });
    expect(replica.acceptWorkspaces([normalizeWorkspaceDescriptor(pinned)])).toEqual([]);
    expect(useSessionStore.getState().sessions[serverId]?.workspaces.get(pinned.id)).toEqual(
      normalizeWorkspaceDescriptor(unpinned),
    );
  } finally {
    store.clearSession(serverId);
  }
});

it("restores a missing workspace after an archive failure without replacing a live row", () => {
  const serverId = "workspace-archive-rollback";
  const store = useSessionStore.getState();
  store.initializeSession(serverId, null as unknown as DaemonClient);
  const replica = new WorkspaceDirectoryReplica(serverId);
  const initial = normalizeWorkspaceDescriptor(workspace("new"));

  try {
    replica.acceptWorkspaces([initial]);
    markWorkspaceArchivePending({ serverId, workspaceId: initial.id });
    replica.removeWorkspaceSnapshot(initial.id);
    expect(replica.acceptWorkspaces([initial])).toEqual([]);
    expect(useSessionStore.getState().sessions[serverId]?.workspaces.has(initial.id)).toBe(false);

    clearWorkspaceArchivePending({ serverId, workspaceId: initial.id });
    expect(replica.acceptWorkspaces([initial])).toEqual([
      { kind: "workspace", type: "upsert", id: initial.id, value: initial },
    ]);
    expect(useSessionStore.getState().sessions[serverId]?.workspaces.get(initial.id)).toEqual(
      initial,
    );

    const updated = { ...workspace(initial.id), title: "Updated during archive" };
    replica.applyDelta({ kind: "upsert", workspace: updated });
    expect(replica.acceptWorkspaces([initial])).toEqual([]);
    expect(useSessionStore.getState().sessions[serverId]?.workspaces.get(initial.id)).toEqual(
      normalizeWorkspaceDescriptor(updated),
    );
  } finally {
    clearWorkspaceArchivePending({ serverId, workspaceId: initial.id });
    store.clearSession(serverId);
  }
});

it("keeps a workspace whose archive is being undone when the host reports its removal", () => {
  const serverId = "workspace-archive-undo";
  const store = useSessionStore.getState();
  store.initializeSession(serverId, null as unknown as DaemonClient);
  const replica = new WorkspaceDirectoryReplica(serverId);
  const restored = normalizeWorkspaceDescriptor(workspace("restored"));

  const undo = markWorkspaceArchiveUndoPending({ serverId, workspaceId: restored.id });
  try {
    replica.acceptWorkspaces([restored]);

    expect(replica.applyDelta({ kind: "remove", id: restored.id })).toEqual([]);
    expect(useSessionStore.getState().sessions[serverId]?.workspaces.has(restored.id)).toBe(true);

    settleWorkspaceArchiveIntent(undo);
    replica.applyDelta({ kind: "remove", id: restored.id });
    expect(useSessionStore.getState().sessions[serverId]?.workspaces.has(restored.id)).toBe(false);
  } finally {
    settleWorkspaceArchiveIntent(undo);
    store.clearSession(serverId);
  }
});

it("keeps a workspace whose archive is being undone when a refresh snapshot omits it", () => {
  const serverId = "workspace-archive-undo-refresh";
  const store = useSessionStore.getState();
  store.initializeSession(serverId, null as unknown as DaemonClient);
  const replica = new WorkspaceDirectoryReplica(serverId);
  const restored = normalizeWorkspaceDescriptor(workspace("restored"));
  const other = normalizeWorkspaceDescriptor(workspace("other"));
  const workspaceIds = () => [
    ...(useSessionStore.getState().sessions[serverId]?.workspaces.keys() ?? []),
  ];

  const undo = markWorkspaceArchiveUndoPending({ serverId, workspaceId: restored.id });
  try {
    replica.acceptWorkspaces([restored]);

    replica.commitSnapshot({ workspaces: new Map([[other.id, other]]), projects: new Map() }, []);
    expect(workspaceIds().sort()).toEqual(["other", "restored"]);

    settleWorkspaceArchiveIntent(undo);
    replica.commitSnapshot({ workspaces: new Map([[other.id, other]]), projects: new Map() }, []);
    expect(workspaceIds()).toEqual(["other"]);
  } finally {
    settleWorkspaceArchiveIntent(undo);
    store.clearSession(serverId);
  }
});

it("commits incremental workspace/project snapshots with a single store update and preserves untouched refs", () => {
  const serverId = "workspace-incremental-sync";
  const store = useSessionStore.getState();
  store.initializeSession(serverId, null as unknown as DaemonClient);
  const replica = new WorkspaceDirectoryReplica(serverId);
  const kept = normalizeWorkspaceDescriptor(workspace("kept", "p1"));
  const removed = normalizeWorkspaceDescriptor(workspace("removed", "p1"));
  const added = normalizeWorkspaceDescriptor(workspace("added", "p2"));
  const p1 = normalizeProjectDescriptor({
    projectId: "p1",
    projectDisplayName: "Project 1",
    projectRootPath: "/repo/p1",
    projectKind: "git",
  });
  const p2 = normalizeProjectDescriptor({
    projectId: "p2",
    projectDisplayName: "Project 2",
    projectRootPath: "/repo/p2",
    projectKind: "git",
  });

  try {
    replica.commitSnapshot(
      {
        workspaces: new Map([
          [kept.id, kept],
          [removed.id, removed],
        ]),
        projects: new Map([[p1.projectId, p1]]),
      },
      [],
    );
    const prevKept = useSessionStore.getState().sessions[serverId]?.workspaces.get("kept");
    const prevP1 = useSessionStore.getState().sessions[serverId]?.projects.get("p1");

    let updates = 0;
    const unsubscribe = useSessionStore.subscribe(() => {
      updates += 1;
    });
    const mutations = replica.commitSnapshot(
      {
        workspaces: new Map([[added.id, added]]),
        projects: new Map([[p2.projectId, p2]]),
        syncModes: { workspaces: "changes", projects: "changes" },
        touchedWorkspaceIds: new Set(["added", "removed"]),
        touchedProjectIds: new Set(["p2"]),
      },
      [],
    );
    unsubscribe();

    const session = useSessionStore.getState().sessions[serverId]!;
    expect(updates).toBe(1);
    expect(session.workspaces.get("kept")).toBe(prevKept);
    expect(session.workspaces.has("removed")).toBe(false);
    expect(session.workspaces.get("added")).toBe(added);
    expect(session.projects.get("p1")).toBe(prevP1);
    expect(session.projects.get("p2")).toBe(p2);
    expect(mutations).toEqual([]);
  } finally {
    store.clearSession(serverId);
  }
});

it("batches applyDeltas and acceptWorkspaces into a single session store update", () => {
  const serverId = "workspace-batch-updates";
  const store = useSessionStore.getState();
  store.initializeSession(serverId, null as unknown as DaemonClient);
  const replica = new WorkspaceDirectoryReplica(serverId);

  try {
    let updates = 0;
    const unsubscribe = useSessionStore.subscribe(() => {
      updates += 1;
    });
    replica.acceptWorkspaces([
      normalizeWorkspaceDescriptor(workspace("a")),
      normalizeWorkspaceDescriptor(workspace("b")),
      normalizeWorkspaceDescriptor(workspace("c")),
    ]);
    expect(updates).toBe(1);

    updates = 0;
    replica.applyDeltas([
      {
        kind: "upsert",
        project: {
          projectId: "p-new",
          projectDisplayName: "New",
          projectRootPath: "/repo/p-new",
          projectKind: "git",
        },
      },
      { kind: "upsert", workspace: workspace("d", "p-new") },
      { kind: "remove", id: "b" },
      {
        kind: "script_status",
        update: {
          workspaceId: "  a  ",
          scripts: [
            {
              scriptName: "dev",
              type: "service",
              hostname: "dev.paseo.localhost",
              port: 3000,
              proxyUrl: null,
              lifecycle: "running",
              health: "healthy",
              exitCode: null,
              terminalId: null,
            },
          ],
        },
      },
    ]);
    unsubscribe();

    expect(updates).toBe(1);
    const session = useSessionStore.getState().sessions[serverId]!;
    expect(Array.from(session.workspaces.keys()).sort()).toEqual(["a", "c", "d"]);
    expect(session.workspaces.get("a")?.scripts[0]?.scriptName).toBe("dev");
    expect(session.projects.has("p-new")).toBe(true);
  } finally {
    store.clearSession(serverId);
  }
});

it("merges commitCached with existing live entries without overwriting them", () => {
  const serverId = "workspace-commit-cached-merge";
  const store = useSessionStore.getState();
  store.initializeSession(serverId, null as unknown as DaemonClient);
  const replica = new WorkspaceDirectoryReplica(serverId);
  const livePayload: WorkspaceDescriptorPayload = { ...workspace("shared"), title: "Live Title" };
  const stale = normalizeWorkspaceDescriptor({ ...workspace("shared"), title: "Stale Title" });
  const cachedOnly = normalizeWorkspaceDescriptor(workspace("cached-only"));

  try {
    replica.applyDelta({ kind: "upsert", workspace: livePayload });
    replica.commitCached({
      workspaces: new Map([
        ["shared", stale],
        ["cached-only", cachedOnly],
      ]),
      projects: new Map(),
    });
    const session = useSessionStore.getState().sessions[serverId]!;
    expect(session.workspaces.get("shared")?.title).toBe("Live Title");
    expect(session.workspaces.get("cached-only")?.id).toBe("cached-only");
    expect(session.hasWorkspaceDirectorySnapshot).toBe(true);
  } finally {
    store.clearSession(serverId);
  }
});
