import { createNameTypoMatcher } from "./name-typo";
import { describe, expect, it } from "vitest";
import type { CommandCenterWorkspaceAgent, CommandCenterWorkspaceResult } from "./results";
import { createWorkspaceRanker } from "./workspace-search";

function workspace(input: {
  id: string;
  title?: string;
  subtitle?: string;
  changeRequestNumber?: number | null;
  activityAt?: Date | null;
  agents?: readonly CommandCenterWorkspaceAgent[];
  opened?: string[];
}): CommandCenterWorkspaceResult {
  return {
    kind: "workspace",
    serverId: "server",
    workspaceId: input.id,
    id: input.id,
    title: input.title ?? input.id,
    subtitle: input.subtitle ?? "",
    project: { viewKey: "project", name: "project", iconDataUri: null },
    changeRequestNumber: input.changeRequestNumber ?? null,
    activityAt: input.activityAt ?? null,
    agents: input.agents ?? [],
    matchedAgent: null,
    archived: false,
    background: false,
    run: () => input.opened?.push("workspace"),
    openAgent: (agentId) => input.opened?.push(agentId),
  };
}

function agent(id: string, title: string): CommandCenterWorkspaceAgent {
  return { id, title, provider: "mock" };
}

/** The device's visit order for workspaces that `workspace()` made, most recent first. */
function visits(visitedIds: readonly string[]) {
  return visitedIds.map((id) => ({ serverId: "server", workspaceId: id }));
}

function rowIds(rows: readonly CommandCenterWorkspaceResult[]): string[] {
  return rows.map((row) => row.id);
}

function ids(
  rows: readonly CommandCenterWorkspaceResult[],
  query: string,
  visitedIds: readonly string[] = [],
): string[] {
  return createWorkspaceRanker()({
    workspaces: rows,
    query,
    visitOrder: visits(visitedIds),
  }).map((row) => row.id);
}

describe("workspace ranking", () => {
  const subject = workspace({
    id: "payments",
    title: "Payments refactor",
    subtitle: "Primary host · feature/checkout",
    changeRequestNumber: 42,
  });

  it("matches everything when the query is empty", () => {
    expect(ids([subject], "  ")).toEqual(["payments"]);
  });

  it("matches its own change-request number in every spelling", () => {
    const spellings = ["42", " 42 ", "#42", "!42", "pr 42", "mr 42", "PR #42", "mr!42", "pr42"];
    for (const query of spellings) {
      expect(ids([subject], query)).toEqual(["payments"]);
    }
  });

  it("does not take the number path for text that merely contains digits", () => {
    const numbered = workspace({ id: "unrelated workspace", changeRequestNumber: 42 });
    for (const query of ["fix-42-retries", "42x", "v4.2", "pr"]) {
      expect(ids([numbered], query)).toEqual([]);
    }
  });

  it("does not match a different change-request number that shares digits", () => {
    const other = workspace({ id: "unrelated", changeRequestNumber: 142 });
    expect(ids([other], "42")).toEqual([]);
  });

  it("still matches on title and branch text", () => {
    expect(ids([subject], "checkout")).toEqual(["payments"]);
    expect(ids([subject], "payments")).toEqual(["payments"]);
  });

  it("leaves a workspace without a change request unaffected", () => {
    const noPr = workspace({ id: "docs workspace" });
    expect(ids([noPr], "42")).toEqual([]);
    expect(ids([noPr], "docs")).toEqual(["docs workspace"]);
  });

  it("falls back to text matching when the number does not match", () => {
    const textual = workspace({
      id: "text",
      subtitle: "branch fix-42-retries",
      changeRequestNumber: 7,
    });
    expect(ids([textual], "42")).toEqual(["text"]);
  });

  it("ranks an exact change request above an ordinary text match", () => {
    const text = workspace({ id: "a-text", title: "Migration 42" });
    expect(ids([text, subject], "42")).toEqual(["payments", "a-text"]);
  });

  it("orders workspaces in the same match class by recency at every prefix", () => {
    const older = workspace({
      id: "older",
      title: "Usage hover card",
      activityAt: new Date("2026-10-01T00:00:00Z"),
    });
    const newer = workspace({
      id: "newer",
      title: "Deliver sidebar usage",
      activityAt: new Date("2026-10-17T00:00:00Z"),
    });
    for (const query of ["u", "us", "usa", "usag", "usage"]) {
      expect(ids([older, newer], query), query).toEqual(["newer", "older"]);
    }
  });

  it("does not flip a newer workspace below an older exact-title workspace on the final character", () => {
    const newer = workspace({
      id: "newer",
      title: "paseo command center",
      activityAt: new Date("2026-10-17T00:00:00Z"),
    });
    const older = workspace({
      id: "older",
      title: "paseo",
      activityAt: new Date("2026-10-01T00:00:00Z"),
    });
    for (const query of ["p", "pa", "pas", "pase", "paseo"]) {
      expect(ids([newer, older], query), query).toEqual(["newer", "older"]);
    }
  });

  it("lists every workspace most recent first when the query is empty", () => {
    const rows = Array.from({ length: 8 }, (_, index) =>
      workspace({ id: `w${index}`, activityAt: new Date(2026, 0, index + 1) }),
    );
    expect(ids(rows, "")).toEqual(["w7", "w6", "w5", "w4", "w3", "w2", "w1", "w0"]);
  });

  it("matches a workspace through one of its agents and names that agent", () => {
    const receipts = agent("agent-receipts", "Add receipt emails");
    const row = workspace({
      id: "onboarding",
      title: "Onboarding flow",
      agents: [agent("agent-welcome", "Polish welcome screen"), receipts],
    });
    const [ranked] = createWorkspaceRanker()({ workspaces: [row], query: "receipt" });
    expect(ranked.id).toBe("onboarding");
    expect(ranked.matchedAgent).toEqual(receipts);
  });

  it("names no agent when the workspace's own text matched", () => {
    const row = workspace({
      id: "payments",
      title: "Payments refactor",
      agents: [agent("agent-payments", "Payments retries")],
    });
    const [ranked] = createWorkspaceRanker()({ workspaces: [row], query: "payments" });
    expect(ranked.matchedAgent).toBeNull();
  });

  it("ranks a workspace's own match above an equally good match through an agent", () => {
    const viaAgent = workspace({
      id: "via-agent",
      title: "Onboarding flow",
      activityAt: new Date("2026-10-17T00:00:00Z"),
      agents: [agent("a", "Receipt emails")],
    });
    const own = workspace({
      id: "own",
      title: "Receipt redesign",
      activityAt: new Date("2026-10-01T00:00:00Z"),
    });
    expect(ids([viaAgent, own], "receipt")).toEqual(["own", "via-agent"]);
  });

  it("picks the best-matching agent for the line", () => {
    const row = workspace({
      id: "w",
      title: "Onboarding",
      agents: [agent("loose", "Reconcile cash receipts later"), agent("exact", "receipts")],
    });
    const [ranked] = createWorkspaceRanker()({ workspaces: [row], query: "receipts" });
    expect(ranked.matchedAgent?.id).toBe("exact");
  });

  it("matches a query split between the workspace's text and an agent's title", () => {
    const login = agent("agent-login", "Fix login retries");
    const row = workspace({ id: "payments", title: "payments", agents: [login] });
    const [ranked] = createWorkspaceRanker()({ workspaces: [row], query: "payments login" });
    expect(ranked?.id).toBe("payments");
    expect(ranked?.matchedAgent).toEqual(login);
  });

  it("names the agent when it matches better than a loose match on the workspace's text", () => {
    const opened: string[] = [];
    const login = agent("agent-login", "Fix login retries");
    const row = workspace({
      id: "long-input",
      title: "Long input",
      // "login" is a subsequence of "long-input", the weakest kind of match.
      subtitle: "Local · paseo · feature/long-input",
      agents: [login],
      opened,
    });
    const [ranked] = createWorkspaceRanker()({ workspaces: [row], query: "login" });
    expect(ranked?.matchedAgent).toEqual(login);
    ranked?.run();
    expect(opened).toEqual(["agent-login"]);
  });

  it("keeps a change-request hit on the workspace even when an agent's title names the number", () => {
    const opened: string[] = [];
    const row = workspace({
      id: "payments",
      title: "Payments refactor",
      changeRequestNumber: 42,
      agents: [agent("agent-review", "Address PR 42 review comments")],
      opened,
    });
    const rank = createWorkspaceRanker();
    for (const query of ["42", "pr 42", "#42"]) {
      const [ranked] = rank({ workspaces: [row], query });
      expect(ranked?.matchedAgent).toBeNull();
      ranked?.run();
    }
    expect(opened).toEqual(["workspace", "workspace", "workspace"]);
  });

  it("names no agent while the workspace's own text matches every keystroke contiguously", () => {
    const row = workspace({
      id: "fix-login-bug",
      title: "fix-login-bug",
      subtitle: "paseo · fix/login-bug",
      agents: [agent("agent-login", "Login page fix")],
    });
    const rank = createWorkspaceRanker();
    for (const query of ["l", "lo", "log", "logi", "login"]) {
      expect(rank({ workspaces: [row], query })[0]?.matchedAgent).toBeNull();
    }
  });

  it("names no agent whose one-word title matches better than the workspace's whole word", () => {
    const row = workspace({
      id: "review-queue",
      title: "Review queue",
      agents: [agent("agent-review", "Review")],
    });
    expect(
      createWorkspaceRanker()({ workspaces: [row], query: "review" })[0]?.matchedAgent,
    ).toBeNull();
  });

  it("ranks a better match through an agent above a looser match on a workspace's own text", () => {
    const loose = workspace({
      id: "loose-own",
      title: "Long input",
      subtitle: "Local · paseo · feature/long-input",
      activityAt: new Date("2026-10-17T00:00:00Z"),
    });
    const viaAgent = workspace({
      id: "via-agent",
      title: "Auth",
      activityAt: new Date("2026-10-01T00:00:00Z"),
      agents: [agent("a", "login page")],
    });
    expect(ids([loose, viaAgent], "login")).toEqual(["via-agent", "loose-own"]);
  });

  it("keeps a workspace that also matches on its own name first while typing an agent's title", () => {
    const ownAndAgent = workspace({
      id: "oauth-refactor",
      activityAt: new Date("2026-10-17T00:00:00Z"),
      agents: [agent("agent-a", "Auth flow fix")],
    });
    const agentOnly = workspace({
      id: "cleanup",
      activityAt: new Date("2026-10-01T00:00:00Z"),
      agents: [agent("agent-b", "Auth flow fix")],
    });
    for (const query of ["a", "au", "auth", "auth f", "auth fl", "auth flow"]) {
      expect(ids([ownAndAgent, agentOnly], query)).toEqual(["oauth-refactor", "cleanup"]);
    }
  });

  it("ranks a word match on a workspace's name above a newer one that matches only inside a word", () => {
    const rank = createWorkspaceRanker();
    const authService = workspace({
      id: "auth-service",
      activityAt: new Date("2026-10-01T00:00:00Z"),
    });
    const oauthRefactor = workspace({
      id: "oauth-refactor",
      activityAt: new Date("2026-10-17T00:00:00Z"),
      agents: [agent("agent-auth", "Auth flow fix")],
    });
    const authRows = rank({ workspaces: [oauthRefactor, authService], query: "auth" });
    expect(authRows.map((row) => row.id)).toEqual(["auth-service", "oauth-refactor"]);
    // The row that matched through its agent says so.
    expect(authRows[1]?.matchedAgent?.title).toBe("Auth flow fix");

    const fixLogin = workspace({ id: "fix-login", activityAt: new Date("2026-10-17T00:00:00Z") });
    const prefixedThing = workspace({
      id: "prefixed-thing",
      activityAt: new Date("2026-10-01T00:00:00Z"),
      agents: [agent("agent-fix", "Fix")],
    });
    const fixRows = rank({ workspaces: [prefixedThing, fixLogin], query: "fix" });
    expect(fixRows.map((row) => row.id)).toEqual(["fix-login", "prefixed-thing"]);
    expect(fixRows[1]?.matchedAgent?.title).toBe("Fix");
  });

  it("opens the matched agent's tab, and the workspace otherwise", () => {
    const opened: string[] = [];
    const row = workspace({
      id: "w",
      title: "Onboarding flow",
      agents: [agent("agent-receipts", "Add receipt emails")],
      opened,
    });
    const rank = createWorkspaceRanker();
    rank({ workspaces: [row], query: "receipt" })[0].run();
    rank({ workspaces: [row], query: "onboarding" })[0].run();
    expect(opened).toEqual(["agent-receipts", "workspace"]);
  });

  it("returns the same row object across keystrokes while the matched agent holds", () => {
    const row = workspace({
      id: "w",
      title: "Onboarding flow",
      agents: [agent("agent-receipts", "Add receipt emails")],
    });
    const rank = createWorkspaceRanker();
    expect(rank({ workspaces: [row], query: "rece" })[0]).toBe(
      rank({ workspaces: [row], query: "receipt" })[0],
    );
    expect(rank({ workspaces: [row], query: "onboard" })[0]).toBe(row);
  });

  it("hands back its last ranking of a list for the same query, and ranks again when either changes", () => {
    const rows = [
      workspace({ id: "older", title: "Billing", activityAt: new Date("2026-10-01T00:00:00Z") }),
      workspace({ id: "newer", title: "Billing", activityAt: new Date("2026-10-02T00:00:00Z") }),
    ];
    const rank = createWorkspaceRanker();
    const first = rank({ workspaces: rows, query: "bill" });
    expect(rank({ workspaces: rows, query: "bill" })).toBe(first);

    const second = rank({ workspaces: rows, query: "billi" });
    expect(second).not.toBe(first);
    expect(second.map((row) => row.id)).toEqual(["newer", "older"]);

    const arrived = [...rows, workspace({ id: "late", title: "Billing" })];
    expect(rank({ workspaces: arrived, query: "billi" }).map((row) => row.id)).toEqual([
      "newer",
      "older",
      "late",
    ]);
  });

  describe("device visit order", () => {
    const old = workspace({ id: "old", title: "Billing old", activityAt: new Date("2026-01-01") });
    const mid = workspace({ id: "mid", title: "Billing mid", activityAt: new Date("2026-06-01") });
    const fresh = workspace({
      id: "fresh",
      title: "Billing new",
      activityAt: new Date("2026-10-01"),
    });
    const rows = [fresh, mid, old];

    it("lists visited workspaces first, most recently visited first, without a query", () => {
      expect(ids(rows, "", ["old", "mid"])).toEqual(["old", "mid", "fresh"]);
    });

    it("keeps status recency for workspaces outside the visit history", () => {
      expect(ids(rows, "", [])).toEqual(["fresh", "mid", "old"]);
      expect(ids(rows, "", ["mid"])).toEqual(["mid", "fresh", "old"]);
    });

    it("ignores visit entries for workspaces that are not listed", () => {
      expect(ids(rows, "", ["gone", "old"])).toEqual(["old", "fresh", "mid"]);
    });

    it("breaks ties within a match class by visit order, then status recency", () => {
      expect(ids(rows, "billing", ["old", "mid"])).toEqual(["old", "mid", "fresh"]);
      expect(ids(rows, "billing", ["mid"])).toEqual(["mid", "fresh", "old"]);
    });

    it("never lets a visit outrank a better match class", () => {
      const prefix = workspace({
        id: "prefix",
        title: "Billing",
        activityAt: new Date("2026-01-01"),
      });
      const inside = workspace({
        id: "inside",
        title: "Rebilling",
        activityAt: new Date("2026-10-01"),
      });
      expect(ids([inside, prefix], "billing", ["inside", "prefix"])).toEqual(["prefix", "inside"]);
    });

    it("never lets a visit outrank an exact change-request hit", () => {
      const pr = workspace({ id: "pr", title: "Unrelated", changeRequestNumber: 42 });
      const text = workspace({ id: "text", title: "Migration 42" });
      expect(ids([text, pr], "42", ["text"])).toEqual(["pr", "text"]);
    });

    it("never lets a visit outrank a workspace's own match over an agent match", () => {
      const own = workspace({ id: "own", title: "Receipts" });
      const viaAgent = workspace({
        id: "via-agent",
        title: "Onboarding",
        agents: [agent("agent-receipts", "Receipts")],
      });
      expect(ids([viaAgent, own], "receipts", ["via-agent", "own"])).toEqual(["own", "via-agent"]);
    });

    it("ranks again when the visit order changes for the same list and query", () => {
      const rank = createWorkspaceRanker();
      expect(rowIds(rank({ workspaces: rows, query: "", visitOrder: visits(["old"]) }))).toEqual([
        "old",
        "fresh",
        "mid",
      ]);
      expect(rowIds(rank({ workspaces: rows, query: "", visitOrder: visits(["mid"]) }))).toEqual([
        "mid",
        "fresh",
        "old",
      ]);
    });
  });
});

describe("workspace and agent typo fallback", () => {
  it("finds insertions, deletions, substitutions, and adjacent swaps", () => {
    for (const query of ["paymments", "payents", "paymints", "paymetns", "ledger paymetns"]) {
      expect(createNameTypoMatcher(query)?.("Payments ledger"), query).toBe(true);
    }
  });

  it("does not expand short terms, paths, refs, or names more than one edit away", () => {
    for (const query of [
      "cta",
      "34",
      "/tmp/paymetns",
      "feature/paymetns",
      "#1234",
      "paxmetns",
      "ledgar paymetns",
    ]) {
      expect(createNameTypoMatcher(query)?.("Payments ledger") ?? false, query).toBe(false);
    }
  });

  it("opens the matched agent and leaves branch and host subtitles strict", () => {
    const opened: string[] = [];
    const row = workspace({
      id: "billing",
      subtitle: "Payments host · feature/payments",
      agents: [agent("target", "Receipt reconciliation")],
      opened,
    });
    const rank = createWorkspaceRanker();
    const [match] = rank.typos([row], new Set(), createNameTypoMatcher("recepit")!);
    expect(match.matchedAgent?.id).toBe("target");
    match.run();
    expect(opened).toEqual(["target"]);
    expect(rank.typos([row], new Set(), createNameTypoMatcher("paymetns")!)).toEqual([]);
  });
});
