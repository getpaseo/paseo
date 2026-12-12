import { describe, expect, it } from "vitest";
import type { CommandCenterContribution, CommandCenterSublist } from "./contributions";
import type {
  CommandCenterArchivedAgentResult,
  CommandCenterFileResult,
  CommandCenterWorkspaceResult,
} from "./results";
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
    warmArchivedWorkspaces?: readonly CommandCenterWorkspaceResult[];
    archivedWorkspaces?: readonly CommandCenterWorkspaceResult[];
    archivedAgents?: readonly CommandCenterArchivedAgentResult[];
    archivedAgentsMatchedByHost?: boolean;
    archivedListsPending?: boolean;
    archivedFootnote?: string;
    farSearchSources?: Parameters<typeof buildCommandCenterSections>[0]["farSearchSources"];
  } = {},
) {
  const sections = buildCommandCenterSections({
    tab,
    projects: options.projects,
    sublist: options.sublist ?? null,
    query,
    rankWorkspaces: createWorkspaceRanker(),
    workspaces: options.extraWorkspaces ? [...workspaces, ...options.extraWorkspaces] : workspaces,
    warmArchivedWorkspaces: options.warmArchivedWorkspaces ?? [],
    archivedWorkspaces: options.archivedWorkspaces ?? (query ? archived : []),
    archivedAgents: options.archivedAgents,
    archivedAgentsMatchedByHost: options.archivedAgentsMatchedByHost,
    archivedListsPending: options.archivedListsPending ?? false,
    archivedFootnote: options.archivedFootnote,
    archivedMatchedByHost: options.archivedMatchedByHost ?? true,
    showBackground: options.showBackground ?? false,
    currentWorkspaceId: "workspace:server:current",
    contributions: options.extraContributions
      ? [...contributions, ...options.extraContributions]
      : contributions,
    files: [file],
    farSearchSources: options.farSearchSources,
    titles: {
      recentWorkspaces: "Recent workspaces",
      workspaces: "Workspaces",
      archived: "Archived",
      archivedAgents: "Archived agents",
      archivedWorkspaces: "Archived workspaces",
      files: "Files",
    },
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

  it("Workspaces finds a workspace through its agent and appends archived matches in Archived section", () => {
    expect(listed("workspaces", "receipts")).toEqual([
      "# Workspaces",
      "workspace:server:onboarding",
      "# Archived",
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
      "# Archived",
      "workspace:server:billing",
    ]);
  });

  it("serves warm-200 archived matches immediately and deduplicates appended #201+ tail hits", () => {
    const warmHit = workspace("warm-billing", {
      daysAgo: 5,
      title: "Billing warm",
      archived: true,
    });
    const warmTypo = workspace("warm-typo", {
      daysAgo: 10,
      title: "Billing archive",
      archived: true,
    });
    const deepTailHit = workspace("deep-billing", {
      daysAgo: 200,
      title: "Billing deep tail",
      archived: true,
    });

    // Near band alone (before server replies): warm slice hits appear synchronously with typo parity.
    expect(
      listed("workspaces", "billign", {
        warmArchivedWorkspaces: [warmHit, warmTypo],
        archivedWorkspaces: [],
      }),
    ).toEqual(["# Archived", "workspace:server:warm-billing", "workspace:server:warm-typo"]);

    // When server returns overlapping warm rows + new #201+ tail hits, warm order stays locked
    // (0px shift) and only newly discovered tail hits append at the end of Archived.
    expect(
      listed("workspaces", "billign", {
        warmArchivedWorkspaces: [warmHit, warmTypo],
        archivedWorkspaces: [warmTypo, warmHit, deepTailHit],
      }),
    ).toEqual([
      "# Archived",
      "workspace:server:warm-billing",
      "workspace:server:warm-typo",
      "workspace:server:deep-billing",
    ]);
  });

  it("upgrades a warm-matched workspace with richer agent matches from the server reply while keeping its slot", () => {
    const warmVersion = workspace("mixed", {
      daysAgo: 5,
      title: "Unrelated task",
      archived: true,
      agents: [{ id: "latest-chat", title: "Rebillinggate checks" }],
    });
    const warmOther = workspace("warm-other", {
      daysAgo: 10,
      title: "Billing other",
      archived: true,
    });
    const serverVersion = workspace("mixed", {
      daysAgo: 5,
      title: "Unrelated task",
      archived: true,
      agents: [
        { id: "latest-chat", title: "Rebillinggate checks" },
        { id: "older-chat", title: "Billing cleanup" },
      ],
    });
    const deepTail = workspace("deep-tail", {
      daysAgo: 20,
      title: "Billing deep",
      archived: true,
    });

    const rankWorkspaces = createWorkspaceRanker();
    const sections = buildCommandCenterSections({
      tab: "workspaces",
      query: "billing",
      sublist: null,
      contributions: [],
      workspaces: [],
      warmArchivedWorkspaces: [warmVersion, warmOther],
      archivedWorkspaces: [serverVersion, deepTail],
      files: [],
      rankWorkspaces,
      titles: {
        recentWorkspaces: "Recent workspaces",
        workspaces: "Workspaces",
        archived: "Archived",
        archivedAgents: "Archived agents",
        archivedWorkspaces: "Archived workspaces",
        files: "Files",
      },
      archivedMatchedByHost: true,
      currentWorkspaceId: null,
      showBackground: false,
    });

    const archivedResults = sections
      .find((section) => section.id === "archived")
      ?.results.filter(
        (result): result is CommandCenterWorkspaceResult => result.kind === "workspace",
      );
    expect(archivedResults?.map((result) => result.id)).toEqual([
      "workspace:server:warm-other",
      "workspace:server:mixed",
      "workspace:server:deep-tail",
    ]);
    expect(archivedResults?.[1]?.matchedAgent).toEqual({
      id: "older-chat",
      title: "Billing cleanup",
      provider: "mock",
    });
  });

  it("keeps far-band SearchSources strictly below local Workspaces and Archived in deterministic order", () => {
    expect(
      listed("all", "billing", {
        extraWorkspaces: [workspace("billing-active", { title: "Billing active" })],
        warmArchivedWorkspaces: [archived[0]],
        archivedWorkspaces: [],
        farSearchSources: [
          {
            id: "plugins",
            band: "far",
            order: 20,
            pending: false,
            error: null,
            sections: [
              {
                id: "plugins",
                band: 0, // Even if a source tries to claim band 0, it stays below local sections.
                rank: 0,
                title: "Plugins",
                results: [
                  {
                    kind: "contribution",
                    id: "plugin:billing",
                    contribution: action("plugin:billing", "plugins"),
                  },
                ],
              },
            ],
          },
          {
            id: "transcripts",
            band: "far",
            order: 10,
            pending: false,
            error: null,
            sections: [
              {
                id: "transcripts",
                band: 0,
                rank: 0,
                title: "Transcripts",
                results: [
                  {
                    kind: "contribution",
                    id: "transcript:billing",
                    contribution: action("transcript:billing", "transcripts"),
                  },
                ],
              },
            ],
          },
        ],
      }),
    ).toEqual([
      "# Workspaces",
      "workspace:server:billing-active",
      "# Archived",
      "workspace:server:billing",
      "# Transcripts",
      "transcript:billing",
      "# Plugins",
      "plugin:billing",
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

  it("lists only archived workspaces without a query, latest first", () => {
    expect(listed("archived", "", { archivedWorkspaces })).toEqual([
      "workspace:server:receipts",
      "workspace:server:export",
    ]);
  });

  it("keeps archive order under a host-matched query, even when a later row matches better", () => {
    expect(
      listed("archived", "receipts", { archivedWorkspaces, archivedMatchedByHost: true }),
    ).toEqual(["workspace:server:receipts", "workspace:server:export"]);
  });

  it("filters retained warm rows synchronously while a new query is in flight", () => {
    expect(
      listed("archived", "export", {
        archivedWorkspaces,
        archivedMatchedByHost: false,
      }),
    ).toEqual(["workspace:server:export"]);
  });

  it("ends with a note when the list was cut", () => {
    const rows = listed("archived", "", {
      archivedWorkspaces,
      archivedFootnote: "Showing the latest 200",
    });

    expect(rows.at(-1)).toBe("# Showing the latest 200");
  });

  function archivedAgentResult(
    id: string,
    title: string,
    daysAgo = 1,
  ): CommandCenterArchivedAgentResult {
    return {
      kind: "archived-agent",
      id: `archived-agent:server:${id}`,
      serverId: "server",
      workspaceId: "current",
      agentId: id,
      provider: "mock",
      title,
      activityAt: new Date(Date.UTC(2026, 9, 30) - daysAgo * 86_400_000),
      run: () => undefined,
    };
  }

  it("assigns two-line row height to archived agents matching archived workspaces", () => {
    const projected = projectCommandCenterRows(
      buildCommandCenterSections({
        tab: "archived",
        sublist: null,
        query: "",
        rankWorkspaces: createWorkspaceRanker(),
        workspaces: [],
        warmArchivedWorkspaces: [],
        archivedWorkspaces,
        archivedMatchedByHost: true,
        showBackground: false,
        currentWorkspaceId: "workspace:server:current",
        contributions: [],
        files: [],
        archivedAgents: [archivedAgentResult("a1", "Audit invoices")],
        titles: {
          recentWorkspaces: "Recent workspaces",
          workspaces: "Workspaces",
          archived: "Archived",
          archivedAgents: "Archived agents",
          archivedWorkspaces: "Archived workspaces",
          files: "Files",
        },
      }),
      COMMAND_CENTER_LIST_METRICS.desktop,
    );
    const agentRow = projected.rows.find((row) => row.key === "archived-agent:server:a1");
    const workspaceRow = projected.rows.find((row) => row.key === "workspace:server:export");
    expect(agentRow?.height).toBe(COMMAND_CENTER_LIST_METRICS.desktop.twoLineRow);
    expect(workspaceRow?.height).toBe(COMMAND_CENTER_LIST_METRICS.desktop.twoLineRow);
  });

  it("renders Archived agents before Archived workspaces when inside a workspace with archived agents", () => {
    const agentResult = archivedAgentResult("a1", "Audit invoices");

    expect(listed("archived", "", { archivedWorkspaces, archivedAgents: [agentResult] })).toEqual([
      "# Archived agents",
      "archived-agent:server:a1",
      "# Archived workspaces",
      "workspace:server:receipts",
      "workspace:server:export",
    ]);

    expect(
      listed("archived", "", { archivedWorkspaces: [], archivedAgents: [agentResult] }),
    ).toEqual(["# Archived agents", "archived-agent:server:a1"]);
  });

  it("lists nothing without a query until both archived lists have answered, so neither lands above the other", () => {
    const agentResult = archivedAgentResult("a1", "Audit invoices");

    expect(
      listed("archived", "", {
        archivedWorkspaces,
        archivedAgents: [],
        archivedListsPending: true,
      }),
    ).toEqual([]);
    expect(
      listed("archived", "", {
        archivedWorkspaces: [],
        archivedAgents: [agentResult],
        archivedListsPending: true,
      }),
    ).toEqual([]);
  });

  it("keeps filtering the rows it has while a list answers a query", () => {
    expect(
      listed("archived", "export", {
        archivedWorkspaces,
        archivedMatchedByHost: false,
        archivedListsPending: true,
      }),
    ).toEqual(["workspace:server:export"]);
  });

  it("filters retained archived agents synchronously while a query is in flight", () => {
    const archivedAgents = [
      archivedAgentResult("a1", "Billing audit"),
      archivedAgentResult("a2", "Docs cleanup", 2),
    ];

    expect(
      listed("archived", "billing", {
        archivedWorkspaces: [],
        archivedAgents,
        archivedAgentsMatchedByHost: false,
      }),
    ).toEqual(["# Archived agents", "archived-agent:server:a1"]);
  });
});
