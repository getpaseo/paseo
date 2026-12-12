import { describe, expect, it } from "vitest";
import type { ArchivedWorkspace } from "@/archived-workspaces";
import { sidebarSectionHeight } from "@/components/sidebar/sidebar-metrics";
import { ROW_HEIGHTS } from "@/styles/density";
import {
  ARCHIVED_GROUP_LIMIT,
  closedGroupHeight,
  openGroupHeight,
  recordRowHeight,
  selectArchivedGroup,
} from "./rows";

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

/** Room for every row the group can show. */
const ON_A_TALL_SIDEBAR = { space: 2000, sizing: "pointer", rowHeight: null } as const;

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
        ...ON_A_TALL_SIDEBAR,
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
      ...ON_A_TALL_SIDEBAR,
      selection: null,
    });

    expect(group).toEqual({ rows: [], showMore: false, closedRow: null });
  });

  it("keeps the open archived workspace under the collapsed header", () => {
    const group = selectArchivedGroup({
      latest: LATEST,
      hasMore: false,
      open: LATEST[3],
      expanded: false,
      ...ON_A_TALL_SIDEBAR,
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
      ...ON_A_TALL_SIDEBAR,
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
      ...ON_A_TALL_SIDEBAR,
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
      ...ON_A_TALL_SIDEBAR,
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
      ...ON_A_TALL_SIDEBAR,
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
      ...ON_A_TALL_SIDEBAR,
      selection: null,
    });

    expect(group?.showMore).toBe(true);
  });

  describe("on a short sidebar", () => {
    // The group may take half the space it shares with the list above it.
    function spaceFor(items: Parameters<typeof sidebarSectionHeight>[0]) {
      return 2 * sidebarSectionHeight(items, "touch");
    }

    it("shows the rows that fit in half the space and offers the rest", () => {
      const group = selectArchivedGroup({
        latest: LATEST,
        hasMore: true,
        open: null,
        expanded: true,
        selection: null,
        space: spaceFor(["row", "row", "row", "link"]),
        sizing: "touch",
        rowHeight: null,
      });

      expect(names(group)).toEqual(["1", "2", "3"]);
      expect(group?.showMore).toBe(true);
    });

    it("needs no room for Show all when every archived workspace fits", () => {
      const group = selectArchivedGroup({
        latest: LATEST.slice(0, 4),
        hasMore: false,
        open: null,
        expanded: true,
        selection: null,
        space: spaceFor(["row", "row", "row", "row"]),
        sizing: "touch",
        rowHeight: null,
      });

      expect(names(group)).toEqual(["1", "2", "3", "4"]);
      expect(group?.showMore).toBe(false);
    });

    it("gives the last row that fits to an older open workspace", () => {
      const group = selectArchivedGroup({
        latest: LATEST,
        hasMore: false,
        open: archived("older"),
        expanded: true,
        selection: null,
        space: spaceFor(["row", "row", "row", "link"]),
        sizing: "touch",
        rowHeight: null,
      });

      expect(names(group)).toEqual(["1", "2", "older"]);
      expect(group?.showMore).toBe(true);
    });

    it("fits fewer rows when the rendered rows are taller than one line", () => {
      // A row with a host, project or branch line under its title.
      const twoLineRow = ROW_HEIGHTS.touch + 16;
      const group = selectArchivedGroup({
        latest: LATEST,
        hasMore: true,
        open: null,
        expanded: true,
        selection: null,
        space: spaceFor(["row", "row", "row", "link"]),
        sizing: "touch",
        rowHeight: twoLineRow,
      });

      expect(names(group)).toEqual(["1", "2"]);
      expect(group?.showMore).toBe(true);
    });

    it("fits more rows when the rendered rows have no line under the title", () => {
      const group = selectArchivedGroup({
        latest: LATEST,
        hasMore: true,
        open: null,
        expanded: true,
        selection: null,
        space: spaceFor(["row", "row", "row", "link"]) + 2 * ROW_HEIGHTS.touch,
        sizing: "touch",
        rowHeight: ROW_HEIGHTS.touch,
      });

      expect(names(group)).toEqual(["1", "2", "3", "4"]);
      expect(group?.showMore).toBe(true);
    });

    it("keeps one row however little room there is", () => {
      const group = selectArchivedGroup({
        latest: LATEST,
        hasMore: false,
        open: null,
        expanded: true,
        selection: null,
        space: 0,
        sizing: "touch",
        rowHeight: null,
      });

      expect(names(group)).toEqual(["1"]);
      expect(group?.showMore).toBe(true);
    });
  });
});

describe("recordRowHeight", () => {
  const twoLineRow = ROW_HEIGHTS.touch + 16;
  const oneLineRow = ROW_HEIGHTS.touch;
  // The first three rows are rendered; the other four were measured before the sidebar shortened.
  const rendered = LATEST.slice(0, 3).map((row) => row.key);

  function measuredTall() {
    let heights: ReadonlyMap<string, number> = new Map();
    for (const row of LATEST) {
      heights = recordRowHeight(heights, { workspaceKey: row.key, height: twoLineRow }, rendered);
    }
    return heights;
  }

  it("forgets rows no longer rendered once a row's height changes", () => {
    let heights = measuredTall();

    // Turning off the line under each title shrinks the rendered rows; hidden rows never report.
    for (const key of rendered) {
      heights = recordRowHeight(heights, { workspaceKey: key, height: oneLineRow }, rendered);
    }

    expect(heights).toEqual(new Map(rendered.map((key) => [key, oneLineRow])));
  });

  it("keeps a rendered row that did not change when another one shrinks", () => {
    let heights = measuredTall();

    // The first row keeps its branch line, so it stays tall and does not report again.
    for (const key of rendered.slice(1)) {
      heights = recordRowHeight(heights, { workspaceKey: key, height: oneLineRow }, rendered);
    }

    expect(heights).toEqual(
      new Map([
        [rendered[0], twoLineRow],
        [rendered[1], oneLineRow],
        [rendered[2], oneLineRow],
      ]),
    );
  });
});

// Heights at scale 1.5 follow the current section table (a scaled header and the
// scaled gaps around an unscaled glyph), so a one-row group is 116 rather than the
// previous model's 123, and three rows are 230 rather than 237. Row boxes are still
// 54 and project headers 45.
describe("scaled archived geometry", () => {
  it("scales the closed header and selected row", () => {
    expect(
      closedGroupHeight({
        hasClosedRow: false,
        closedRowHeight: null,
        sizing: "pointer",
        scale: 1,
      }),
    ).toBe(33);
    expect(
      closedGroupHeight({
        hasClosedRow: false,
        closedRowHeight: null,
        sizing: "pointer",
        scale: 1.5,
      }),
    ).toBe(49);
    expect(
      closedGroupHeight({ hasClosedRow: true, closedRowHeight: 36, sizing: "pointer", scale: 1 }),
    ).toBe(82);
    expect(
      closedGroupHeight({ hasClosedRow: true, closedRowHeight: 54, sizing: "pointer", scale: 1.5 }),
    ).toBe(116);
  });

  it("adds only the measured height beyond the scaled row", () => {
    expect(
      closedGroupHeight({ hasClosedRow: true, closedRowHeight: 40, sizing: "pointer", scale: 1 }),
    ).toBe(86);
    expect(
      closedGroupHeight({ hasClosedRow: true, closedRowHeight: 60, sizing: "pointer", scale: 1.5 }),
    ).toBe(122);
  });

  it("scales the open group and accounts for taller measured rows", () => {
    const group = { rows: LATEST.slice(0, 3), showMore: false, closedRow: null };
    expect(openGroupHeight({ group, rowHeight: 36, sizing: "pointer", scale: 1 })).toBe(158);
    expect(openGroupHeight({ group, rowHeight: 54, sizing: "pointer", scale: 1.5 })).toBe(230);
    expect(openGroupHeight({ group, rowHeight: 60, sizing: "pointer", scale: 1.5 })).toBe(248);
  });

  it("fits fewer enlarged rows in the same available space", () => {
    const input = {
      latest: LATEST,
      hasMore: true,
      open: null,
      expanded: true,
      selection: null,
      space: 400,
      sizing: "pointer",
      rowHeight: null,
    } as const;
    expect(selectArchivedGroup({ ...input, scale: 1 })?.rows).toHaveLength(3);
    expect(selectArchivedGroup({ ...input, scale: 1.5 })?.rows).toHaveLength(1);
  });
});
