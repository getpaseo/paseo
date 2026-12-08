import { describe, expect, it } from "vitest";
import type { ArchivedWorkspace } from "@/archived-workspaces";
import { ARCHIVED_GROUP_LIMIT, selectArchivedGroup } from "./rows";

function archived(workspaceId: string): ArchivedWorkspace {
  return {
    key: `host:${workspaceId}`,
    serverId: "host",
    workspaceId,
    name: workspaceId,
    projectName: "payments",
    projectKey: "prj-payments",
    branch: null,
    archivedAt: new Date("2026-11-01T10:00:00.000Z"),
    agents: [],
  };
}

const LATEST = ["1", "2", "3", "4", "5", "6", "7"].map(archived);

function names(group: ReturnType<typeof selectArchivedGroup>) {
  return group?.rows.map((row) => row.workspaceId);
}

describe("selectArchivedGroup", () => {
  it("is absent when nothing is archived", () => {
    expect(
      selectArchivedGroup({
        latest: [],
        hasMore: false,
        open: null,
        expanded: true,
        selection: null,
      }),
    ).toBe(null);
  });

  it("shows only its header while collapsed", () => {
    const group = selectArchivedGroup({
      latest: LATEST,
      hasMore: true,
      open: null,
      expanded: false,
      selection: null,
    });

    expect(group).toEqual({ rows: [], showMore: false });
  });

  it("keeps the open archived workspace under the collapsed header", () => {
    const group = selectArchivedGroup({
      latest: LATEST,
      hasMore: false,
      open: LATEST[3],
      expanded: false,
      selection: { serverId: "host", workspaceId: "4" },
    });

    expect(names(group)).toEqual(["4"]);
  });

  it("keeps an open workspace from the latest under the collapsed header before its lookup answers", () => {
    const group = selectArchivedGroup({
      latest: LATEST,
      hasMore: false,
      open: null,
      expanded: false,
      selection: { serverId: "host", workspaceId: "3" },
    });

    expect(names(group)).toEqual(["3"]);
  });

  it("shows seven rows and offers the rest", () => {
    expect(ARCHIVED_GROUP_LIMIT).toBe(7);
    const group = selectArchivedGroup({
      latest: [...LATEST, archived("8")],
      hasMore: false,
      open: null,
      expanded: true,
      selection: null,
    });

    expect(names(group)).toEqual(["1", "2", "3", "4", "5", "6", "7"]);
    expect(group?.showMore).toBe(true);
  });

  it("offers nothing more when seven is all there is", () => {
    const group = selectArchivedGroup({
      latest: LATEST,
      hasMore: false,
      open: null,
      expanded: true,
      selection: null,
    });

    expect(group?.showMore).toBe(false);
  });

  it("gives the last of the seven rows to an older open workspace", () => {
    const group = selectArchivedGroup({
      latest: LATEST,
      hasMore: true,
      open: archived("older"),
      expanded: true,
      selection: null,
    });

    expect(names(group)).toEqual(["1", "2", "3", "4", "5", "6", "older"]);
    expect(group?.showMore).toBe(true);
  });

  it("offers the row an open workspace from outside the list displaced", () => {
    // A background workspace is not among the latest, and exactly seven others are.
    const group = selectArchivedGroup({
      latest: LATEST,
      hasMore: false,
      open: archived("background"),
      expanded: true,
      selection: null,
    });

    expect(group?.showMore).toBe(true);
  });
});
