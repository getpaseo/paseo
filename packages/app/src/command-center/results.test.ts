import { describe, expect, it } from "vitest";
import type { CommandCenterContribution } from "./contributions";
import { COMMAND_CENTER_LIST_METRICS } from "./list-metrics";
import {
  buildContributionSections,
  findArchivedAgentsEndOffset,
  joinSubtitleParts,
  moveActiveResultId,
  moveForArrowKey,
  PINNED_SECTION_BAND,
  preserveActiveResultId,
  projectCommandCenterRows,
  type CommandCenterArchivedAgentResult,
  type CommandCenterWorkspaceResult,
} from "./results";
import { createWorkspaceRanker } from "./workspace-search";

function contribution(input: {
  id: string;
  group: string;
  groupRank: number;
  visibility?: "always" | "query";
}): CommandCenterContribution {
  return {
    ...input,
    rank: 0,
    keywords: [input.id],
    visibility: input.visibility ?? "always",
    run: () => undefined,
    presentation: {
      kind: "action",
      title: input.id,
      sectionTitle: input.group,
    },
  };
}

function action(input: {
  id: string;
  group: string;
  groupRank: number;
  rank?: number;
  title: string;
  subtitle?: string;
  keywords?: readonly string[];
  visibility?: "always" | "query";
}): CommandCenterContribution {
  return {
    id: input.id,
    group: input.group,
    groupRank: input.groupRank,
    rank: input.rank ?? 0,
    keywords: input.keywords ?? [],
    visibility: input.visibility ?? "always",
    run: () => undefined,
    presentation: {
      kind: "action",
      title: input.title,
      subtitle: input.subtitle,
      sectionTitle: input.group,
    },
  };
}

function choice(input: {
  id: string;
  group: string;
  groupRank: number;
  rank?: number;
  path: readonly [string, ...string[]];
  keywords?: readonly string[];
}): CommandCenterContribution {
  return {
    id: input.id,
    group: input.group,
    groupRank: input.groupRank,
    rank: input.rank ?? 0,
    keywords: input.keywords ?? [],
    visibility: "query",
    run: () => undefined,
    presentation: { kind: "choice", path: input.path, selected: false },
  };
}

/** The real Actions › Schedules contribution, shape-for-shape (root-registration.tsx). */
function schedulesAction(): CommandCenterContribution {
  return action({
    id: "schedules",
    group: "actions",
    groupRank: 0,
    rank: 4,
    title: "Schedules",
    keywords: ["schedules", "scheduled", "automation", "recurring"],
  });
}

/** The real Mode › Auto mode contribution, shape-for-shape (agent-control-contributions.ts). */
function autoModeChoice(): CommandCenterContribution {
  return choice({
    id: "mode:auto",
    group: "modes",
    groupRank: 1.2,
    path: ["Mode", "Auto mode"],
    keywords: ["access", "permission", "approval", "mode"],
  });
}

function workspace(
  id: string,
  title = id,
  subtitle = "host",
  activityAt: Date | null = null,
): CommandCenterWorkspaceResult {
  return {
    kind: "workspace",
    serverId: "server",
    workspaceId: "workspace",
    id,
    title,
    subtitle,
    project: { viewKey: "project", name: "project", iconDataUri: null },
    changeRequestNumber: null,
    activityAt,
    agents: [],
    matchedAgent: null,
    archived: false,
    background: false,
    run: () => undefined,
    openAgent: () => undefined,
  };
}

function minutesAgo(minutes: number): Date {
  return new Date(Date.UTC(2026, 9, 18, 12, 0) - minutes * 60_000);
}

function sectionResultIds(sections: ReturnType<typeof buildContributionSections>): string[] {
  const ids: string[] = [];
  for (const section of sections) {
    for (const result of section.results) ids.push(result.id);
  }
  return ids;
}

const metrics = COMMAND_CENTER_LIST_METRICS.desktop;

describe("Command Center result projection", () => {
  it("query-gates model choices and creates one flat row index", () => {
    const contributions = [
      contribution({ id: "settings", group: "actions", groupRank: 0 }),
      contribution({ id: "opus", group: "models", groupRank: 1, visibility: "query" }),
    ];
    const emptySections = buildContributionSections(contributions, "");
    expect(sectionResultIds(emptySections)).toEqual(["settings"]);

    const sections = buildContributionSections(contributions, "o");
    const projection = projectCommandCenterRows(
      [
        ...sections,
        {
          id: "workspaces",
          band: PINNED_SECTION_BAND,
          rank: 2,
          title: "Workspaces",
          results: [workspace("workspace:1")],
        },
      ],
      metrics,
    );
    expect(projection.rows.map((row) => row.key)).toEqual([
      "section:models",
      "opus",
      "section:workspaces",
      "workspace:1",
    ]);
    expect(projection.rowIndexByResultId.get("workspace:1")).toBe(3);
    expect(projection.offsets).toEqual([
      0,
      metrics.sectionTitle,
      metrics.sectionTitle + metrics.singleLineRow,
      metrics.sectionTitle + metrics.singleLineRow + metrics.sectionDivider + metrics.sectionTitle,
    ]);
  });

  it("shows query-only actions only when their group matches a search", () => {
    const contributions = [
      contribution({ id: "settings", group: "actions", groupRank: 0 }),
      contribution({ id: "home", group: "actions", groupRank: 0, visibility: "query" }),
    ];

    expect(sectionResultIds(buildContributionSections(contributions, ""))).toEqual(["settings"]);
    expect(sectionResultIds(buildContributionSections(contributions, "home"))).toEqual(["home"]);
  });

  it("lists query-only actions without a query when asked to browse them", () => {
    const contributions = [
      contribution({ id: "settings", group: "actions", groupRank: 0 }),
      contribution({ id: "opus", group: "models", groupRank: 1, visibility: "query" }),
    ];

    expect(
      sectionResultIds(buildContributionSections(contributions, "", { includeQueryOnly: true })),
    ).toEqual(["settings", "opus"]);
  });

  it("gives a workspace row matched through an agent room for its agent line", () => {
    const matched = {
      ...workspace("workspace:matched"),
      matchedAgent: { id: "agent", title: "Add receipt emails", provider: "mock" },
    };
    const projection = projectCommandCenterRows(
      [
        {
          id: "workspaces",
          band: PINNED_SECTION_BAND,
          rank: 2,
          results: [workspace("workspace:plain"), matched],
        },
      ],
      metrics,
    );
    expect(projection.rows.map((row) => row.height)).toEqual([
      metrics.twoLineRow,
      metrics.threeLineRow,
    ]);
    expect(metrics.threeLineRow).toBeGreaterThan(metrics.twoLineRow);
  });

  it("reads from the field up on a phone: each label above its rows, the rule above every label but the top one", () => {
    const sections = [
      {
        id: "best",
        band: PINNED_SECTION_BAND,
        rank: 0,
        title: "Workspaces",
        footnote: "Showing 2 of 9",
        results: [workspace("workspace:best"), workspace("workspace:runner-up")],
      },
      {
        id: "other",
        band: PINNED_SECTION_BAND,
        rank: 1,
        title: "Actions",
        results: [workspace("workspace:other")],
      },
    ];
    const describeRows = (direction: "top-down" | "bottom-up") =>
      projectCommandCenterRows(sections, metrics, direction).rows.map((row) =>
        row.kind === "section" ? `${row.key}${row.divider ? " +rule" : ""}` : row.key,
      );

    expect(describeRows("top-down")).toEqual([
      "section:best",
      "workspace:best",
      "workspace:runner-up",
      "footnote:best",
      "section:other +rule",
      "workspace:other",
    ]);
    // Data order starts at the field; the list draws it flipped, so this reads bottom to top.
    expect(describeRows("bottom-up")).toEqual([
      "workspace:best",
      "workspace:runner-up",
      "footnote:best",
      "section:best +rule",
      "workspace:other",
      "section:other",
    ]);

    const bottomUp = projectCommandCenterRows(sections, metrics, "bottom-up");
    const twoLine = metrics.twoLineRow;
    const bestLabel = metrics.sectionDivider + metrics.sectionTitle;
    expect(bottomUp.offsets).toEqual([
      0,
      twoLine,
      2 * twoLine,
      2 * twoLine + metrics.sectionTitle,
      2 * twoLine + metrics.sectionTitle + bestLabel,
      3 * twoLine + metrics.sectionTitle + bestLabel,
    ]);
    // The best match is the first selectable row and sits at the field's offset.
    expect(bottomUp.selectableResults[0].id).toBe("workspace:best");
    expect(bottomUp.offsets[bottomUp.rowIndexByResultId.get("workspace:best")!]).toBe(0);
  });

  it("moves the selection away from the field with the arrow that points away from it", () => {
    expect(moveForArrowKey("top-down", "ArrowDown")).toBe("next");
    expect(moveForArrowKey("top-down", "ArrowUp")).toBe("previous");
    expect(moveForArrowKey("bottom-up", "ArrowUp")).toBe("next");
    expect(moveForArrowKey("bottom-up", "ArrowDown")).toBe("previous");
  });

  it("preserves active selection by id and falls back to the first result", () => {
    const first = workspace("workspace:first");
    const second = workspace("workspace:second");
    expect(preserveActiveResultId(second.id, [first, second])).toBe(second.id);
    expect(preserveActiveResultId("missing", [first, second])).toBe(first.id);
    expect(preserveActiveResultId(first.id, [])).toBeNull();
  });

  it("wraps keyboard selection in both directions", () => {
    const first = workspace("workspace:first");
    const second = workspace("workspace:second");
    expect(moveActiveResultId(second.id, [first, second], "next")).toBe(first.id);
    expect(moveActiveResultId(first.id, [first, second], "previous")).toBe(second.id);
  });

  it("keeps keyboard selection aligned with rows beyond the render window", () => {
    const workspaces = Array.from({ length: 200 }, (_, index) => workspace(`workspace:${index}`));
    const projection = projectCommandCenterRows(
      [
        {
          id: "workspaces",
          band: PINNED_SECTION_BAND,
          rank: 0,
          title: "Workspaces",
          results: workspaces,
        },
      ],
      metrics,
    );

    let activeId: string | null = workspaces[0].id;
    for (let index = 0; index < 150; index += 1) {
      activeId = moveActiveResultId(activeId, projection.selectableResults, "next");
    }

    const targetId = workspaces[150].id;
    expect(activeId).toBe(targetId);
    expect(projection.rowIndexByResultId.get(targetId)).toBe(151);
    expect(projection.offsets[151]).toBe(metrics.sectionTitle + 150 * metrics.twoLineRow);
  });
});

describe("Command Center relevance ordering", () => {
  it("ranks a label match above a hidden-keyword match at every prefix", () => {
    // Reported bug: "Schedules" matched only via its hidden keyword "automation" yet outranked
    // "Auto mode", so Enter navigated to Schedules instead of switching permission mode.
    // Every prefix counts, not just the full word — you read the list while you type, and "aut"
    // is a string-prefix of both "Auto mode" and "automation", so match quality alone ties them.
    for (const query of ["a", "au", "aut", "auto"]) {
      const sections = buildContributionSections([schedulesAction(), autoModeChoice()], query);
      expect(
        sections.map((section) => section.id),
        `query ${query}`,
      ).toEqual(["modes", "actions"]);
      expect(sectionResultIds(sections), `query ${query}`).toEqual(["mode:auto", "schedules"]);
    }
  });

  it("prefers a visible label over an exact hidden keyword", () => {
    const sections = buildContributionSections(
      [
        action({
          id: "schedules",
          group: "actions",
          groupRank: 0,
          rank: 0,
          title: "Schedules",
          keywords: ["automation"],
        }),
        action({
          id: "automation-hub",
          group: "actions",
          groupRank: 0,
          rank: 1,
          title: "Automation hub",
        }),
      ],
      "automation",
    );

    // "automation" is an exact keyword on Schedules and only a prefix of the other label.
    // The visible match still wins — the deliberate trade-off of ranking by field role first.
    expect(sectionResultIds(sections)).toEqual(["automation-hub", "schedules"]);
  });

  it("keeps registry order when the query is empty", () => {
    const shuffled = [
      choice({ id: "mode:auto", group: "modes", groupRank: 1.2, path: ["Mode", "Auto mode"] }),
      schedulesAction(),
      action({ id: "new-agent", group: "workspace", groupRank: -1, title: "New agent" }),
    ];
    const projection = projectCommandCenterRows(buildContributionSections(shuffled, ""), metrics);

    // Query-gated choices stay hidden; the rest fall back to groupRank, unchanged by this feature.
    expect(projection.selectableResults.map((result) => result.id)).toEqual([
      "new-agent",
      "schedules",
    ]);
  });

  it("still ranks Schedules first for 'sched'", () => {
    const sections = buildContributionSections(
      [
        schedulesAction(),
        choice({
          id: "mode:auto",
          group: "modes",
          groupRank: 1.2,
          path: ["Mode", "Auto mode"],
          keywords: ["rescheduled"],
        }),
      ],
      "sched",
    );

    expect(sectionResultIds(sections)).toEqual(["schedules", "mode:auto"]);
  });

  it("orders rows within a section by match quality", () => {
    const sections = buildContributionSections(
      [
        action({ id: "reset", group: "actions", groupRank: 0, rank: 0, title: "Reset device" }),
        action({ id: "settings", group: "actions", groupRank: 0, rank: 1, title: "Settings" }),
      ],
      "set",
    );

    // "Settings" is a prefix match; "Reset device" only matches mid-word.
    expect(sectionResultIds(sections)).toEqual(["settings", "reset"]);
  });

  it("hands back the same row for a contribution on every keystroke while ranking it anew", () => {
    const contributions = [
      action({ id: "reset", group: "actions", groupRank: 0, rank: 0, title: "Reset device" }),
      action({ id: "settings", group: "actions", groupRank: 0, rank: 1, title: "Settings" }),
    ];
    const rowsFor = (query: string) => buildContributionSections(contributions, query)[0]!.results;

    const browsing = rowsFor("");
    const searching = rowsFor("set");
    expect(browsing.map((row) => row.id)).toEqual(["reset", "settings"]);
    expect(searching.map((row) => row.id)).toEqual(["settings", "reset"]);
    expect(searching[0]).toBe(browsing[1]);
    expect(searching[1]).toBe(browsing[0]);
  });

  it("breaks an equal-score tie with registry order, not alphabetically", () => {
    const sections = buildContributionSections(
      [
        action({ id: "z-first", group: "actions", groupRank: 0, rank: 0, title: "Auto one" }),
        action({ id: "a-second", group: "actions", groupRank: 0, rank: 1, title: "Auto two" }),
      ],
      "auto",
    );

    expect(sectionResultIds(sections)).toEqual(["z-first", "a-second"]);
  });

  it("does not flip a higher-ranked prefix match when a shorter title completes on the last letter", () => {
    const contributions = [
      action({
        id: "workspace:rename",
        group: "workspace",
        groupRank: -1,
        rank: 21,
        title: "Rename workspace",
      }),
      action({
        id: "tab:rename-current",
        group: "workspace",
        groupRank: -1,
        rank: 33,
        title: "Rename",
      }),
    ];

    for (const query of ["r", "re", "ren", "rena", "renam", "rename"]) {
      expect(sectionResultIds(buildContributionSections(contributions, query)), query).toEqual([
        "workspace:rename",
        "tab:rename-current",
      ]);
    }
  });

  it("does not let a mid-phrase whole word leapfrog a start-of-title prefix mid-word", () => {
    const contributions = [
      action({
        id: "workspace:pin",
        group: "workspace",
        groupRank: -1,
        rank: 20,
        title: "Pin to top",
      }),
      action({
        id: "workspace:toggle-explorer-sidebar",
        group: "workspace",
        groupRank: -1,
        rank: 25,
        title: "Toggle Explorer sidebar",
      }),
    ];

    for (const query of ["t", "to"]) {
      expect(sectionResultIds(buildContributionSections(contributions, query)), query).toEqual([
        "workspace:toggle-explorer-sidebar",
        "workspace:pin",
      ]);
    }
  });

  it("keeps start-of-title priority even when the same token also appears as a whole word later", () => {
    const contributions = [
      action({
        id: "later-only",
        group: "workspace",
        groupRank: -1,
        rank: 1,
        title: "Pin to top",
      }),
      action({
        id: "starts-with-and-contains",
        group: "workspace",
        groupRank: -1,
        rank: 2,
        title: "Toggle to main",
      }),
    ];

    for (const query of ["t", "to"]) {
      expect(sectionResultIds(buildContributionSections(contributions, query)), query).toEqual([
        "starts-with-and-contains",
        "later-only",
      ]);
    }
  });

  it("does not flip word-start matches when one word finishes earlier than another", () => {
    const contributions = [
      action({
        id: "workspace:toggle-explorer-sidebar",
        group: "workspace",
        groupRank: -1,
        rank: 25,
        title: "Toggle Explorer sidebar",
      }),
      action({
        id: "tab:open:pull-request:side-pane",
        group: "workspace",
        groupRank: -1,
        rank: 14,
        title: "Open Pull request in side pane",
      }),
    ];

    // Registry order puts the lower-index item first; neither should jump past the other on "side".
    for (const query of ["si", "sid", "side"]) {
      expect(sectionResultIds(buildContributionSections(contributions, query)), query).toEqual([
        "workspace:toggle-explorer-sidebar",
        "tab:open:pull-request:side-pane",
      ]);
    }
  });

  it("keeps Workspaces below contributions even on a perfect match", () => {
    const projection = projectCommandCenterRows(
      [
        ...buildContributionSections([schedulesAction()], "auto"),
        {
          id: "workspaces",
          band: PINNED_SECTION_BAND,
          rank: 2,
          title: "Workspaces",
          results: [workspace("auto")],
        },
      ],
      metrics,
    );

    expect(projection.selectableResults.map((result) => result.id)).toEqual(["schedules", "auto"]);
  });

  it("sorts sections handed to it out of order", () => {
    const sections = buildContributionSections([schedulesAction(), autoModeChoice()], "auto");
    const workspaces = {
      id: "workspaces",
      band: PINNED_SECTION_BAND,
      rank: 2,
      title: "Workspaces",
      results: [workspace("auto")],
    };
    const projection = projectCommandCenterRows([workspaces, ...sections.toReversed()], metrics);

    expect(projection.selectableResults.map((result) => result.id)).toEqual([
      "mode:auto",
      "schedules",
      "auto",
    ]);
  });

  it("still matches a query spanning two fields", () => {
    // Each token is scored against each field on its own, so "mode auto" lands one token in
    // path[0] and one in path[1]. Order is not significant — the reverse matches too.
    for (const query of ["mode auto", "auto mode"]) {
      expect(sectionResultIds(buildContributionSections([autoModeChoice()], query)), query).toEqual(
        ["mode:auto"],
      );
    }
  });
});

describe("Command Center query tokenization", () => {
  const labelAsDesign = () =>
    action({
      id: "label:design",
      group: "workspace",
      groupRank: 0,
      title: "Label as Design",
    });

  it("matches a multi-token query in any order", () => {
    // The reported bug: "design" found this row and "lab des" found nothing, because the whole
    // query was tested as one substring.
    for (const query of ["design", "lab des", "des lab", "Label as Design"]) {
      expect(sectionResultIds(buildContributionSections([labelAsDesign()], query)), query).toEqual([
        "label:design",
      ]);
    }
  });

  it("matches subsequences within words without joining separate words", () => {
    expect(sectionResultIds(buildContributionSections([labelAsDesign()], "lbl dsgn"))).toEqual([
      "label:design",
    ]);
    for (const query of ["labdes", "lasdsgn"]) {
      expect(sectionResultIds(buildContributionSections([labelAsDesign()], query)), query).toEqual(
        [],
      );
    }
  });

  it("rejects the row when any single token matches nothing", () => {
    expect(sectionResultIds(buildContributionSections([labelAsDesign()], "lab zzz"))).toEqual([]);
  });

  it("treats a repeated token as idempotent", () => {
    // Each token is scored independently, so both find the same occurrence. Documented, not a bug.
    expect(sectionResultIds(buildContributionSections([labelAsDesign()], "lab lab"))).toEqual([
      "label:design",
    ]);
  });

  it("never drops a row that the old substring filter would have matched", () => {
    // Tokens hold no whitespace and the old haystack joined fields with a space, so any token
    // found in that haystack lay entirely within one field. Tokenizing can only widen.
    const rows = [labelAsDesign(), schedulesAction(), autoModeChoice()];
    const haystack = (row: CommandCenterContribution): string =>
      [
        ...(row.presentation.kind === "action"
          ? [row.presentation.title, row.presentation.subtitle ?? ""]
          : row.presentation.path),
        ...row.keywords,
      ]
        .join(" ")
        .toLowerCase();

    for (const query of ["design", "sched", "auto mode", "label as", "recurring", "mode"]) {
      const substringMatches = rows
        .filter((row) => haystack(row).includes(query.toLowerCase()))
        .map((row) => row.id);
      const tokenMatches = new Set(sectionResultIds(buildContributionSections(rows, query)));
      for (const id of substringMatches) {
        expect(tokenMatches.has(id), `${query} -> ${id}`).toBe(true);
      }
    }
  });

  it("matches one token against the title and another against the subtitle", () => {
    const sections = buildContributionSections(
      [
        action({
          id: "open-changes",
          group: "workspace",
          groupRank: 0,
          title: "Open Changes",
          subtitle: "Review the working tree",
        }),
      ],
      "changes tree",
    );

    expect(sectionResultIds(sections)).toEqual(["open-changes"]);
  });

  it("ranks a visible match above one that only a hidden keyword reached", () => {
    const sections = buildContributionSections(
      [
        action({
          id: "hidden-only",
          group: "actions",
          groupRank: 0,
          rank: 0,
          title: "Unrelated",
          keywords: ["label", "design"],
        }),
        labelAsDesign(),
      ],
      "lab des",
    );

    expect(sectionResultIds(sections)).toEqual(["label:design", "hidden-only"]);
  });

  it("returns everything for an empty or whitespace-only query", () => {
    for (const query of ["", "   "]) {
      expect(
        sectionResultIds(buildContributionSections([labelAsDesign(), schedulesAction()], query)),
        JSON.stringify(query),
      ).toEqual(["label:design", "schedules"]);
    }
  });

  it("matches hidden keywords by contiguous substring and rejects scattered invisible subsequences", () => {
    const rows = [
      choice({
        id: "pi-haiku",
        group: "models",
        groupRank: 0,
        path: ["Pi", "Claude Haiku Latest"],
        keywords: ["litellm/anthropic/claude-haiku-latest"],
      }),
      choice({
        id: "mock-ten",
        group: "models",
        groupRank: 0,
        path: ["Mock Load Test", "Ten second stream"],
        keywords: ["ten-second-stream"],
      }),
    ];

    // "ten" should NOT match hidden keyword "litellm/anthropic/claude-haiku-latest" via scattered letters.
    expect(sectionResultIds(buildContributionSections(rows, "ten"))).toEqual(["mock-ten"]);

    // Contiguous substrings in hidden keywords (like "anthropic" or "litellm") still match.
    expect(sectionResultIds(buildContributionSections(rows, "anthropic"))).toEqual(["pi-haiku"]);
  });
});

describe("workspace ranking", () => {
  const rank = (rows: readonly CommandCenterWorkspaceResult[], query: string) =>
    createWorkspaceRanker()(rows, query).map((row) => row.id);

  it("puts the best match first even when it sorts last alphabetically", () => {
    const rows = [
      workspace("a", "Zebra design system"),
      workspace("b", "Alpha lab notes"),
      workspace("c", "Label as Design"),
    ];

    // Alphabetically this is Alpha, Label, Zebra. "lab des" only matches Label as Design.
    expect(rank(rows, "lab des")).toEqual(["c"]);
  });

  it("orders rows in the same match tier by recency, not by where the word sits", () => {
    // Both are whole-word matches for "usage"; the older one finds it earlier in the title.
    const rows = [
      workspace("older", "Deliver sidebar usage", "host", minutesAgo(60)),
      workspace("newer", "design the cli interface to expose usage data", "host", minutesAgo(5)),
    ];

    expect(rank(rows, "usage")).toEqual(["newer", "older"]);
  });

  it("keeps a better match tier above a more recent weaker match", () => {
    const rows = [
      workspace("subsequence", "Fix stuck toast", "fix/updating-messages", minutesAgo(1)),
      workspace("whole-word", "Usage hover card", "host", minutesAgo(600)),
    ];

    expect(rank(rows, "usage")).toEqual(["whole-word", "subsequence"]);
  });

  it("drops a row when one token matches nothing", () => {
    const rows = [workspace("a", "Label as Design")];

    expect(rank(rows, "lab zzz")).toEqual([]);
  });
});

describe("joinSubtitleParts", () => {
  it("joins all present parts with a middle dot", () => {
    expect(joinSubtitleParts(["a", "b", "c"])).toBe("a · b · c");
  });

  it("drops null and undefined parts", () => {
    expect(joinSubtitleParts(["host", null, "master"])).toBe("host · master");
    expect(joinSubtitleParts(["host", undefined, "master"])).toBe("host · master");
  });

  it("drops empty strings (Boolean parity — agents subtitle refactor guard)", () => {
    expect(joinSubtitleParts(["", "paseo", "master"])).toBe("paseo · master");
  });

  it("returns an empty string when every part is null or empty", () => {
    expect(joinSubtitleParts([null, undefined, ""])).toBe("");
  });

  it("returns a single part unchanged, with no separator", () => {
    expect(joinSubtitleParts([null, "paseo", null])).toBe("paseo");
  });

  it("builds the workspace subtitle in host · project · branch order", () => {
    // Single-host: host gated away, project leads.
    expect(joinSubtitleParts([null, "paseo", "master"])).toBe("paseo · master");
    // Multi-host: host first, then project, then branch.
    expect(joinSubtitleParts(["host", "paseo", "master"])).toBe("host · paseo · master");
    // No branch: degrades to project (or host · project).
    expect(joinSubtitleParts([null, "paseo", null])).toBe("paseo");
  });
});

describe("findArchivedAgentsEndOffset", () => {
  const agentRow: CommandCenterArchivedAgentResult = {
    kind: "archived-agent",
    id: "archived-agent:s:a1",
    serverId: "s",
    workspaceId: "w",
    agentId: "a1",
    provider: "mock",
    title: "Archived chat",
    activityAt: new Date(Date.UTC(2026, 9, 30)),
    run: () => undefined,
  };
  const workspaceRow: CommandCenterWorkspaceResult = {
    kind: "workspace",
    id: "workspace:s:w2",
    serverId: "s",
    workspaceId: "w2",
    title: "Archived workspace",
    subtitle: "paseo · main",
    project: { viewKey: "paseo", name: "paseo", iconDataUri: null },
    changeRequestNumber: null,
    activityAt: new Date(Date.UTC(2026, 9, 29)),
    agents: [],
    matchedAgent: null,
    archived: true,
    background: false,
    run: () => undefined,
    openAgent: () => undefined,
  };

  it("returns the bottom offset of Archived agents when Archived workspaces follow", () => {
    const projected = projectCommandCenterRows(
      [
        {
          id: "archived-agents",
          band: PINNED_SECTION_BAND,
          rank: 0,
          title: "Archived agents",
          results: [agentRow],
        },
        {
          id: "archived-workspaces",
          band: PINNED_SECTION_BAND,
          rank: 1,
          title: "Archived workspaces",
          results: [workspaceRow],
        },
      ],
      COMMAND_CENTER_LIST_METRICS.desktop,
    );
    const expected =
      COMMAND_CENTER_LIST_METRICS.desktop.sectionTitle +
      COMMAND_CENTER_LIST_METRICS.desktop.twoLineRow;
    expect(findArchivedAgentsEndOffset(projected.rows, projected.offsets)).toBe(expected);
  });

  it("returns null when no results follow Archived agents", () => {
    const projected = projectCommandCenterRows(
      [
        {
          id: "archived-agents",
          band: PINNED_SECTION_BAND,
          rank: 0,
          title: "Archived agents",
          results: [agentRow],
        },
      ],
      COMMAND_CENTER_LIST_METRICS.desktop,
    );
    expect(findArchivedAgentsEndOffset(projected.rows, projected.offsets)).toBeNull();
  });
});
