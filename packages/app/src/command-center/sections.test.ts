import { describe, expect, it } from "vitest";
import type { CommandCenterContribution, CommandCenterSublist } from "./contributions";
import type { CommandCenterFileResult, CommandCenterWorkspaceResult } from "./results";
import { COMMAND_CENTER_LIST_METRICS } from "./list-metrics";
import { projectCommandCenterRows } from "./results";
import { buildCommandCenterSections } from "./sections";
import type { CommandCenterTab } from "./tabs";
import { projectSearchContributions } from "./project-results";
import type { ProjectHostEntry, ProjectSummary } from "@/utils/projects";
import { createWorkspaceRanker } from "./workspace-search";

function workspace(
  id: string,
  options: {
    daysAgo?: number;
    title?: string;
    archived?: boolean;
    background?: boolean;
    agentTitle?: string;
  } = {},
): CommandCenterWorkspaceResult {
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
    agents: options.agentTitle
      ? [{ id: `${id}-agent`, title: options.agentTitle, provider: "mock" }]
      : [],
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
const contributions = [
  action("New agent", "workspace"),
  action("Settings", "actions"),
  action("Group by status", "actions", "query"),
];

function listed(
  tab: CommandCenterTab,
  query: string,
  options: {
    archivedMatchedByHost?: boolean;
    showBackground?: boolean;
    sublist?: CommandCenterSublist | null;
    projects?: readonly CommandCenterContribution[];
    extraContributions?: readonly CommandCenterContribution[];
    extraWorkspaces?: readonly CommandCenterWorkspaceResult[];
    archivedWorkspaces?: readonly CommandCenterWorkspaceResult[];
    archivedFootnote?: string;
  } = {},
) {
  const sections = buildCommandCenterSections({
    tab,
    projects: options.projects,
    sublist: options.sublist ?? null,
    query,
    rankWorkspaces: createWorkspaceRanker(),
    workspaces: options.extraWorkspaces ? [...workspaces, ...options.extraWorkspaces] : workspaces,
    archivedWorkspaces: options.archivedWorkspaces ?? (query ? archived : []),
    archivedFootnote: options.archivedFootnote,
    archivedMatchedByHost: options.archivedMatchedByHost ?? true,
    showBackground: options.showBackground ?? false,
    currentWorkspaceId: "workspace:server:current",
    contributions: options.extraContributions
      ? [...contributions, ...options.extraContributions]
      : contributions,
    files: [file],
    titles: { recentWorkspaces: "Recent workspaces", workspaces: "Workspaces", files: "Files" },
  });
  return projectCommandCenterRows(sections, COMMAND_CENTER_LIST_METRICS.desktop).rows.map((row) =>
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
      host("laptop", "/dev/checkout"),
    ]);
    const other = summary("other", [host("desktop", "/src/ledger")]);
    const projects = projectSearchContributions([linked, other], "Projects", () => {});
    const rows = listed("all", "Payments", { projects });
    expect(rows.slice(rows.indexOf("# Projects"), rows.indexOf("# Workspaces"))).toEqual([
      "# Projects",
      "project:linked",
      "project:other",
    ]);
    expect(listed("all", "/dev/checkout", { projects })).toContain("project:linked");
    expect(listed("all", "/dev/checkout", { projects })).not.toContain("project:other");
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

  it("Workspaces finds a workspace through its agent and appends archived matches", () => {
    expect(listed("workspaces", "receipts")).toEqual([
      "# Workspaces",
      "workspace:server:onboarding",
      "workspace:server:billing",
    ]);
  });

  it("keeps archived rows the host did not match for this query only if they match it", () => {
    // The previous query's archived results stand in while the next search loads.
    expect(listed("workspaces", "receipts", { archivedMatchedByHost: false })).toEqual([
      "# Workspaces",
      "workspace:server:onboarding",
    ]);
    expect(listed("workspaces", "billing", { archivedMatchedByHost: false })).toEqual([
      "# Workspaces",
      "workspace:server:billing",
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
        archivedMatchedByHost: false,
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

describe("command center archived workspaces list", () => {
  const sublist: CommandCenterSublist = {
    kind: "archived-workspaces",
    id: "archived-workspaces",
    title: "Archived workspaces",
    placeholder: "Search archived workspaces",
  };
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

  it("lists them without a query", () => {
    expect(listed("all", "", { sublist, archivedWorkspaces })).toEqual([
      "workspace:server:receipts",
      "workspace:server:export",
    ]);
  });

  it("keeps archive order under a query, even when a later row matches better", () => {
    expect(listed("all", "receipts", { sublist, archivedWorkspaces })).toEqual([
      "workspace:server:receipts",
      "workspace:server:export",
    ]);
  });

  it("ends with a note when the list was cut", () => {
    const rows = listed("all", "", {
      sublist,
      archivedWorkspaces,
      archivedFootnote: "Showing the latest 200",
    });

    expect(rows.at(-1)).toBe("# Showing the latest 200");
  });
});
