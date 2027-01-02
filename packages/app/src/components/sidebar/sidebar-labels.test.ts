import { projectWorkspaceLabels } from "@/workspace-labels";
import { describe, expect, test } from "vitest";
import { workspaceLabelKey } from "@getpaseo/protocol/workspace-labels";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import {
  hasActiveSidebarLabelFilter,
  SIDEBAR_UNLABELLED_LABEL_KEY,
  type SidebarLabelFilter,
} from "@/stores/sidebar-view-store";
import { filterWorkspacesByLabels, resolveActiveLabelFilter } from "./sidebar-labels";

function catalog(...names: string[]) {
  return projectWorkspaceLabels({
    host: {
      serverId: "host",
      status: "online",
      error: null,
      labels: names.map((name) => ({ name, color: "red" as const })),
    },
  });
}

function workspace(
  workspaceId: string,
  labels: string[],
  pinnedAt: string | null = null,
): SidebarWorkspaceEntry {
  return {
    workspaceKey: `host:${workspaceId}`,
    serverId: "host",
    workspaceId,
    projectViewKey: "project",
    projectName: "Project",
    projectRootPath: "/repo",
    workspaceDirectory: `/repo/${workspaceId}`,
    workspaceDirectoryLabel: workspaceId,
    projectKind: "git",
    workspaceKind: "worktree",
    name: workspaceId,
    title: null,
    pinnedAt,
    labels,
    currentBranch: "main",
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
  };
}

function baselineFilterWorkspacesByLabels(
  input: { workspaces: readonly SidebarWorkspaceEntry[] } & SidebarLabelFilter,
): SidebarWorkspaceEntry[] {
  const { workspaces, labels } = input;
  if (labels.length === 0) return [...workspaces];
  return workspaces.filter((entry) => {
    const keys = new Set((entry.labels ?? []).map(workspaceLabelKey).filter(Boolean));
    const matches = (key: string) =>
      key === SIDEBAR_UNLABELLED_LABEL_KEY ? keys.size === 0 : keys.has(key);
    return labels.some(matches);
  });
}

describe("sidebar label filtering", () => {
  const workspaces = [
    workspace("one", ["Backend", "Urgent"], "2026-01-01"),
    workspace("two", ["Backend"]),
    workspace("three", []),
  ];

  function filtered(labels: string[]) {
    return filterWorkspacesByLabels({ workspaces, labels }).map((entry) => entry.workspaceId);
  }

  test("includes a workspace carrying any selected label", () => {
    const all = filterWorkspacesByLabels({ workspaces, labels: [] });
    expect(all).not.toBe(workspaces);
    expect(all.map((entry) => entry.workspaceId)).toEqual(["one", "two", "three"]);
    expect(filtered(["backend"])).toEqual(["one", "two"]);
    expect(filtered(["backend", "urgent"])).toEqual(["one", "two"]);
    expect(filtered(["urgent"])).toEqual(["one"]);
  });

  test("models Unlabelled as a row in the same list", () => {
    expect(filtered([SIDEBAR_UNLABELLED_LABEL_KEY])).toEqual(["three"]);
    expect(filtered(["backend", SIDEBAR_UNLABELLED_LABEL_KEY])).toEqual(["one", "two", "three"]);
    expect(filtered(["urgent", SIDEBAR_UNLABELLED_LABEL_KEY])).toEqual(["one", "three"]);
  });

  test("a loaded label stays active through disconnect until its host is removed", () => {
    const projection = projectWorkspaceLabels({
      other: {
        serverId: "other",
        status: "offline",
        error: null,
        labels: [{ name: "X", color: "red" }],
      },
    });
    const filter = { labels: ["x"] };
    const remaining = [workspace("remaining", [])];
    const disconnected = resolveActiveLabelFilter({
      filter,
      projection,
      workspaces: remaining,
    });
    expect(filterWorkspacesByLabels({ workspaces: remaining, ...disconnected })).toEqual([]);
    const resolved = resolveActiveLabelFilter({
      filter,
      projection: projectWorkspaceLabels({}),
      workspaces: remaining,
    });
    expect(filterWorkspacesByLabels({ workspaces: remaining, ...resolved })).toEqual(remaining);
    expect(filter.labels).toEqual(["x"]);
  });

  test("keeps a label only a host still connecting defines and applies it once that host loads", () => {
    const filter = { labels: ["x", "y"] };
    const hostB = [workspace("b-shared", ["Y"]), workspace("b-plain", [])];
    const hostA = [workspace("a-only", ["X"])];

    const firstHost = resolveActiveLabelFilter({
      filter,
      projection: catalog("Y"),
      workspaces: hostB,
    });
    expect(firstHost).toEqual({ labels: ["y"] });
    expect(filter).toEqual({ labels: ["x", "y"] });

    const bothHosts = resolveActiveLabelFilter({
      filter,
      projection: catalog("Y", "X"),
      workspaces: [...hostB, ...hostA],
    });
    expect(bothHosts).toEqual({ labels: ["x", "y"] });
    expect(
      filterWorkspacesByLabels({ workspaces: [...hostB, ...hostA], ...bothHosts }).map(
        (entry) => entry.workspaceId,
      ),
    ).toEqual(["b-shared", "a-only"]);
  });

  test("goes inert instead of matching nothing when nothing in view knows a saved label", () => {
    const resolved = resolveActiveLabelFilter({
      filter: { labels: ["gone"] },
      projection: catalog("Backend", "Urgent"),
      workspaces,
    });
    expect(hasActiveSidebarLabelFilter(resolved)).toBe(false);
    expect(
      filterWorkspacesByLabels({ workspaces, ...resolved }).map((entry) => entry.workspaceId),
    ).toEqual(["one", "two", "three"]);
    expect(
      resolveActiveLabelFilter({
        filter: { labels: ["gone"] },
        projection: catalog(),
        workspaces: [],
      }),
    ).toEqual({ labels: [] });
  });

  test("applies a label a workspace carries before any catalog has loaded", () => {
    expect(
      resolveActiveLabelFilter({
        filter: { labels: ["urgent"] },
        projection: catalog(),
        workspaces,
      }),
    ).toEqual({ labels: ["urgent"] });
  });

  test("keeps Unlabelled and a defined label that no workspace carries", () => {
    expect(
      resolveActiveLabelFilter({
        filter: { labels: [SIDEBAR_UNLABELLED_LABEL_KEY, "empty", "gone"] },
        projection: catalog("Empty"),
        workspaces: [],
      }),
    ).toEqual({ labels: [SIDEBAR_UNLABELLED_LABEL_KEY, "empty"] });
  });

  test("reads whitespace-only label names as no label rather than as the Unlabelled key", () => {
    const entries = [
      workspace("blank", ["   "]),
      workspace("tabs-newlines", ["\t\n\r", ""]),
      workspace("nbsp", ["\u00a0\u2003"]),
      workspace("nul-control", ["\0"]),
      workspace("mixed-blank-and-real", ["   ", "Backend"]),
    ];

    expect(
      filterWorkspacesByLabels({
        workspaces: entries,
        labels: [SIDEBAR_UNLABELLED_LABEL_KEY],
      }).map((entry) => entry.workspaceId),
    ).toEqual(["blank", "tabs-newlines", "nbsp"]);

    expect(
      filterWorkspacesByLabels({
        workspaces: entries,
        labels: [SIDEBAR_UNLABELLED_LABEL_KEY, "backend"],
      }).map((entry) => entry.workspaceId),
    ).toEqual(["blank", "tabs-newlines", "nbsp", "mixed-blank-and-real"]);
  });

  test("handles normalization, duplicates, case sensitivity, Unicode, and missing labels", () => {
    const entries = [
      workspace("multi-space", ["  Needs   Review  ", "needs review"]),
      workspace("unicode", ["Café", "  NAÏVE  "]),
      workspace("upper-only", ["Backend"]),
      { ...workspace("undefined-labels", []), labels: undefined as unknown as string[] },
    ];

    expect(
      filterWorkspacesByLabels({ workspaces: entries, labels: ["needs review"] }).map(
        (entry) => entry.workspaceId,
      ),
    ).toEqual(["multi-space"]);

    expect(
      filterWorkspacesByLabels({ workspaces: entries, labels: ["café", "café"] }).map(
        (entry) => entry.workspaceId,
      ),
    ).toEqual(["unicode"]);

    // Filter keys are matched case-sensitively against lowercased workspaceLabelKey output.
    expect(
      filterWorkspacesByLabels({ workspaces: entries, labels: ["Backend"] }).map(
        (entry) => entry.workspaceId,
      ),
    ).toEqual([]);

    expect(
      filterWorkspacesByLabels({
        workspaces: entries,
        labels: ["Backend", SIDEBAR_UNLABELLED_LABEL_KEY],
      }).map((entry) => entry.workspaceId),
    ).toEqual(["undefined-labels"]);

    expect(
      filterWorkspacesByLabels({
        workspaces: entries,
        labels: [SIDEBAR_UNLABELLED_LABEL_KEY, SIDEBAR_UNLABELLED_LABEL_KEY],
      }).map((entry) => entry.workspaceId),
    ).toEqual(["undefined-labels"]);
  });

  test("matches baseline exactly across small and cached large workspace lists", () => {
    const labelPool = [
      "Backend",
      "frontend",
      "  Needs   Review  ",
      "Urgent",
      "Café",
      "   ",
      "\t\n",
      "\u00a0",
      "Infra",
      "Docs",
    ];
    const largeWorkspaces: SidebarWorkspaceEntry[] = [];
    for (let i = 0; i < 1200; i++) {
      const labels: string[] = [];
      if (i % 7 === 0) {
        // empty
      } else if (i % 7 === 1) {
        labels.push("   ", "\t");
      } else if (i % 19 === 0) {
        // Unique labels to exercise cache capacity limit (> 1024 entries)
        labels.push(`Unique-Label-${i}`);
      } else {
        labels.push(labelPool[i % labelPool.length]);
        if (i % 3 === 0) labels.push(labelPool[(i * 5 + 1) % labelPool.length]);
        if (i % 5 === 0) labels.push("   ");
      }
      largeWorkspaces.push(workspace(`ws-${i}`, labels));
    }

    const filterCases: string[][] = [
      [],
      [SIDEBAR_UNLABELLED_LABEL_KEY],
      ["backend"],
      ["backend", "backend"],
      ["Backend"],
      ["needs review"],
      ["café"],
      ["backend", "urgent", "infra"],
      [SIDEBAR_UNLABELLED_LABEL_KEY, "backend"],
      [SIDEBAR_UNLABELLED_LABEL_KEY, "needs review", "café", "docs"],
      ["unique-label-19", "unique-label-1197"],
      ["nonexistent"],
    ];

    for (const labels of filterCases) {
      // Small list (< cache threshold)
      const smallSlice = largeWorkspaces.slice(0, 20);
      expect(filterWorkspacesByLabels({ workspaces: smallSlice, labels })).toEqual(
        baselineFilterWorkspacesByLabels({ workspaces: smallSlice, labels }),
      );

      // Large list (>= cache threshold and exceeding cache cap)
      expect(filterWorkspacesByLabels({ workspaces: largeWorkspaces, labels })).toEqual(
        baselineFilterWorkspacesByLabels({ workspaces: largeWorkspaces, labels }),
      );
    }
  });
});
