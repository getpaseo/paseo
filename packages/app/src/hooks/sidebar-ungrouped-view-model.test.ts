import { describe, expect, it } from "vitest";
import type { SidebarWorkspaceEntry } from "./sidebar-workspaces-view-model";
import { sortUngroupedWorkspaces } from "./sidebar-ungrouped-view-model";

function ws(
  input: Partial<SidebarWorkspaceEntry> & { workspaceKey: string },
): SidebarWorkspaceEntry {
  return {
    serverId: "srv",
    workspaceId: input.workspaceKey.split(":")[1] ?? "ws",
    projectViewKey: "proj",
    projectName: "Project",
    workspaceDirectory: "",
    workspaceDirectoryLabel: "",
    projectKind: "git",
    workspaceKind: "worktree",
    name: input.workspaceKey,
    title: null,
    currentBranch: null,
    statusBucket: "done",
    statusEnteredAt: null,
    waitingOn: 0,
    heartbeatCount: 0,
    createdAt: null,
    lastUserMessageAt: null,
    archivingAt: null,
    diffStat: null,
    prHint: null,
    archiveHasUncommittedChanges: null,
    archiveUnpushedCommitCount: null,
    scripts: [],
    hasRunningScripts: false,
    ...input,
  };
}

function d(iso: string): Date {
  return new Date(iso);
}

function keys(rows: SidebarWorkspaceEntry[]): string[] {
  return rows.map((row) => row.workspaceKey);
}

const projectNames = new Map<string, string>();

describe("sortUngroupedWorkspaces", () => {
  it("orders the whole list by created time, newest first, across projects", () => {
    const rows = [
      ws({ workspaceKey: "srv:old", projectViewKey: "a", createdAt: d("2026-01-01T00:00:00Z") }),
      ws({ workspaceKey: "srv:new", projectViewKey: "b", createdAt: d("2026-03-01T00:00:00Z") }),
      ws({ workspaceKey: "srv:mid", projectViewKey: "a", createdAt: d("2026-02-01T00:00:00Z") }),
    ];

    expect(keys(sortUngroupedWorkspaces(rows, "created", projectNames))).toEqual([
      "srv:new",
      "srv:mid",
      "srv:old",
    ]);
  });

  it("orders by the last prompt, falling back to created time", () => {
    const rows = [
      ws({
        workspaceKey: "srv:prompted-early",
        createdAt: d("2026-03-01T00:00:00Z"),
        lastUserMessageAt: d("2026-03-02T00:00:00Z"),
      }),
      ws({ workspaceKey: "srv:never-prompted", createdAt: d("2026-03-05T00:00:00Z") }),
      ws({
        workspaceKey: "srv:prompted-late",
        createdAt: d("2026-01-01T00:00:00Z"),
        lastUserMessageAt: d("2026-03-09T00:00:00Z"),
      }),
    ];

    expect(keys(sortUngroupedWorkspaces(rows, "lastPrompt", projectNames))).toEqual([
      "srv:prompted-late",
      "srv:never-prompted",
      "srv:prompted-early",
    ]);
  });

  it("orders by the time the status last changed, whatever the status is", () => {
    const rows = [
      ws({
        workspaceKey: "srv:done-recently",
        statusBucket: "done",
        statusEnteredAt: d("2026-03-03T00:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:needs-input-long-ago",
        statusBucket: "needs_input",
        statusEnteredAt: d("2026-03-01T00:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:running-now",
        statusBucket: "running",
        statusEnteredAt: d("2026-03-04T00:00:00Z"),
      }),
      ws({ workspaceKey: "srv:no-status-time", statusBucket: "done" }),
    ];

    expect(keys(sortUngroupedWorkspaces(rows, "statusChange", projectNames))).toEqual([
      "srv:running-now",
      "srv:done-recently",
      "srv:needs-input-long-ago",
      "srv:no-status-time",
    ]);
  });

  it("sorts a waiting workspace by its status time like any other status", () => {
    const rows = [
      ws({
        workspaceKey: "srv:running",
        statusBucket: "running",
        statusEnteredAt: d("2026-03-01T00:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:waiting",
        statusBucket: "waiting",
        statusEnteredAt: d("2026-03-02T00:00:00Z"),
      }),
    ];

    expect(keys(sortUngroupedWorkspaces(rows, "statusChange", projectNames))).toEqual([
      "srv:waiting",
      "srv:running",
    ]);
  });

  it("moves a workspace to the top when its status changes, and leaves it when only other fields change", () => {
    const before = [
      ws({
        workspaceKey: "srv:a",
        statusBucket: "done",
        statusEnteredAt: d("2026-03-02T00:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:b",
        statusBucket: "done",
        statusEnteredAt: d("2026-03-01T00:00:00Z"),
      }),
    ];
    expect(keys(sortUngroupedWorkspaces(before, "statusChange", projectNames))).toEqual([
      "srv:a",
      "srv:b",
    ]);

    const changedFields = [before[0]!, ws({ ...before[1]!, title: "renamed", name: "renamed" })];
    expect(keys(sortUngroupedWorkspaces(changedFields, "statusChange", projectNames))).toEqual([
      "srv:a",
      "srv:b",
    ]);

    const statusChanged = [
      before[0]!,
      ws({ ...before[1]!, statusBucket: "running", statusEnteredAt: d("2026-03-03T00:00:00Z") }),
    ];
    expect(keys(sortUngroupedWorkspaces(statusChanged, "statusChange", projectNames))).toEqual([
      "srv:b",
      "srv:a",
    ]);
  });

  it("orders by status bucket order first, and within each status by most recent status change", () => {
    const rows = [
      ws({
        workspaceKey: "srv:done-newest",
        statusBucket: "done",
        statusEnteredAt: d("2026-03-10T00:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:waiting",
        statusBucket: "waiting",
        statusEnteredAt: d("2026-03-09T00:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:running-older",
        statusBucket: "running",
        statusEnteredAt: d("2026-03-01T00:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:running-newer",
        statusBucket: "running",
        statusEnteredAt: d("2026-03-05T00:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:attention",
        statusBucket: "attention",
        statusEnteredAt: d("2026-03-02T00:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:failed",
        statusBucket: "failed",
        statusEnteredAt: d("2026-03-01T00:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:needs-input",
        statusBucket: "needs_input",
        statusEnteredAt: d("2026-03-01T00:00:00Z"),
      }),
      ws({ workspaceKey: "srv:done-null", statusBucket: "done", statusEnteredAt: null }),
    ];

    expect(keys(sortUngroupedWorkspaces(rows, "status", projectNames))).toEqual([
      "srv:needs-input",
      "srv:failed",
      "srv:attention",
      "srv:running-newer",
      "srv:running-older",
      "srv:waiting",
      "srv:done-newest",
      "srv:done-null",
    ]);
  });

  it("moves a row up when its status becomes more urgent and down when resolved", () => {
    const idle = ws({
      workspaceKey: "srv:a",
      statusBucket: "done",
      statusEnteredAt: d("2026-03-05T00:00:00Z"),
    });
    const running = ws({
      workspaceKey: "srv:b",
      statusBucket: "running",
      statusEnteredAt: d("2026-03-01T00:00:00Z"),
    });

    expect(keys(sortUngroupedWorkspaces([idle, running], "status", projectNames))).toEqual([
      "srv:b",
      "srv:a",
    ]);

    const escalated = ws({
      ...idle,
      statusBucket: "needs_input",
      statusEnteredAt: d("2026-03-06T00:00:00Z"),
    });
    expect(keys(sortUngroupedWorkspaces([escalated, running], "status", projectNames))).toEqual([
      "srv:a",
      "srv:b",
    ]);
  });

  it("breaks ties by workspace key so the order is stable", () => {
    const same = d("2026-03-01T00:00:00Z");
    const rows = [
      ws({ workspaceKey: "srv:b", createdAt: same }),
      ws({ workspaceKey: "srv:a", createdAt: same }),
    ];

    expect(keys(sortUngroupedWorkspaces(rows, "created", projectNames))).toEqual([
      "srv:a",
      "srv:b",
    ]);
  });

  it("orders by name when the hosts cannot supply the sort times", () => {
    const rows = [
      ws({ workspaceKey: "srv:2", name: "Zulu", createdAt: d("2026-03-01T00:00:00Z") }),
      ws({ workspaceKey: "srv:1", name: "Alpha", createdAt: d("2026-01-01T00:00:00Z") }),
    ];

    expect(keys(sortUngroupedWorkspaces(rows, undefined, projectNames))).toEqual([
      "srv:1",
      "srv:2",
    ]);
  });

  it("does not reorder the input", () => {
    const rows = [
      ws({ workspaceKey: "srv:old", createdAt: d("2026-01-01T00:00:00Z") }),
      ws({ workspaceKey: "srv:new", createdAt: d("2026-02-01T00:00:00Z") }),
    ];

    sortUngroupedWorkspaces(rows, "created", projectNames);

    expect(keys(rows)).toEqual(["srv:old", "srv:new"]);
  });

  it("floats running workspaces to the top by most recently started in time sorts", () => {
    const rows = [
      ws({
        workspaceKey: "srv:idle-newest",
        createdAt: d("2026-03-10T12:00:00Z"),
        lastUserMessageAt: d("2026-03-10T12:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:running-1h-ago",
        statusBucket: "running",
        statusEnteredAt: d("2026-03-10T11:00:00Z"),
        createdAt: d("2026-03-01T00:00:00Z"),
        lastUserMessageAt: d("2026-03-10T11:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:running-30m-ago",
        statusBucket: "running",
        statusEnteredAt: d("2026-03-10T11:30:00Z"),
        createdAt: d("2026-02-01T00:00:00Z"),
        lastUserMessageAt: d("2026-03-10T11:30:00Z"),
      }),
    ];

    expect(keys(sortUngroupedWorkspaces(rows, "created", projectNames))).toEqual([
      "srv:running-30m-ago",
      "srv:running-1h-ago",
      "srv:idle-newest",
    ]);
    expect(keys(sortUngroupedWorkspaces(rows, "lastPrompt", projectNames))).toEqual([
      "srv:running-30m-ago",
      "srv:running-1h-ago",
      "srv:idle-newest",
    ]);
  });
});
