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
  untitledAgents?: readonly CommandCenterWorkspaceAgent[];
  opened?: string[];
}): CommandCenterWorkspaceResult {
  return {
    kind: "workspace",
    serverId: "server",
    workspaceId: "workspace",
    id: input.id,
    title: input.title ?? input.id,
    subtitle: input.subtitle ?? "",
    project: { viewKey: "project", name: "project", iconDataUri: null },
    changeRequestNumber: input.changeRequestNumber ?? null,
    activityAt: input.activityAt ?? null,
    agents: input.agents ?? [],
    untitledAgents: input.untitledAgents ?? [],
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

function ids(rows: readonly CommandCenterWorkspaceResult[], query: string): string[] {
  return createWorkspaceRanker()(rows, query).map((row) => row.id);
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
    const [ranked] = createWorkspaceRanker()([row], "receipt");
    expect(ranked.id).toBe("onboarding");
    expect(ranked.matchedAgent).toEqual(receipts);
  });

  it("names no agent when the workspace's own text matched", () => {
    const row = workspace({
      id: "payments",
      title: "Payments refactor",
      agents: [agent("agent-payments", "Payments retries")],
    });
    const [ranked] = createWorkspaceRanker()([row], "payments");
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
    const [ranked] = createWorkspaceRanker()([row], "receipts");
    expect(ranked.matchedAgent?.id).toBe("exact");
  });

  it("matches a query split between the workspace's text and an agent's title", () => {
    const login = agent("agent-login", "Fix login retries");
    const row = workspace({ id: "payments", title: "payments", agents: [login] });
    const [ranked] = createWorkspaceRanker()([row], "payments login");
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
    const [ranked] = createWorkspaceRanker()([row], "login");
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
      const [ranked] = rank([row], query);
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
      expect(rank([row], query)[0]?.matchedAgent).toBeNull();
    }
  });

  it("names no agent whose one-word title matches better than the workspace's whole word", () => {
    const row = workspace({
      id: "review-queue",
      title: "Review queue",
      agents: [agent("agent-review", "Review")],
    });
    expect(createWorkspaceRanker()([row], "review")[0]?.matchedAgent).toBeNull();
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
    const authRows = rank([oauthRefactor, authService], "auth");
    expect(authRows.map((row) => row.id)).toEqual(["auth-service", "oauth-refactor"]);
    // The row that matched through its agent says so.
    expect(authRows[1]?.matchedAgent?.title).toBe("Auth flow fix");

    const fixLogin = workspace({ id: "fix-login", activityAt: new Date("2026-10-17T00:00:00Z") });
    const prefixedThing = workspace({
      id: "prefixed-thing",
      activityAt: new Date("2026-10-01T00:00:00Z"),
      agents: [agent("agent-fix", "Fix")],
    });
    const fixRows = rank([prefixedThing, fixLogin], "fix");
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
    rank([row], "receipt")[0].run();
    rank([row], "onboarding")[0].run();
    expect(opened).toEqual(["agent-receipts", "workspace"]);
  });

  it("returns the same row object across keystrokes while the matched agent holds", () => {
    const row = workspace({
      id: "w",
      title: "Onboarding flow",
      agents: [agent("agent-receipts", "Add receipt emails")],
    });
    const rank = createWorkspaceRanker();
    expect(rank([row], "rece")[0]).toBe(rank([row], "receipt")[0]);
    expect(rank([row], "onboard")[0]).toBe(row);
  });

  it("keeps rows the host already matched when asked to, without an agent line", () => {
    const row = workspace({ id: "archived", title: "Billing cleanup" });
    const rank = createWorkspaceRanker();
    expect(rank([row], "billign")).toEqual([]);
    expect(rank([row], "billign", { keepUnmatched: true })).toEqual([row]);
  });

  it("hands back its last ranking of a list for the same query, and ranks again when either changes", () => {
    const rows = [
      workspace({ id: "older", title: "Billing", activityAt: new Date("2026-10-01T00:00:00Z") }),
      workspace({ id: "newer", title: "Billing", activityAt: new Date("2026-10-02T00:00:00Z") }),
    ];
    const rank = createWorkspaceRanker();
    const first = rank(rows, "bill");
    expect(rank(rows, "bill")).toBe(first);
    expect(rank(rows, "bill", { keepUnmatched: true })).not.toBe(first);

    const second = rank(rows, "billi");
    expect(second).not.toBe(first);
    expect(second.map((row) => row.id)).toEqual(["newer", "older"]);

    const arrived = [...rows, workspace({ id: "late", title: "Billing" })];
    expect(rank(arrived, "billi").map((row) => row.id)).toEqual(["newer", "older", "late"]);
  });
});

describe("agent ID search", () => {
  const AGENT_ID = "54b15a51-1111-4222-8333-444455556666";
  const rank = (rows: readonly CommandCenterWorkspaceResult[], query: string) =>
    createWorkspaceRanker()(rows, query);

  function withAgent(id: string, agentId = AGENT_ID, title = "Some work") {
    return workspace({ id, title: "Unrelated", agents: [agent(agentId, title)] });
  }

  it("matches the start of an ID from 4 characters, case-insensitively", () => {
    const hit = withAgent("hit");
    const other = withAgent("other", "99999999-1111-4222-8333-444455556666");
    for (const query of ["54b1", "54B15A51", " 54b15a51-1111 ", AGENT_ID]) {
      expect(rank([other, hit], query).map((row) => row.id)).toEqual(["hit"]);
    }
  });

  it("does not match a prefix shorter than 4 characters", () => {
    expect(rank([withAgent("hit")], "54b")).toEqual([]);
  });

  it("matches inside an ID from 6 characters, not 5", () => {
    const hit = withAgent("hit");
    expect(rank([hit], "5a51-1").map((row) => row.id)).toEqual(["hit"]);
    expect(rank([hit], "15a51-").map((row) => row.id)).toEqual(["hit"]);
    expect(rank([hit], "15a51")).toEqual([]);
    expect(rank([hit], "5a51")).toEqual([]);
  });

  it("leaves a query with non-hex characters to ordinary text matching", () => {
    expect(rank([withAgent("hit")], "54b1x")).toEqual([]);
    const titled = workspace({ id: "t", title: "Zebra crossing" });
    expect(rank([titled], "zebra").map((row) => row.id)).toEqual(["t"]);
  });

  it("finds an untitled agent and shows it by its ID", () => {
    const opened: string[] = [];
    const untitled = workspace({
      id: "untitled",
      title: "Unrelated",
      untitledAgents: [{ id: AGENT_ID, title: AGENT_ID, provider: "mock" }],
      opened,
    });
    const [row] = rank([untitled], "54b15a51");
    expect(row.matchedAgent?.id).toBe(AGENT_ID);
    expect(row.matchedAgent?.title).toBe(AGENT_ID);
    row.run();
    expect(opened).toEqual([AGENT_ID]);
  });

  it("names the matched agent and opens it", () => {
    const opened: string[] = [];
    const hit = workspace({
      id: "hit",
      title: "Unrelated",
      agents: [agent("11111111-0000-4000-8000-000000000000", "First"), agent(AGENT_ID, "Second")],
      opened,
    });
    const [row] = rank([hit], "54b1");
    expect(row.matchedAgent?.id).toBe(AGENT_ID);
    row.run();
    expect(opened).toEqual([AGENT_ID]);
  });

  it("ranks ID hits ahead of text matches, prefix hits ahead of substring hits", () => {
    const text = workspace({ id: "text", title: "54b15a51 notes" });
    const substring = withAgent("substring", "aaaaaaaa-54b15a51-0000-0000-000000000000");
    const prefix = withAgent("prefix");
    expect(rank([text, substring, prefix], "54b15a51").map((row) => row.id)).toEqual([
      "prefix",
      "substring",
      "text",
    ]);
  });

  it("still ranks a change-request hit ahead of an ID hit", () => {
    const changeRequest = workspace({ id: "pr", title: "Other", changeRequestNumber: 5432 });
    const idHit = withAgent("id", "5432abcd-1111-4222-8333-444455556666");
    expect(rank([idHit, changeRequest], "5432").map((row) => row.id)).toEqual(["pr", "id"]);
  });

  it("keeps workspace-level targeting when a numeric query hits the workspace's own change request and an agent ID", () => {
    const opened: string[] = [];
    const both = workspace({
      id: "pr-and-agent",
      title: "Payments refactor",
      changeRequestNumber: 5432,
      agents: [agent("5432abcd-1111-4222-8333-444455556666", "Some work")],
      opened,
    });
    const [row] = rank([both], "5432");
    expect(row?.id).toBe("pr-and-agent");
    expect(row?.matchedAgent).toBeNull();
    row?.run();
    expect(opened).toEqual(["workspace"]);
  });
});
