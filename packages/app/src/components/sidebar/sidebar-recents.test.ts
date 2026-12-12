import { describe, expect, it } from "vitest";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import { haveSameRecentKeys, selectRecents } from "./sidebar-recents";

function makeEntry(
  id: string,
  times: { created?: string | null; prompt?: string | null; status?: string | null },
): SidebarWorkspaceEntry {
  const toDate = (value: string | null | undefined) =>
    value === undefined || value === null ? null : new Date(value);

  return {
    workspaceKey: `srv:${id}`,
    serverId: "srv",
    workspaceId: id,
    projectViewKey: "project",
    projectName: "Project",
    projectKind: "git",
    workspaceKind: "worktree",
    name: id,
    statusBucket: "done",
    statusEnteredAt: toDate(times.status),
    waitingOn: 0,
    heartbeatCount: 0,
    createdAt: toDate(times.created),
    lastUserMessageAt: toDate(times.prompt),
    workspaceDirectory: "",
    workspaceDirectoryLabel: "",
    title: null,
    currentBranch: null,
    archivingAt: null,
    diffStat: null,
    prHint: null,
    archiveHasUncommittedChanges: null,
    archiveUnpushedCommitCount: null,
    scripts: [],
    hasRunningScripts: false,
  };
}

describe("selectRecents", () => {
  it("orders by recent activity across projects", () => {
    const old = makeEntry("old", { created: "2026-01-01T00:00:00Z" });
    const recentPrompt = makeEntry("recent-prompt", {
      created: "2026-01-01T00:00:00Z",
      prompt: "2026-03-02T00:00:00Z",
    });
    const recentStatus = makeEntry("recent-status", {
      created: "2026-01-01T00:00:00Z",
      status: "2026-03-05T00:00:00Z",
    });

    expect(
      selectRecents([old, recentPrompt, recentStatus]).map((entry) => entry.workspaceId),
    ).toEqual(["recent-status", "recent-prompt", "old"]);
  });

  it("caps the list to the limit", () => {
    const entries = ["a", "b", "c"].map((id) => makeEntry(id, { created: "2026-01-01T00:00:00Z" }));

    expect(selectRecents(entries, 2)).toHaveLength(2);
  });

  it("keeps the same keys when order is untouched", () => {
    const left = [
      {
        key: "recents",
        label: "Recents",
        rows: [makeEntry("a", {}), makeEntry("b", {})],
        leading: null,
      },
    ];
    const right = [
      {
        key: "recents",
        label: "Recents",
        rows: [makeEntry("a", {}), makeEntry("b", {})],
        leading: null,
      },
    ];

    expect(haveSameRecentKeys(left, right)).toBe(true);
    expect(haveSameRecentKeys(left, [])).toBe(false);
  });
});
