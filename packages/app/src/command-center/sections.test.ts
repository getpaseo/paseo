import { describe, expect, it } from "vitest";
import type { PlacedRow } from "@/search";
import type { CommandCenterContribution, CommandCenterSublist } from "./contributions";
import type {
  CommandCenterArchivedAgentResult,
  CommandCenterFileResult,
  CommandCenterResult,
  CommandCenterWorkspaceResult,
} from "./results";
import { COMMAND_CENTER_LIST_METRICS } from "./list-metrics";
import { projectCommandCenterRows } from "./results";
import { buildCommandCenterSections } from "./sections";
import type { CommandCenterTab } from "./tabs";
import { createWorkspaceRanker } from "./workspace-search";

function workspace(
  id: string,
  options: {
    daysAgo?: number;
    title?: string;
    archived?: boolean;
    background?: boolean;
    agentTitle?: string;
    agents?: Array<{ id: string; title: string }>;
  } = {},
): CommandCenterWorkspaceResult {
  const agents =
    options.agents?.map((agent) => ({ ...agent, provider: "mock" })) ??
    (options.agentTitle
      ? [{ id: `${id}-agent`, title: options.agentTitle, provider: "mock" }]
      : []);
  return {
    kind: "workspace",
    id: `workspace:server:${id}`,
    serverId: "server",
    workspaceId: id,
    title: options.title ?? id,
    subtitle: "project · main",
    project: { viewKey: "project", name: "project", iconDataUri: null },
    changeRequestNumber: null,
    activityAt: new Date(Date.UTC(2026, 9, 30) - (options.daysAgo ?? 0) * 86_400_000),
    agents,
    matchedAgent: null,
    archived: options.archived ?? false,
    background: options.background ?? false,
    run: () => undefined,
    openAgent: () => undefined,
  };
}

function action(id: string, group: string, visibility: "always" | "query" = "always") {
  return {
    id,
    group,
    groupRank: group === "workspace" ? 0 : 1,
    rank: 0,
    keywords: [],
    visibility,
    run: () => undefined,
    presentation: { kind: "action", title: id, sectionTitle: group },
  } satisfies CommandCenterContribution;
}

const file: CommandCenterFileResult = {
  kind: "file",
  id: "file:src/index.ts",
  filePath: "src/index.ts",
  title: "index.ts",
  subtitle: "src",
  run: () => undefined,
};

const workspaces = [
  workspace("current", { daysAgo: 0 }),
  workspace("payments", { daysAgo: 1, title: "Payments refactor" }),
  // Started by automation; more recent than the workspaces below it.
  workspace("nightly", { daysAgo: 1.5, title: "Nightly triage", background: true }),
  workspace("onboarding", { daysAgo: 2, title: "Onboarding flow", agentTitle: "Add receipts" }),
  workspace("docs", { daysAgo: 3, title: "Docs site" }),
  workspace("search", { daysAgo: 4, title: "Search ranking" }),
];
const archived = [workspace("billing", { title: "Billing cleanup", archived: true })];

/** A row as the search placed it. */
function placed(result: CommandCenterResult): PlacedRow<CommandCenterResult> {
  return {
    key: result.id,
    value: result,
    source: result.kind === "archived-agent" ? "archived-agents" : "archived-workspaces",
    placed: "now",
  };
}

const TITLES = {
  recentWorkspaces: "Recent workspaces",
  workspaces: "Workspaces",
  archived: "Archived",
  archivedAgents: "Archived agents",
  archivedWorkspaces: "Archived workspaces",
  moreArchivedAgents: "More archived agents",
  moreArchivedWorkspaces: "More archived workspaces",
  files: "Files",
};
const contributions = [
  action("New agent", "workspace"),
  action("Settings", "actions"),
  action("Group by status", "actions", "query"),
];

function listed(
  tab: CommandCenterTab,
  query: string,
  options: {
    showBackground?: boolean;
    sublist?: CommandCenterSublist | null;
    extraContributions?: readonly CommandCenterContribution[];
    extraWorkspaces?: readonly CommandCenterWorkspaceResult[];
    /** What the archive search placed. By default, Billing cleanup once something is typed. */
    archived?: readonly CommandCenterResult[];
    archivedFootnote?: string;
  } = {},
) {
  const sections = buildCommandCenterSections({
    tab,
    sublist: options.sublist ?? null,
    query,
    rankWorkspaces: createWorkspaceRanker(),
    workspaces: options.extraWorkspaces ? [...workspaces, ...options.extraWorkspaces] : workspaces,
    archived: (options.archived ?? (query ? archived : [])).map(placed),
    archivedFootnote: options.archivedFootnote,
    showBackground: options.showBackground ?? false,
    currentWorkspaceId: "workspace:server:current",
    contributions: options.extraContributions
      ? [...contributions, ...options.extraContributions]
      : contributions,
    files: [file],
    titles: TITLES,
  });
  return projectCommandCenterRows(sections, COMMAND_CENTER_LIST_METRICS.desktop).rows.map((row) =>
    row.kind === "section" ? `# ${row.title ?? ""}` : row.key,
  );
}

describe("command center tabs", () => {
  it("All leads with the three most recent workspaces, then actions, before a query", () => {
    expect(listed("all", "")).toEqual([
      "# Recent workspaces",
      "workspace:server:payments",
      "workspace:server:onboarding",
      "workspace:server:docs",
      "# workspace",
      "New agent",
      "# actions",
      "Settings",
    ]);
  });

  it("lists background workspaces unqueried only as the sidebar does; a query finds them", () => {
    expect(listed("all", "")).not.toContain("workspace:server:nightly");
    expect(listed("all", "", { showBackground: true })).not.toContain("workspace:server:nightly");
    expect(listed("workspaces", "")).not.toContain("workspace:server:nightly");
    expect(listed("workspaces", "", { showBackground: true })).toContain(
      "workspace:server:nightly",
    );
    expect(listed("all", "nightly")).toContain("workspace:server:nightly");
    expect(listed("workspaces", "nightly")).toContain("workspace:server:nightly");
  });

  it("All ranks actions and workspaces without mixing files in, archived workspaces after active ones", () => {
    const matches = listed("all", "i");
    expect(matches).toEqual(expect.arrayContaining(["Settings", "workspace:server:billing"]));
    expect(matches).not.toContain("file:src/index.ts");
    const rows = listed("all", "ing");
    const workspaceRows = rows.filter((row) => row.startsWith("workspace:"));
    expect(workspaceRows.at(-1)).toBe("workspace:server:billing");
    expect(rows).not.toContain("# Recent workspaces");
  });

  it("Workspaces lists every workspace, current included, most recent first", () => {
    expect(listed("workspaces", "")).toEqual([
      "# Workspaces",
      "workspace:server:current",
      "workspace:server:payments",
      "workspace:server:onboarding",
      "workspace:server:docs",
      "workspace:server:search",
    ]);
  });

  it("Workspaces finds a workspace through its agent and appends archived matches in Archived section", () => {
    expect(listed("workspaces", "receipts")).toEqual([
      "# Workspaces",
      "workspace:server:onboarding",
      "# Archived",
      "workspace:server:billing",
    ]);
  });

  it("lists archived rows below every local section, as placed, without ranking them", () => {
    const later = workspace("deep", { title: "Unrelated deep tail", archived: true });
    expect(
      listed("all", "billing", {
        extraWorkspaces: [workspace("billing-active", { title: "Billing active" })],
        archived: [archived[0], later],
      }),
    ).toEqual([
      "# Workspaces",
      "workspace:server:billing-active",
      "# Archived",
      "workspace:server:billing",
      "workspace:server:deep",
    ]);
  });

  it("Files sub-list lists only files with no redundant section title", () => {
    expect(
      listed("all", "", {
        sublist: {
          kind: "workspace-files",
          id: "files",
          title: "Search files",
          placeholder: "Search files...",
        },
      }),
    ).toEqual(["file:src/index.ts"]);
  });

  it("item sub-lists show only their own items and keep models out of top-level All search", () => {
    const modelItems: CommandCenterContribution[] = [
      {
        id: "models:muse:muse-spark-open-background",
        group: "models",
        groupRank: 0,
        rank: 0,
        keywords: ["muse-spark-open-background"],
        visibility: "always",
        run: () => undefined,
        presentation: {
          kind: "choice",
          path: ["Muse", "muse-spark-open-background"],
          selected: false,
        },
      },
      {
        id: "models:claude:opus",
        group: "models",
        groupRank: 0,
        rank: 1,
        keywords: ["claude-opus"],
        visibility: "always",
        run: () => undefined,
        presentation: {
          kind: "choice",
          path: ["Claude", "Opus"],
          selected: true,
        },
      },
    ];
    const switchModel: CommandCenterContribution = {
      id: "switch-model",
      group: "agent",
      groupRank: -0.5,
      rank: 0,
      keywords: ["model", "switch model"],
      visibility: "always",
      presentation: {
        kind: "action",
        title: "Switch model",
        value: "muse-spark-open-background",
        sectionTitle: "Agent",
      },
      sublist: {
        kind: "items",
        id: "models",
        title: "Switch model",
        placeholder: "Search models...",
        items: modelItems,
      },
    };
    const leanSpec = workspace("lean-spec", { title: "lean-spec" });

    // Searching "spec" in All matches workspace 'lean-spec', never models or files.
    expect(
      listed("all", "spec", {
        archived: [],
        extraContributions: [switchModel],
        extraWorkspaces: [leanSpec],
      }),
    ).toEqual(["# Workspaces", "workspace:server:lean-spec"]);

    // Inside the Switch model sub-list, only models appear and filtering narrows them cleanly.
    expect(listed("all", "", { sublist: switchModel.sublist })).toEqual([
      "models:muse:muse-spark-open-background",
      "models:claude:opus",
    ]);
    expect(listed("all", "opus", { sublist: switchModel.sublist })).toEqual(["models:claude:opus"]);
  });

  it("Actions lists every action, including those that otherwise wait for a query", () => {
    expect(listed("actions", "")).toEqual([
      "# workspace",
      "New agent",
      "# actions",
      "Settings",
      "Group by status",
    ]);
  });
});

describe("command center archived tab", () => {
  // Latest archive first, as the hosts send them.
  const archivedWorkspaces = [
    workspace("receipts", {
      daysAgo: 1,
      title: "Emails",
      agentTitle: "Add receipts",
      archived: true,
    }),
    workspace("export", { daysAgo: 2, title: "Receipts export", archived: true }),
  ];

  function archivedAgent(id: string, title: string): CommandCenterArchivedAgentResult {
    return {
      kind: "archived-agent",
      id: `archived-agent:server:${id}`,
      serverId: "server",
      workspaceId: "current",
      agentId: id,
      provider: "mock",
      title,
      activityAt: new Date(Date.UTC(2026, 9, 30)),
      run: () => undefined,
    };
  }

  it("lists archived workspaces untitled, in the order they were placed", () => {
    expect(listed("archived", "", { archived: archivedWorkspaces })).toEqual([
      "workspace:server:receipts",
      "workspace:server:export",
    ]);
    expect(listed("archived", "receipts", { archived: archivedWorkspaces.toReversed() })).toEqual([
      "workspace:server:export",
      "workspace:server:receipts",
    ]);
  });

  it("ends with a note when the list was cut", () => {
    const rows = listed("archived", "", {
      archived: archivedWorkspaces,
      archivedFootnote: "Showing the latest 200",
    });

    expect(rows.at(-1)).toBe("# Showing the latest 200");
  });

  it("titles archived workspaces only below archived agents", () => {
    const agent = archivedAgent("a1", "Audit invoices");

    expect(listed("archived", "", { archived: [agent, ...archivedWorkspaces] })).toEqual([
      "# Archived agents",
      "archived-agent:server:a1",
      "# Archived workspaces",
      "workspace:server:receipts",
      "workspace:server:export",
    ]);
    expect(listed("archived", "", { archived: [agent] })).toEqual([
      "# Archived agents",
      "archived-agent:server:a1",
    ]);
  });

  it("titles a later run of one kind below another's as more of that kind", () => {
    const [receipts, exported] = archivedWorkspaces;
    expect(
      listed("archived", "", {
        archived: [receipts, archivedAgent("a1", "Audit invoices"), exported],
      }),
    ).toEqual([
      "workspace:server:receipts",
      "# Archived agents",
      "archived-agent:server:a1",
      "# More archived workspaces",
      "workspace:server:export",
    ]);
    expect(
      listed("archived", "", {
        archived: [
          archivedAgent("a1", "Audit invoices"),
          receipts,
          archivedAgent("a2", "Older audit"),
        ],
      }),
    ).toEqual([
      "# Archived agents",
      "archived-agent:server:a1",
      "# Archived workspaces",
      "workspace:server:receipts",
      "# More archived agents",
      "archived-agent:server:a2",
    ]);
  });

  it("gives archived agents and archived workspaces the two-line row height", () => {
    const projected = projectCommandCenterRows(
      buildCommandCenterSections({
        tab: "archived",
        sublist: null,
        query: "",
        rankWorkspaces: createWorkspaceRanker(),
        workspaces: [],
        archived: [archivedAgent("a1", "Audit invoices"), ...archivedWorkspaces].map(placed),
        showBackground: false,
        currentWorkspaceId: "workspace:server:current",
        contributions: [],
        files: [],
        titles: TITLES,
      }),
      COMMAND_CENTER_LIST_METRICS.desktop,
    );
    const agentRow = projected.rows.find((row) => row.key === "archived-agent:server:a1");
    const workspaceRow = projected.rows.find((row) => row.key === "workspace:server:export");
    expect(agentRow?.height).toBe(COMMAND_CENTER_LIST_METRICS.desktop.twoLineRow);
    expect(workspaceRow?.height).toBe(COMMAND_CENTER_LIST_METRICS.desktop.twoLineRow);
  });
});
