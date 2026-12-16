import { describe, expect, it } from "vitest";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
} from "@/hooks/use-sidebar-workspaces-list";
import {
  filterWorkspacesByQuery,
  hasActiveSidebarSearchQuery,
  orderFilteredProjectsByRank,
  orderFilteredWorkspacesByRank,
  type SidebarFilterAgent,
} from "./sidebar-agent-filter";

function makeWorkspace(overrides: Partial<SidebarWorkspaceEntry> = {}): SidebarWorkspaceEntry {
  const serverId = overrides.serverId ?? "srv-1";
  const workspaceId = overrides.workspaceId ?? "ws-1";
  return {
    workspaceKey: overrides.workspaceKey ?? `${serverId}:${workspaceId}`,
    serverId,
    workspaceId,
    projectViewKey: overrides.projectViewKey ?? "prj-1",
    projectName: overrides.projectName ?? "Paseo",
    projectKind: "git",
    workspaceKind: "worktree",
    background: false,
    name: overrides.name ?? "workspace",
    title: overrides.title ?? null,
    currentBranch: overrides.currentBranch ?? "main",
    statusBucket: overrides.statusBucket ?? "done",
    statusEnteredAt: overrides.statusEnteredAt ?? new Date("2026-12-10T00:00:00Z"),
    waitingOn: 0,
    heartbeatCount: 0,
    createdAt: null,
    lastUserMessageAt: null,
    workspaceDirectory: "/repo/ws",
    workspaceDirectoryLabel: "ws",
    pinnedAt: null,
    labels: overrides.labels ?? [],
    archivingAt: null,
    diffStat: null,
    prHint: overrides.prHint ?? null,
    archiveHasUncommittedChanges: null,
    archiveUnpushedCommitCount: null,
    scripts: [],
    hasRunningScripts: false,
    ...overrides,
  };
}

function makeAgent(overrides: Partial<SidebarFilterAgent> = {}): SidebarFilterAgent {
  return {
    id: overrides.id ?? "1111aaaa-2222-3333-4444-555566667777",
    serverId: overrides.serverId ?? "srv-1",
    workspaceId: overrides.workspaceId ?? "ws-1",
    title: overrides.title === undefined ? "Default agent" : overrides.title,
    provider: overrides.provider ?? "claude",
    lastActivityAt: overrides.lastActivityAt ?? new Date("2026-12-10T12:00:00Z"),
  };
}

describe("sidebar agent filter", () => {
  it("treats empty and whitespace-only queries as inactive", () => {
    expect(hasActiveSidebarSearchQuery("")).toBe(false);
    expect(hasActiveSidebarSearchQuery("   \t\n  ")).toBe(false);
    expect(hasActiveSidebarSearchQuery("auth")).toBe(true);
  });

  it("returns all workspaces untouched when the query is empty", () => {
    const first = makeWorkspace({ workspaceId: "ws-1", name: "Alpha" });
    const second = makeWorkspace({ workspaceId: "ws-2", name: "Beta" });

    const result = filterWorkspacesByQuery({
      workspaces: [first, second],
      agents: [],
      query: "   ",
    });

    expect(result.workspaces).toEqual([first, second]);
    expect(result.matchedAgentByWorkspaceKey.size).toBe(0);
    expect(result.rankByWorkspaceKey.size).toBe(0);
  });

  it("matches workspaces by title, branch, project name, label, and multi-host label", () => {
    const payments = makeWorkspace({
      workspaceId: "ws-payments",
      serverId: "srv-mac",
      projectViewKey: "prj-billing",
      projectName: "Billing",
      name: "Payments refactor",
      currentBranch: "feat/checkout-retry",
      labels: ["urgent", "backend"],
    });
    const docs = makeWorkspace({
      workspaceId: "ws-docs",
      serverId: "srv-linux",
      projectViewKey: "prj-docs",
      projectName: "Docs",
      name: "API guide",
      currentBranch: "docs/api",
    });
    const hostLabels = new Map([
      ["srv-mac", "BigMac"],
      ["srv-linux", "Hyades"],
    ]);

    expect(
      filterWorkspacesByQuery({
        workspaces: [payments, docs],
        agents: [],
        hostLabelsByServerId: hostLabels,
        query: "payments",
      }).workspaces.map((w) => w.workspaceId),
    ).toEqual(["ws-payments"]);

    expect(
      filterWorkspacesByQuery({
        workspaces: [payments, docs],
        agents: [],
        hostLabelsByServerId: hostLabels,
        query: "checkout",
      }).workspaces.map((w) => w.workspaceId),
    ).toEqual(["ws-payments"]);

    expect(
      filterWorkspacesByQuery({
        workspaces: [payments, docs],
        agents: [],
        hostLabelsByServerId: hostLabels,
        query: "billing urgent",
      }).workspaces.map((w) => w.workspaceId),
    ).toEqual(["ws-payments"]);

    expect(
      filterWorkspacesByQuery({
        workspaces: [payments, docs],
        agents: [],
        hostLabelsByServerId: hostLabels,
        query: "hyades api",
      }).workspaces.map((w) => w.workspaceId),
    ).toEqual(["ws-docs"]);
  });

  it("matches change-request numbers in Command Center spellings and ranks them first", () => {
    const withPr = makeWorkspace({
      workspaceId: "ws-pr",
      name: "Checkout fix",
      prHint: {
        number: 42,
        url: "https://github.com/org/repo/pull/42",
        state: "open",
        forge: "github",
        reviewDecision: null,
      },
    });
    const textual = makeWorkspace({
      workspaceId: "ws-text",
      name: "Migration 42",
    });

    for (const query of ["42", "#42", "!42", "pr 42", "mr!42", "PR #42"]) {
      const result = filterWorkspacesByQuery({
        workspaces: [textual, withPr],
        agents: [],
        query,
      });
      expect(result.workspaces[0]?.workspaceId, query).toBe("ws-pr");
    }
  });

  it("matches a workspace through a titled agent and records the matched agent", () => {
    const onboarding = makeWorkspace({
      workspaceId: "ws-onboarding",
      projectName: "Growth",
      name: "Onboarding flow",
    });
    const other = makeWorkspace({
      workspaceId: "ws-other",
      projectName: "Core",
      name: "Daemon",
    });
    const receiptAgent = makeAgent({
      id: "ag-receipts",
      workspaceId: "ws-onboarding",
      title: "Add receipt emails",
      provider: "codex",
    });

    const result = filterWorkspacesByQuery({
      workspaces: [onboarding, other],
      agents: [
        makeAgent({
          id: "ag-welcome",
          workspaceId: "ws-onboarding",
          title: "Polish welcome screen",
        }),
        receiptAgent,
      ],
      query: "growth receipt",
    });

    expect(result.workspaces.map((w) => w.workspaceId)).toEqual(["ws-onboarding"]);
    expect(result.matchedAgentByWorkspaceKey.get("srv-1:ws-onboarding")).toEqual({
      id: "ag-receipts",
      title: "Add receipt emails",
      provider: "codex",
    });
  });

  it("matches titled and untitled agents by agent ID prefix (4+) and substring (6+)", () => {
    const ws = makeWorkspace({
      workspaceId: "ws-1",
      name: "Sidebar work",
    });
    const untitled = makeAgent({
      id: "fae60843-d019-47a4-97b0-a8ea56c814df",
      workspaceId: "ws-1",
      title: null,
      provider: "claude",
    });

    const prefixResult = filterWorkspacesByQuery({
      workspaces: [ws],
      agents: [untitled],
      query: "fae6",
    });
    expect(prefixResult.workspaces.map((w) => w.workspaceId)).toEqual(["ws-1"]);
    expect(prefixResult.matchedAgentByWorkspaceKey.get("srv-1:ws-1")).toEqual({
      id: "fae60843-d019-47a4-97b0-a8ea56c814df",
      title: "fae60843-d019-47a4-97b0-a8ea56c814df",
      provider: "claude",
    });

    const substringResult = filterWorkspacesByQuery({
      workspaces: [ws],
      agents: [untitled],
      query: "a8ea56",
    });
    expect(substringResult.workspaces.map((w) => w.workspaceId)).toEqual(["ws-1"]);

    // Too short for prefix (<4) or substring (<6)
    expect(
      filterWorkspacesByQuery({
        workspaces: [ws],
        agents: [untitled],
        query: "fae",
      }).workspaces,
    ).toEqual([]);

    // Non-ID text queries never match untitled agents (even provider names or "untitled").
    for (const nonIdQuery of ["untitled", "claude", "agent"]) {
      expect(
        filterWorkspacesByQuery({
          workspaces: [ws],
          agents: [untitled],
          query: nonIdQuery,
        }).workspaces,
        nonIdQuery,
      ).toEqual([]);
    }
  });

  it("picks the best-matching agent in a multi-agent workspace by match class then recency", () => {
    const ws = makeWorkspace({ workspaceId: "ws-multi", name: "Core workspace" });
    const olderExactPrefix = makeAgent({
      id: "ag-prefix",
      workspaceId: "ws-multi",
      title: "Deploy pipeline",
      lastActivityAt: new Date("2026-12-10T10:00:00.000Z"),
    });
    const newerSubstring = makeAgent({
      id: "ag-substring",
      workspaceId: "ws-multi",
      title: "Fix redeploy hook",
      lastActivityAt: new Date("2026-12-10T14:00:00.000Z"),
    });

    // Closer match class (prefix "Deploy") beats newer substring ("redeploy").
    const classResult = filterWorkspacesByQuery({
      workspaces: [ws],
      agents: [olderExactPrefix, newerSubstring],
      query: "deploy",
    });
    expect(classResult.matchedAgentByWorkspaceKey.get("srv-1:ws-multi")?.id).toBe("ag-prefix");

    // Same match class: newer lastActivityAt wins.
    const olderSameClass = makeAgent({
      id: "ag-old",
      workspaceId: "ws-multi",
      title: "Audit auth tokens",
      lastActivityAt: new Date("2026-12-10T09:00:00.000Z"),
    });
    const newerSameClass = makeAgent({
      id: "ag-new",
      workspaceId: "ws-multi",
      title: "Audit auth sessions",
      lastActivityAt: new Date("2026-12-10T15:00:00.000Z"),
    });
    const recencyResult = filterWorkspacesByQuery({
      workspaces: [ws],
      agents: [olderSameClass, newerSameClass],
      query: "audit auth",
    });
    expect(recencyResult.matchedAgentByWorkspaceKey.get("srv-1:ws-multi")?.id).toBe("ag-new");
  });

  it("orders matching projects and workspaces by rank with stable tie-breaking", () => {
    const projectA: SidebarProjectEntry = {
      viewKey: "prj-a",
      projectName: "Alpha",
      projectKind: "git",
      iconWorkingDir: "/a",
      hosts: [],
      workspaces: [
        {
          workspaceKey: "srv-1:ws-a1",
          serverId: "srv-1",
          workspaceId: "ws-a1",
          projectViewKey: "prj-a",
          projectName: "Alpha",
          projectKind: "git",
          workspaceKind: "worktree",
          name: "ws-a1",
        },
        {
          workspaceKey: "srv-1:ws-a2",
          serverId: "srv-1",
          workspaceId: "ws-a2",
          projectViewKey: "prj-a",
          projectName: "Alpha",
          projectKind: "git",
          workspaceKind: "worktree",
          name: "ws-a2",
        },
      ],
    };
    const projectB: SidebarProjectEntry = {
      viewKey: "prj-b",
      projectName: "Beta",
      projectKind: "git",
      iconWorkingDir: "/b",
      hosts: [],
      workspaces: [
        {
          workspaceKey: "srv-1:ws-b1",
          serverId: "srv-1",
          workspaceId: "ws-b1",
          projectViewKey: "prj-b",
          projectName: "Beta",
          projectKind: "git",
          workspaceKind: "worktree",
          name: "ws-b1",
        },
      ],
    };
    const ranks = new Map([
      ["srv-1:ws-b1", 0],
      ["srv-1:ws-a2", 1],
      ["srv-1:ws-a1", 2],
    ]);

    const orderedProjects = orderFilteredProjectsByRank([projectA, projectB], ranks);
    expect(orderedProjects.map((p) => p.viewKey)).toEqual(["prj-b", "prj-a"]);
    expect(orderedProjects[1]?.workspaces.map((w) => w.workspaceId)).toEqual(["ws-a2", "ws-a1"]);

    const orderedWorkspaces = orderFilteredWorkspacesByRank(projectA.workspaces, ranks);
    expect(orderedWorkspaces.map((w) => w.workspaceId)).toEqual(["ws-a2", "ws-a1"]);
  });
});
