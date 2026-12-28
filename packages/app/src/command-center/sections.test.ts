import { describe, expect, it } from "vitest";
import type { PlacedRow } from "@/search";
import type { CommandCenterContribution, CommandCenterSublist } from "./contributions";
import type {
  CommandCenterArchivedAgentResult,
  CommandCenterFileResult,
  CommandCenterResult,
  CommandCenterShowAllResult,
  CommandCenterWorkspaceResult,
} from "./results";
import { getCommandCenterListMetrics } from "./list-metrics";
import { projectCommandCenterRows } from "./results";
import { buildCommandCenterSections } from "./sections";
import type { CommandCenterTab } from "./tabs";
import { projectSearchContributions } from "./project-results";
import type { ProjectHostEntry, ProjectSummary } from "@/utils/projects";
import { createWorkspaceRanker } from "./workspace-search";

const metrics = getCommandCenterListMetrics(14, false);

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
  recentlyArchived: "Recently archived",
  files: "Files",
};

function showAllRow(id: string, title: string): CommandCenterShowAllResult {
  return { kind: "show-all", id, title, icon: () => null, testId: id, run: () => undefined };
}

const SHOW_ALL = {
  archived: showAllRow("show-all-archived", "Show all archived"),
  archivedAgents: showAllRow("show-all-archived-agents", "Show all archived agents"),
};

/** Archived workspaces as the hosts' heads hold them, latest archive first. */
function archivedHead(count: number): CommandCenterWorkspaceResult[] {
  return Array.from({ length: count }, (_, index) =>
    workspace(`archived-${count - index}`, { daysAgo: index, archived: true }),
  );
}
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
    projects?: readonly CommandCenterContribution[];
    extraContributions?: readonly CommandCenterContribution[];
    extraWorkspaces?: readonly CommandCenterWorkspaceResult[];
    /** What the archive search placed. By default, Billing cleanup once something is typed. */
    archived?: readonly CommandCenterResult[];
    /** The archived workspaces Command Center took when the user opened it. */
    archivedPreview?: readonly CommandCenterWorkspaceResult[];
    archivedAgentsExpanded?: boolean;
    /** Workspace IDs this device visited on `server`, most recent first. */
    visitedIds?: readonly string[];
  } = {},
) {
  const sections = buildCommandCenterSections({
    tab,
    projects: options.projects,
    sublist: options.sublist ?? null,
    query,
    rankWorkspaces: createWorkspaceRanker(),
    visitOrder: (options.visitedIds ?? []).map((id) => ({ serverId: "server", workspaceId: id })),
    workspaces: options.extraWorkspaces ? [...workspaces, ...options.extraWorkspaces] : workspaces,
    archived: (options.archived ?? (query ? archived : [])).map(placed),
    archivedPreview: options.archivedPreview ?? [],
    archivedAgentsExpanded: options.archivedAgentsExpanded ?? false,
    showAll: SHOW_ALL,
    showBackground: options.showBackground ?? false,
    currentWorkspaceId: "workspace:server:current",
    contributions: options.extraContributions
      ? [...contributions, ...options.extraContributions]
      : contributions,
    files: [file],
    titles: TITLES,
  });
  return projectCommandCenterRows(sections, metrics).rows.map((row) =>
    row.kind === "section" ? `# ${row.title ?? ""}` : row.key,
  );
}

describe("command center tabs", () => {
  it("finds empty and linked project views by name or placement path", () => {
    const host = (serverId: string, repoRoot: string): ProjectHostEntry => ({
      serverId,
      serverName: serverId,
      projectId: "id",
      projectName: "Payments",
      projectCustomName: null,
      isOnline: true,
      repoRoot,
      worktreeSupport: "supported",
      workspaceCount: 0,
      workspaces: [],
    });
    const summary = (viewKey: string, hosts: ProjectHostEntry[]): ProjectSummary => ({
      viewKey,
      projectName: "Payments",
      hosts,
      hostCount: hosts.length,
      onlineHostCount: hosts.length,
      totalWorkspaceCount: 0,
    });
    const linked = summary("linked", [
      host("desktop", "/src/billing"),
      { ...host("laptop", "/dev/checkout"), projectName: "Cashier" },
    ]);
    const other = summary("other", [host("desktop", "/src/ledger")]);
    const revealed: ProjectHostEntry[][] = [];
    const reveal = ({ hosts }: Pick<ProjectSummary, "hosts">) => {
      revealed.push(hosts);
    };
    const projects = projectSearchContributions([linked, other], "Projects", reveal);
    expect(listed("projects", "", { projects })).toEqual(["project:linked", "project:other"]);
    expect(projects[0].presentation).toMatchObject({
      title: "Payments",
      subtitle: "desktop · laptop",
    });
    projects[0].run?.();
    const scoped = projectSearchContributions([linked, other], "Projects", reveal, "laptop");
    expect(listed("projects", "", { projects: scoped })).toEqual(["project:linked"]);
    expect(scoped[0].presentation).toMatchObject({
      title: "Cashier",
      subtitle: "laptop · /dev/checkout",
    });
    scoped[0].run?.();
    expect(revealed).toEqual([linked.hosts, [linked.hosts[1]]]);
    expect(listed("projects", "/src/billing", { projects: scoped })).toEqual([]);
    const rows = listed("all", "Payments", { projects });
    expect(rows.slice(rows.indexOf("# Projects"), rows.indexOf("# Workspaces"))).toEqual([
      "# Projects",
      "project:linked",
      "project:other",
    ]);
    for (const query of ["/dev/checkout", "/src/billing", "Cashier", "laptop"]) {
      expect(listed("projects", query, { projects })).toEqual(["project:linked"]);
    }
    expect(listed("all", "", { projects })).not.toContain("# Projects");
  });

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

  it("Workspaces lists visited workspaces first in visit order, then the rest by status recency", () => {
    expect(
      listed("workspaces", "", {
        visitedIds: ["search", "payments"],
      }),
    ).toEqual([
      "# Workspaces",
      "workspace:server:search",
      "workspace:server:payments",
      "workspace:server:current",
      "workspace:server:onboarding",
      "workspace:server:docs",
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

describe("command center archived previews", () => {
  it("All shows three recent, two archived and Show all archived, then actions", () => {
    expect(listed("all", "", { archivedPreview: archivedHead(9) })).toEqual([
      "# Recent workspaces",
      "workspace:server:payments",
      "workspace:server:onboarding",
      "workspace:server:docs",
      "# Recently archived",
      "workspace:server:archived-9",
      "workspace:server:archived-8",
      "show-all-archived",
      "# workspace",
      "New agent",
      "# actions",
      "Settings",
    ]);
  });

  it("Workspaces ends with three archived workspaces and Show all archived", () => {
    expect(listed("workspaces", "", { archivedPreview: archivedHead(9) })).toEqual([
      "# Workspaces",
      "workspace:server:current",
      "workspace:server:payments",
      "workspace:server:onboarding",
      "workspace:server:docs",
      "workspace:server:search",
      "# Archived workspaces",
      "workspace:server:archived-9",
      "workspace:server:archived-8",
      "workspace:server:archived-7",
      "show-all-archived",
    ]);
  });

  it("an unarchived workspace leaves the preview and the next older one takes the last slot", () => {
    const held = archivedHead(9).filter((row) => row.workspaceId !== "archived-9");
    const rows = listed("all", "", { archivedPreview: held });
    expect(rows.slice(4, 8)).toEqual([
      "# Recently archived",
      "workspace:server:archived-8",
      "workspace:server:archived-7",
      "show-all-archived",
    ]);
    expect(rows.indexOf("New agent")).toBe(9);
  });

  it("with fewer archived than the preview holds, the block is shorter but keeps Show all archived", () => {
    expect(listed("workspaces", "", { archivedPreview: archivedHead(1) }).slice(-3)).toEqual([
      "# Archived workspaces",
      "workspace:server:archived-1",
      "show-all-archived",
    ]);
  });

  it("with nothing archived, All and Workspaces look as they did", () => {
    expect(listed("all", "", { archivedPreview: [] })).not.toContain("# Recently archived");
    expect(listed("all", "", { archivedPreview: [] })).not.toContain("show-all-archived");
    expect(listed("workspaces", "", { archivedPreview: [] })).toEqual([
      "# Workspaces",
      "workspace:server:current",
      "workspace:server:payments",
      "workspace:server:onboarding",
      "workspace:server:docs",
      "workspace:server:search",
    ]);
  });

  it("All's Recent follows this device's visit order, then status recency, and leaves out the open workspace", () => {
    const rows = listed("all", "", {
      visitedIds: ["current", "search", "docs"],
    });
    expect(rows.slice(0, 5)).toEqual([
      "# Recent workspaces",
      "workspace:server:search",
      "workspace:server:docs",
      "workspace:server:payments",
      "# workspace",
    ]);
  });

  it("a query lists what the search placed and no preview", () => {
    const rows = listed("all", "billing", { archivedPreview: archivedHead(9) });
    expect(rows).not.toContain("# Recently archived");
    expect(rows).not.toContain("show-all-archived");
    expect(rows).toContain("workspace:server:billing");
  });

  it("measures the All preview as the mockup does: 46px archived rows and a 32px Show all row", () => {
    const projected = projectCommandCenterRows(
      buildCommandCenterSections({
        tab: "all",
        sublist: null,
        query: "",
        rankWorkspaces: createWorkspaceRanker(),
        visitOrder: [],
        workspaces,
        archived: [],
        archivedPreview: archivedHead(9),
        archivedAgentsExpanded: false,
        showAll: SHOW_ALL,
        showBackground: false,
        currentWorkspaceId: "workspace:server:current",
        contributions,
        files: [],
        titles: TITLES,
      }),
      metrics,
    );
    const height = (key: string) => projected.rows.find((row) => row.key === key)?.height;
    const top = (key: string) => projected.offsets[projected.rows.findIndex((r) => r.key === key)];
    expect(height("workspace:server:archived-9")).toBe(46);
    expect(height("show-all-archived")).toBe(32);
    // Recent (label + 3 rows) 170, Recently archived label 49, 2 x 46, Show all 32.
    expect(top("section:archived-preview")).toBe(170);
    expect(top("section:workspace")).toBe(170 + 49 + 2 * 46 + 32);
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

  function archivedAgents(count: number): CommandCenterArchivedAgentResult[] {
    return Array.from({ length: count }, (_, index) =>
      archivedAgent(`a${index + 1}`, `Agent ${index + 1}`),
    );
  }

  it("shows five archived agents and Show all archived agents until the user asks for all", () => {
    const placedRows = [...archivedAgents(25), ...archivedWorkspaces];
    expect(listed("archived", "", { archived: placedRows })).toEqual([
      "# Archived agents",
      "archived-agent:server:a1",
      "archived-agent:server:a2",
      "archived-agent:server:a3",
      "archived-agent:server:a4",
      "archived-agent:server:a5",
      "show-all-archived-agents",
      "# Archived workspaces",
      "workspace:server:receipts",
      "workspace:server:export",
    ]);

    const expanded = listed("archived", "", { archived: placedRows, archivedAgentsExpanded: true });
    expect(expanded.filter((row) => row.startsWith("archived-agent:"))).toHaveLength(25);
    expect(expanded).not.toContain("show-all-archived-agents");
    expect(expanded.at(-3)).toBe("# Archived workspaces");
  });

  it("lists five or fewer archived agents without Show all archived agents", () => {
    expect(
      listed("archived", "", { archived: [...archivedAgents(5), ...archivedWorkspaces] }),
    ).not.toContain("show-all-archived-agents");
  });

  it("a query lists every archived agent it found", () => {
    const rows = listed("archived", "agent", { archived: archivedAgents(25) });
    expect(rows.filter((row) => row.startsWith("archived-agent:"))).toHaveLength(25);
    expect(rows).not.toContain("show-all-archived-agents");
  });

  it("older archived agents paged in after expanding land below every placed row", () => {
    const [receipts, exported] = archivedWorkspaces;
    const rows = listed("archived", "", {
      archived: [...archivedAgents(6), receipts, exported, archivedAgent("old", "Old agent")],
      archivedAgentsExpanded: true,
    });
    expect(rows.slice(-2)).toEqual(["# More archived agents", "archived-agent:server:old"]);
  });

  it("gives archived agents and archived workspaces the two-line row height", () => {
    const projected = projectCommandCenterRows(
      buildCommandCenterSections({
        tab: "archived",
        sublist: null,
        query: "",
        rankWorkspaces: createWorkspaceRanker(),
        visitOrder: [],
        workspaces: [],
        archived: [archivedAgent("a1", "Audit invoices"), ...archivedWorkspaces].map(placed),
        archivedPreview: [],
        archivedAgentsExpanded: false,
        showAll: SHOW_ALL,
        showBackground: false,
        currentWorkspaceId: "workspace:server:current",
        contributions: [],
        files: [],
        titles: TITLES,
      }),
      metrics,
    );
    const agentRow = projected.rows.find((row) => row.key === "archived-agent:server:a1");
    const workspaceRow = projected.rows.find((row) => row.key === "workspace:server:export");
    expect(agentRow?.height).toBe(metrics.twoLineRow);
    expect(workspaceRow?.height).toBe(metrics.twoLineRow);
  });
});
