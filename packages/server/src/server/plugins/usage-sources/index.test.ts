import { expect, test, vi } from "vitest";
import type { UsageReportEntry } from "@getpaseo/protocol/messages";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { UsageScope } from "@getpaseo/plugin/server/usage";
import type { HostUsageProvider, ProviderUsageEnvironment } from "../../agent/agent-sdk-types.js";
import { UsageSourceRegistry } from "./index.js";
import { selectProviderUsageEnv } from "./provider-env.js";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  discover as discoverClaude,
  fetchUsage as fetchClaudeUsage,
} from "../../../../../../plugins/claude-usage-source/server/usage.js";
import { inputSchema as claudeInputSchema } from "../../../../../../plugins/claude-usage-source/shared/input.js";
import {
  discover as discoverCursor,
  discoverSession as discoverCursorSession,
  fetchUsage as fetchCursorUsage,
} from "../../../../../../plugins/cursor-usage-source/server/usage.js";
import { inputSchema as cursorInputSchema } from "../../../../../../plugins/cursor-usage-source/shared/input.js";

test("target usage returns pending within its budget and warms the cache", async () => {
  let finish!: (value: unknown) => void;
  let fetches = 0;
  const registry = new UsageSourceRegistry();
  registry.register({
    id: "test",
    label: "Test",
    discover: async () => [{ key: "account", input: {} }],
    fetch: () => {
      fetches++;
      return new Promise((resolve) => {
        finish = resolve;
      });
    },
  });
  const scope = { kind: "session", provider: "test", env: {} } as const;
  const first = await registry.resolveTargetReports([scope], { maxWaitMs: 10 });
  expect(first[0]?.[0]).toMatchObject({ id: "test:account", status: "pending" });
  finish({ status: "available", windows: [] });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const second = await registry.resolveTargetReports([scope], { maxWaitMs: 10 });
  expect(second[0]?.[0]).toMatchObject({
    id: "test:account",
    entry: { report: { status: "available" } },
  });
  expect(fetches).toBe(1);
});

test("switching a shared Claude home replaces the account without borrowing its usage", async () => {
  const root = await mkdtemp(join(tmpdir(), "claude-accounts-"));
  try {
    const defaultHome = join(root, "default");
    const otherHome = join(root, "other");
    await Promise.all([mkdir(defaultHome), mkdir(otherHome)]);
    const login = (home: string, token: string) =>
      writeFile(
        join(home, ".credentials.json"),
        JSON.stringify({ claudeAiOauth: { accessToken: token } }),
      );
    await login(defaultHome, "old");

    const sessions = new Map([
      [
        "default",
        {
          sessionKey: "first",
          provider: "claude",
          env: { HOME: root, CLAUDE_CONFIG_DIR: defaultHome },
        },
      ],
    ]);
    const registry = new UsageSourceRegistry(Date.now, 300_000, undefined, {
      hasAgent: (id) => sessions.has(id),
      usageSession: (id) => sessions.get(id) ?? null,
    });
    const usageTokens: string[] = [];
    const fetchApi: typeof fetch = async (url, init) => {
      const token = new Headers(init?.headers).get("Authorization")?.split(" ")[1];
      if (!token) throw new Error("Missing fixture token");
      const account = token === "rotated" ? "old" : token;
      if (String(url).endsWith("/profile")) {
        return Response.json({
          account: { uuid: account, email: account + "@example.com" },
          organization: { uuid: "org" },
        });
      }
      usageTokens.push(token);
      return Response.json({ five_hour: { utilization: account === "old" ? 100 : 17 } });
    };
    registry.register({
      id: "claude",
      label: "Claude",
      discover: (scope) =>
        discoverClaude(
          scope,
          {
            home: root,
            env: { CLAUDE_CONFIG_DIR: defaultHome },
            platform: "linux",
          },
          fetchApi,
        ),
      fetch: (input) => fetchClaudeUsage(claudeInputSchema.parse(input), fetchApi),
    });
    const usage = (reports: Awaited<ReturnType<typeof registry.listReports>>) =>
      Object.fromEntries(
        reports.map((entry) => [entry.account.label, entry.report.windows?.[0]?.usedPct]),
      );

    expect(usage(await registry.listReports({ agentId: "default" }))).toEqual({
      "old@example.com": 100,
    });
    await login(defaultHome, "rotated");
    expect(
      usage(await registry.listReports({ reportIds: ["claude:old.org"], forceRefresh: true })),
    ).toEqual({ "old@example.com": 100 });
    expect(usageTokens).toContain("rotated");
    await login(defaultHome, "new");
    usageTokens.length = 0;
    const [stale] = await registry.listReports({
      reportIds: ["claude:old.org"],
      forceRefresh: true,
    });
    expect.soft(stale?.report).toEqual({
      status: "error",
      error: "This Claude login now belongs to a different account. Refresh the usage list.",
    });
    expect.soft(stale?.lastSuccessful?.report.windows[0]?.usedPct).toBe(100);
    expect.soft(usageTokens).toEqual([]);

    const host = await registry.listReports({ forceRefresh: true });
    expect.soft(usage(host)).toEqual({ "new@example.com": 17 });
    expect
      .soft(usage(await registry.listReports({ agentId: "default" })))
      .toEqual({ "new@example.com": 17 });

    await login(otherHome, "old");
    sessions.set("other", {
      sessionKey: "second",
      provider: "claude",
      env: { HOME: root, CLAUDE_CONFIG_DIR: otherHome },
    });
    await registry.listReports({ agentId: "other" });
    expect(usage(await registry.listReports({ forceRefresh: true }))).toEqual({
      "new@example.com": 17,
      "old@example.com": 100,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("#7142: host usage retains distinct Cursor accounts after their individual details are read", async () => {
  const root = await mkdtemp(join(tmpdir(), "cursor-accounts-"));
  try {
    const sessions = new Map<
      string,
      { provider: string; sessionKey: string; env: Record<string, string> }
    >();
    const spends = new Map<string, number>();
    for (const [agentId, account, spend] of [
      ["a", "user-a", 100],
      ["b", "user-b", 200],
      ["a-copy", "user-a", 100],
    ] as const) {
      const configHome = join(root, agentId);
      const token = `e30.${Buffer.from(JSON.stringify({ sub: account, nonce: agentId })).toString("base64url")}.signature`;
      await mkdir(join(configHome, "cursor"), { recursive: true });
      await writeFile(
        join(configHome, "cursor", "auth.json"),
        JSON.stringify({ accessToken: token }),
      );
      spends.set(`Bearer ${token}`, spend);
      sessions.set(agentId, {
        provider: "cursor",
        sessionKey: agentId,
        env: { XDG_CONFIG_HOME: configHome },
      });
    }
    const registry = new UsageSourceRegistry(Date.now, 300_000, undefined, {
      hasAgent: (id) => sessions.has(id),
      usageSession: (id) => sessions.get(id) ?? null,
    });
    const fetchApi: typeof fetch = async (_url, init) => {
      const authorization = new Headers(init?.headers).get("Authorization") ?? "";
      const spend = spends.get(authorization);
      if (spend === undefined) throw new Error("Unexpected fixture login");
      return new Response(JSON.stringify({ planUsage: { totalSpend: spend, limit: 1000 } }));
    };
    registry.register({
      id: "cursor",
      label: "Cursor",
      discover: (scope) =>
        scope.kind === "session" ? discoverCursorSession(scope, "linux") : Promise.resolve([]),
      fetch: (input) => fetchCursorUsage(cursorInputSchema.parse(input), fetchApi),
    });
    const spent = (reports: Awaited<ReturnType<typeof registry.listReports>>) =>
      reports.map((entry) => {
        if (entry.report.status !== "available")
          throw new Error("Expected available fixture usage");
        return entry.report.balances?.[0]?.used;
      });
    expect(spent(await registry.listReports({ agentId: "a" }))).toEqual([1]);
    expect(spent(await registry.listReports({ agentId: "b" }))).toEqual([2]);
    expect(spent(await registry.listReports({ agentId: "a-copy" }))).toEqual([1]);
    expect(spent(await registry.listReports())).toEqual([1, 2]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function source(input: {
  id: string;
  providers?: readonly string[];
  discover?: () => Promise<
    Array<{ key: string; label?: string; harness?: string; provider?: string; input: unknown }>
  >;
  fetch?: (value: unknown) => Promise<unknown>;
}) {
  return {
    id: input.id,
    label: input.id,
    ...(input.providers ? { providers: input.providers } : {}),
    discover: input.discover ?? (async () => []),
    fetch: input.fetch ?? (async () => ({ status: "available", windows: [] })),
  };
}

test("discovery preserves account IDs and updates input after token rotation", async () => {
  const registry = new UsageSourceRegistry();
  let token = "old";
  registry.register(
    source({
      id: "codex",
      discover: async () => [{ key: "work", input: { token } }],
      fetch: async (input) => ({
        status: "available",
        windows: [{ id: "token", label: (input as { token: string }).token }],
      }),
    }),
  );
  const first = await registry.listReports();
  expect(first.map((entry) => entry.id)).toEqual(["codex:work"]);
  expect(first[0]?.report.windows[0]?.label).toBe("old");
  token = "new";
  const refreshed = await registry.listReports({ forceRefresh: true });
  expect(refreshed.map((entry) => entry.id)).toEqual(["codex:work"]);
  expect(refreshed[0]?.report.windows[0]?.label).toBe("new");
});

test("coalesces per account, caches errors, and refreshes only requested IDs", async () => {
  let now = 0;
  const counts = new Map<string, number>();
  const registry = new UsageSourceRegistry(() => now);
  registry.register(
    source({
      id: "source",
      discover: async () => ["a", "b"].map((account) => ({ key: account, input: { account } })),
      fetch: async (input) => {
        const account = (input as { account: string }).account;
        counts.set(account, (counts.get(account) ?? 0) + 1);
        if (account === "b") throw new Error("failed");
        return { status: "available", windows: [] };
      },
    }),
  );
  const first = await registry.listReports();
  expect(first.map((entry) => entry.id)).toEqual(["source:a", "source:b"]);
  expect(first[1]?.report.status).toBe("error");
  expect(await registry.listReports()).toEqual(first);
  expect(counts.get("a")).toBe(1);
  expect(counts.get("b")).toBe(1);
  now = 1000;
  const refreshed = await registry.listReports({
    reportIds: ["source:a", "missing:id"],
    forceRefresh: true,
  });
  expect(refreshed.map((entry) => entry.id)).toEqual(["source:a"]);
  expect(refreshed[0]?.fetchedAt).not.toBe(first[0]?.fetchedAt);
  expect(counts.get("a")).toBe(2);
  expect(counts.get("b")).toBe(1);
  now = 301_001;
  await registry.listReports({ reportIds: ["source:a"] });
  expect(counts.get("a")).toBe(3);
});

test("legacy listing uses oldest fetchedAt", async () => {
  let now = 1000;
  const registry = new UsageSourceRegistry(() => now);
  registry.register(
    source({
      id: "source",
      discover: async () => ["a", "b"].map((account) => ({ key: account, input: { account } })),
    }),
  );
  await registry.listReports();
  now = 2000;
  await registry.listReports({ reportIds: ["source:b"], forceRefresh: true });
  expect((await registry.listLegacyUsage()).fetchedAt).toBe(new Date(1000).toISOString());
});

test("concurrent requests for the same ID share one vendor fetch", async () => {
  let finish!: (report: unknown) => void;
  const response = new Promise<unknown>((resolve) => {
    finish = resolve;
  });
  let fetches = 0;
  const registry = new UsageSourceRegistry();
  registry.register(
    source({
      id: "coalesced",
      discover: async () => [{ key: "one", input: {} }],
      fetch: async () => {
        fetches++;
        return response;
      },
    }),
  );
  const first = registry.listReports();
  const second = registry.listReports();
  finish({ status: "available", windows: [] });
  const [one, two] = await Promise.all([first, second]);
  expect(one[0]).toEqual(two[0]);
  expect(fetches).toBe(1);
});

test("rediscovery removes an old account from targeted refreshes", async () => {
  let now = 0;
  const registry = new UsageSourceRegistry(() => now, 100);
  let account = "old";
  registry.register(source({ id: "source", discover: async () => [{ key: account, input: {} }] }));
  await registry.listReports();
  await registry.listReports({ reportIds: ["source:old"] });
  now = 101;
  account = "new";
  await registry.listReports();
  await registry.listReports({ reportIds: ["source:new"] });
  expect(await registry.listReports({ reportIds: ["source:old"] })).toEqual([]);
});

test("discovery failures log once while other sources still report", async () => {
  const warnings: unknown[][] = [];
  const registry = new UsageSourceRegistry(Date.now, 300_000, {
    warn: (...args: unknown[]) => {
      warnings.push(args);
    },
  });
  const err = new Error("subprocess stopped");
  registry.register(
    source({
      id: "kimi",
      discover: async () => {
        throw err;
      },
    }),
  );
  registry.register(source({ id: "healthy", discover: async () => [{ key: "one", input: {} }] }));
  const updates: string[] = [];
  const reports = await registry.listReports({ onReport: (report) => updates.push(report.id) });
  expect(reports.map((report) => report.id)).toEqual(["healthy:one"]);
  expect(updates).toEqual(["healthy:one"]);
  expect(warnings).toEqual([[{ sourceId: "kimi", err }, "Usage source discovery failed"]]);
});

test("a failed fetch is logged as well as reported", async () => {
  const warnings: unknown[][] = [];
  const registry = new UsageSourceRegistry(Date.now, 300_000, {
    warn: (...args: unknown[]) => {
      warnings.push(args);
    },
  });
  const err = new Error("Rate limited by Claude. Try again in 38m.");
  registry.register(
    source({
      id: "claude",
      discover: async () => [{ key: "work", input: {} }],
      fetch: async () => {
        throw err;
      },
    }),
  );
  const [report] = await registry.listReports();
  expect(report?.report).toEqual({ status: "error", error: err.message });
  expect(warnings).toEqual([[{ sourceId: "claude", err }, "Usage fetch failed"]]);
});

test("legacy listing distinguishes labeled accounts and preserves unlabeled names", async () => {
  const registry = new UsageSourceRegistry(() => 1000);
  registry.register(
    source({
      id: "claude",
      discover: async () =>
        ["work", "personal", "default"].map((key) => ({
          key,
          label: key === "default" ? undefined : key,
          input: {},
        })),
    }),
  );
  expect(
    (await registry.listLegacyUsage()).providers.map((provider) => provider.displayName),
  ).toEqual(["claude (work)", "claude (personal)", "claude"]);
});

test("duplicate logins prefer discovery order across unavailable, error and thrown fetches", async () => {
  for (const failure of ["unavailable", "error", "throw"]) {
    const registry = new UsageSourceRegistry();
    const calls: number[] = [];
    registry.register(
      source({
        id: "codex",
        discover: async () => [0, 1, 2].map((input) => ({ key: "same", input })),
        fetch: async (input) => {
          calls.push(Number(input));
          if (input === 0) {
            if (failure === "throw") throw new Error("revoked");
            return failure === "unavailable"
              ? { status: failure, problem: { kind: "rejected", status: 401 } }
              : { status: failure, error: "revoked" };
          }
          return {
            status: "available",
            windows: [{ id: "session", label: "Session", usedPct: 42 }],
          };
        },
      }),
    );
    const reports = await registry.listReports();
    expect(reports).toHaveLength(1);
    expect(reports[0]?.report.status).toBe("available");
    expect(calls).toEqual([0, 1, 2]);
  }
});

test("targeted refresh re-reads the login without discovering again", async () => {
  let discoveries = 0;
  let value = "old";
  const registry = new UsageSourceRegistry();
  registry.register(
    source({
      id: "source",
      discover: async () => {
        discoveries++;
        return [{ key: "original", input: {} }];
      },
      fetch: async () => ({ status: "available", windows: [{ id: "session", label: value }] }),
    }),
  );
  await registry.listReports();
  value = "new";
  const reports = await registry.listReports({
    reportIds: ["source:original"],
    forceRefresh: true,
  });
  expect(reports[0]?.report).toEqual({
    status: "available",
    windows: [{ id: "session", label: "new" }],
  });
  expect(discoveries).toBe(1);
});

test("a thrown fetch is an error card", async () => {
  const registry = new UsageSourceRegistry();
  registry.register(
    source({
      id: "source",
      discover: async () => [{ key: "one", input: {} }],
      fetch: async () => {
        throw new Error("Store deleted");
      },
    }),
  );
  expect((await registry.listReports())[0]?.report).toEqual({
    status: "error",
    error: "Store deleted",
  });
});

test("an unavailable login falls back to the next available login", async () => {
  const calls: unknown[] = [];
  const registry = new UsageSourceRegistry();
  registry.register(
    source({
      id: "source",
      discover: async () => [1, 2].map((input) => ({ key: "same", input })),
      fetch: async (input) => {
        calls.push(input);
        return input === 1
          ? {
              status: "unavailable",
              problem: { kind: "expired", expiresAt: "1970-01-01T00:00:00.000Z" },
            }
          : { status: "available", windows: [] };
      },
    }),
  );
  expect(
    (await registry.listReports()).map((entry) => ({ id: entry.id, report: entry.report })),
  ).toEqual([{ id: "source:same", report: { status: "available", windows: [] } }]);
  expect(calls).toEqual([1, 2]);
});

test("failed fallbacks preserve the final problem", async () => {
  const registry = new UsageSourceRegistry();
  registry.register(
    source({
      id: "source",
      discover: async () => [1, 2].map((input) => ({ key: "same", input })),
      fetch: async (input) => ({
        status: "unavailable",
        problem: { kind: "rejected", status: input === 1 ? 401 : 403 },
      }),
    }),
  );
  expect((await registry.listReports())[0]?.report).toEqual({
    status: "unavailable",
    problem: { kind: "rejected", status: 403 },
  });
});

test("session discovery rechecks logins, reuses cached usage, and includes live agent reports globally", async () => {
  const sessions = new Map([
    ["one", { provider: "claude", env: { HOME: "/one" }, sessionKey: "launch-1" }],
    ["two", { provider: "claude", env: { HOME: "/two" }, sessionKey: "launch-2" }],
  ]);
  const existing = new Set(["one", "two", "closed"]);
  const discoveries: string[] = [];
  let fetches = 0;
  const registry = new UsageSourceRegistry(Date.now, 300_000, undefined, {
    hasAgent: (id) => existing.has(id),
    usageSession: (id) => sessions.get(id) ?? null,
  });
  registry.register({
    id: "claude",
    label: "Claude",
    discover: async (scope) => {
      discoveries.push(scope.kind === "global" ? "global" : scope.env.HOME);
      if (scope.kind === "global") return [{ key: "default", input: "default" }];
      return [{ key: scope.env.HOME === "/new" ? "new" : "same", input: scope.env.HOME }];
    },
    fetch: async () => {
      fetches++;
      return { status: "available", windows: [] };
    },
  });
  expect(await registry.listReports({ agentId: "closed" })).toEqual([]);
  expect((await registry.listReports({ agentId: "one" })).map((r) => r.id)).toEqual([
    "claude:same",
  ]);
  await registry.listReports({ agentId: "one" });
  await registry.listReports({ agentId: "two" });
  expect(discoveries).toEqual(["/one", "/one", "/two"]);
  expect(fetches).toBe(2);
  expect((await registry.listReports()).map((r) => r.id)).toEqual([
    "claude:default",
    "claude:same",
  ]);
  sessions.set("one", { provider: "claude", env: { HOME: "/new" }, sessionKey: "launch-3" });
  expect((await registry.listReports({ agentId: "one" })).map((r) => r.id)).toEqual(["claude:new"]);
  existing.delete("two");
  sessions.delete("two");
  expect((await registry.listReports()).map((r) => r.id)).toEqual(["claude:default", "claude:new"]);
  await expect(registry.listReports({ agentId: "missing" })).rejects.toThrow("Unknown agent");
  await expect(registry.listReports({ agentId: "one", reportIds: [] })).rejects.toThrow("agentId");
});

test("reports arrive independently and a hung fetch settles as an error before completion", async () => {
  const registry = new UsageSourceRegistry(Date.now, 300_000, undefined, undefined, 25);
  let finishSlow!: (value: unknown) => void;
  const slow = new Promise<unknown>((resolve) => {
    finishSlow = resolve;
  });
  const reports: string[] = [];
  let firstReport!: () => void;
  const first = new Promise<void>((resolve) => {
    firstReport = resolve;
  });
  for (const id of ["slow", "fast", "also-fast"]) {
    registry.register(
      source({
        id,
        discover: async () => [{ key: "account", input: {} }],
        fetch: async () => (id === "slow" ? slow : { status: "available", windows: [] }),
      }),
    );
  }
  let complete = false;
  const request = registry
    .listReports({
      onReport: (entry) => {
        reports.push(entry.id);
        firstReport();
      },
    })
    .then((entries) => {
      complete = true;
      return entries;
    });
  await first;
  expect(reports).toEqual(["fast:account", "also-fast:account"]);
  expect(complete).toBe(false);
  const entries = await request;
  expect(reports).toEqual(["fast:account", "also-fast:account", "slow:account"]);
  expect(entries[0]?.report).toEqual({ status: "error", error: "Usage fetch timed out" });
  finishSlow({ status: "available", windows: [] });
  expect((await registry.listReports({ reportIds: ["slow:account"] }))[0]?.report).toEqual(
    entries[0]?.report,
  );
});

test("#6155: agent reports use only their session login despite host and sibling discoveries", async () => {
  const sessions = new Map([
    ["codex-agent", { provider: "codex", env: {}, sessionKey: "codex-launch" }],
    ["opencode-agent", { provider: "opencode", env: {}, sessionKey: "opencode-launch" }],
  ]);
  const registry = new UsageSourceRegistry(Date.now, 300_000, undefined, {
    hasAgent: (id) => sessions.has(id),
    usageSession: (id) => sessions.get(id) ?? null,
  });
  const codexError = { status: "error", error: "Codex usage API returned 500" };
  const expired = {
    status: "unavailable",
    problem: { kind: "expired", expiresAt: "2026-07-07T00:00:00.000Z", refreshedBy: "opencode" },
  };
  registry.register({
    id: "codex",
    label: "Codex",
    discover: async (scope) =>
      (scope.kind === "global" ? ["codex", "opencode"] : [scope.provider]).map((harness) => ({
        key: "same",
        harness,
        input: { harness },
      })),
    fetch: async (input) =>
      (input as { harness: string }).harness === "codex" ? codexError : expired,
  });
  await registry.listReports();
  await registry.listReports({ agentId: "opencode-agent" });
  expect((await registry.listReports({ agentId: "codex-agent" }))[0]?.report).toEqual(codexError);
});

test("all failed host logins retain each source-supplied harness and remedy", async () => {
  const registry = new UsageSourceRegistry();
  const failures = [
    { status: "error", error: "Codex usage API returned 500" },
    {
      status: "unavailable",
      problem: { kind: "expired", expiresAt: "2026-07-07T00:00:00.000Z", refreshedBy: "opencode" },
    },
    { status: "unavailable", problem: { kind: "rejected", status: 401, refreshedBy: "pi" } },
    { status: "unavailable", problem: { kind: "rejected", status: 403, refreshedBy: "omp" } },
  ];
  const harnesses = ["Codex", "OpenCode", "Pi", "OMP"];
  registry.register(
    source({
      id: "codex",
      discover: async () => harnesses.map((harness, input) => ({ key: "same", harness, input })),
      fetch: async (input) => failures[Number(input)],
    }),
  );
  const [entry] = await registry.listReports();
  expect(entry?.loginErrors).toEqual(
    harnesses.map((harness, index) => ({ harness, report: failures[index] })),
  );
});

test("a working agent login never uses another harness's failure or host fallback cache", async () => {
  const sessions = new Map([
    ["working", { provider: "codex", env: {}, sessionKey: "one" }],
    ["broken", { provider: "opencode", env: {}, sessionKey: "two" }],
  ]);
  const registry = new UsageSourceRegistry(Date.now, 300_000, undefined, {
    hasAgent: (id) => sessions.has(id),
    usageSession: (id) => sessions.get(id) ?? null,
  });
  const available = {
    status: "available",
    windows: [{ id: "weekly", label: "Weekly", usedPct: 31 }],
  };
  const error = { status: "error", error: "OpenCode login rejected. Run opencode to refresh it." };
  registry.register({
    id: "codex",
    label: "Codex",
    discover: async (scope) =>
      (scope.kind === "global" ? ["opencode", "codex"] : [scope.provider]).map((harness) => ({
        key: "same",
        harness,
        input: harness,
      })),
    fetch: async (input) => (input === "codex" ? available : error),
  });
  const [host] = await registry.listReports();
  expect(host?.report).toEqual(available);
  expect(host?.loginErrors).toBeUndefined();
  expect((await registry.listReports({ agentId: "working" }))[0]?.report).toEqual(available);
  expect((await registry.listReports({ agentId: "broken" }))[0]?.report).toEqual(error);
  expect(
    (await registry.listReports({ agentId: "broken", forceRefresh: true }))[0]?.report,
  ).toEqual(error);
  expect(
    (await registry.listReports({ reportIds: ["codex:same"], forceRefresh: true }))[0]?.report,
  ).toEqual(available);
});

test("concurrent host and agent requests never share a different login's pending fetch", async () => {
  let finish!: (report: unknown) => void;
  const slow = new Promise<unknown>((resolve) => {
    finish = resolve;
  });
  const registry = new UsageSourceRegistry(Date.now, 300_000, undefined, {
    hasAgent: () => true,
    usageSession: () => ({ provider: "codex", env: {}, sessionKey: "launch" }),
  });
  registry.register({
    id: "codex",
    label: "Codex",
    discover: async (scope) => [{ key: "same", harness: "Codex", input: scope.kind }],
    fetch: async (input) =>
      input === "global" ? slow : { status: "error", error: "Session login failed" },
  });
  const host = registry.listReports();
  const [agent] = await registry.listReports({ agentId: "agent" });
  expect(agent?.report).toEqual({ status: "error", error: "Session login failed" });
  finish({ status: "available", windows: [] });
  expect((await host)[0]?.report.status).toBe("available");
});

test("duplicate logins across scopes appear only once in the host's errors", async () => {
  const registry = new UsageSourceRegistry(Date.now, 300_000, undefined, {
    hasAgent: () => true,
    usageSession: () => ({ provider: "codex", env: {}, sessionKey: "launch" }),
  });
  registry.register({
    id: "codex",
    label: "Codex",
    discover: async (scope) => [
      {
        key: "same",
        harness: "Codex",
        input:
          scope.kind === "global"
            ? { path: "/auth", kind: "file" }
            : { kind: "file", path: "/auth" },
      },
    ],
    fetch: async () => ({ status: "error", error: "Login failed" }),
  });
  await registry.listReports({ agentId: "agent" });
  expect((await registry.listReports())[0]?.loginErrors).toEqual([
    { harness: "Codex", report: { status: "error", error: "Login failed" } },
  ]);
});

test("a hung login records its own timeout and still tries the next login", async () => {
  const registry = new UsageSourceRegistry(Date.now, 300_000, undefined, undefined, 25);
  registry.register({
    id: "codex",
    label: "Codex",
    discover: async () => [
      { key: "same", harness: "Codex", input: 0 },
      { key: "same", harness: "OpenCode", input: 1 },
    ],
    fetch: async (input) =>
      input === 0 ? new Promise(() => {}) : { status: "error", error: "Login rejected" },
  });
  expect((await registry.listReports())[0]?.loginErrors).toEqual([
    { harness: "Codex", report: { status: "error", error: "Usage fetch timed out" } },
    { harness: "OpenCode", report: { status: "error", error: "Login rejected" } },
  ]);
});

test("retains the last successful poll across failures, cache expiry, and recovery", async () => {
  let now = 0;
  let report: unknown = {
    status: "available",
    windows: [{ id: "week", label: "Weekly", usedPct: 42 }],
  };
  const registry = new UsageSourceRegistry(() => now);
  registry.register(
    source({
      id: "quota",
      discover: async () => [{ key: "account", input: {} }],
      fetch: async () => report,
    }),
  );
  registry.register(source({ id: "other", discover: async () => [{ key: "account", input: {} }] }));
  const [success] = await registry.listReports();
  now = 360_000;
  // An unrelated write evicts the expired fetch result, but must not discard its snapshot.
  await registry.listReports({ reportIds: ["other:account"], forceRefresh: true });
  report = { status: "error", error: "Rate limited" };
  const [failure] = await registry.listReports({ reportIds: ["quota:account"] });
  expect(failure).toMatchObject({
    fetchedAt: new Date(now).toISOString(),
    report,
    lastSuccessful: { fetchedAt: success!.fetchedAt, report: success!.report },
  });
  now += 360_000;
  const [repeated] = await registry.listReports({ reportIds: ["quota:account"] });
  expect(repeated?.lastSuccessful).toEqual(failure?.lastSuccessful);
  report = { status: "unavailable", problem: { kind: "no_quota", detail: "No quota" } };
  const [unavailable] = await registry.listReports({
    reportIds: ["quota:account"],
    forceRefresh: true,
  });
  expect(unavailable?.lastSuccessful).toEqual(failure?.lastSuccessful);
  now += 1000;
  report = { status: "available", windows: [{ id: "week", label: "Weekly", usedPct: 43 }] };
  const [recovered] = await registry.listReports({
    reportIds: ["quota:account"],
    forceRefresh: true,
  });
  expect(recovered?.report).toEqual(report);
  expect(recovered?.lastSuccessful).toBeUndefined();
  expect(recovered?.fetchedAt).toBe(new Date(now).toISOString());
});

test("successful history is isolated by login set and pruned when identities retire", async () => {
  let login = "old";
  let present = true;
  let available = true;
  const registry = new UsageSourceRegistry();
  const fixture = source({
    id: "source",
    discover: async () => (present ? [{ key: "same", input: login }] : []),
    fetch: async () =>
      available ? { status: "available", windows: [] } : { status: "error", error: "failed" },
  });
  registry.register(fixture);
  await registry.listReports();
  available = false;
  login = "new";
  expect((await registry.listReports({ forceRefresh: true }))[0]?.lastSuccessful).toBeUndefined();
  login = "old";
  expect((await registry.listReports({ forceRefresh: true }))[0]?.lastSuccessful).toBeUndefined();
  available = true;
  await registry.listReports({ forceRefresh: true });
  present = false;
  expect(await registry.listReports()).toEqual([]);
  present = true;
  available = false;
  expect((await registry.listReports())[0]?.lastSuccessful).toBeUndefined();
  available = true;
  await registry.listReports({ forceRefresh: true });
  registry.unregister("source");
  registry.register(fixture);
  available = false;
  expect((await registry.listReports())[0]?.lastSuccessful).toBeUndefined();
});

test("host fallback history never supplies an agent's failed login, and removed agents lose history", async () => {
  const sessions = new Map([["agent", { provider: "codex", env: {}, sessionKey: "one" }]]);
  let available = true;
  const registry = new UsageSourceRegistry(Date.now, 300_000, undefined, {
    hasAgent: (id) => sessions.has(id),
    usageSession: (id) => sessions.get(id) ?? null,
  });
  registry.register({
    id: "source",
    label: "Source",
    discover: async (scope) =>
      (scope.kind === "global" ? ["host", "agent"] : ["agent"]).map((input) => ({
        key: "same",
        input,
      })),
    fetch: async () =>
      available ? { status: "available", windows: [] } : { status: "error", error: "failed" },
  });
  await registry.listReports();
  available = false;
  expect((await registry.listReports({ agentId: "agent" }))[0]?.lastSuccessful).toBeUndefined();
  available = true;
  const [success] = await registry.listReports({ agentId: "agent", forceRefresh: true });
  available = false;
  expect(
    (await registry.listReports({ agentId: "agent", forceRefresh: true }))[0]?.lastSuccessful
      ?.report,
  ).toEqual(success?.report);
  sessions.delete("agent");
  await registry.listReports();
  sessions.set("agent", { provider: "codex", env: {}, sessionKey: "two" });
  expect((await registry.listReports({ agentId: "agent" }))[0]?.lastSuccessful).toBeUndefined();
});

test("a timed out poll retains successful values and late completion cannot replace the failure", async () => {
  let now = 1000;
  let finish!: (value: unknown) => void;
  let slow = false;
  const registry = new UsageSourceRegistry(() => now, 300_000, undefined, undefined, 10);
  registry.register(
    source({
      id: "source",
      discover: async () => [{ key: "same", input: {} }],
      fetch: async () =>
        slow
          ? new Promise((resolve) => {
              finish = resolve;
            })
          : { status: "available", windows: [] },
    }),
  );
  const [success] = await registry.listReports();
  now = 2000;
  slow = true;
  const [failure] = await registry.listReports({ forceRefresh: true });
  expect(failure?.report).toEqual({ status: "error", error: "Usage fetch timed out" });
  expect(failure?.lastSuccessful).toEqual({
    fetchedAt: success?.fetchedAt,
    report: success?.report,
  });
  finish({ status: "available", windows: [{ id: "late", label: "Late" }] });
  expect((await registry.listReports())[0]).toEqual(failure);
});

test("attempt ordering keeps its timestamp while retained freshness records successful completion", async () => {
  let now = 1000;
  let available = true;
  const registry = new UsageSourceRegistry(() => now);
  registry.register(
    source({
      id: "source",
      discover: async () => [{ key: "same", input: {} }],
      fetch: async () => {
        if (available) now = 2000;
        return available
          ? { status: "available", windows: [] }
          : { status: "error", error: "failed" };
      },
    }),
  );
  const [success] = await registry.listReports();
  expect(success?.fetchedAt).toBe(new Date(1000).toISOString());
  expect(success?.successfulAt).toBe(new Date(2000).toISOString());
  available = false;
  now = 3000;
  const [failure] = await registry.listReports({ forceRefresh: true });
  expect(failure?.fetchedAt).toBe(new Date(3000).toISOString());
  expect(failure?.lastSuccessful?.fetchedAt).toBe(success?.successfulAt);
});

test("failed discovery preserves history until discovery confirms account removal", async () => {
  let discoveryFails = false;
  let present = true;
  let available = true;
  const registry = new UsageSourceRegistry(() => 1000, 300_000, { warn: () => {} });
  registry.register(
    source({
      id: "source",
      discover: async () => {
        if (discoveryFails) throw new Error("Login store temporarily unavailable");
        return present ? [{ key: "account", input: {} }] : [];
      },
      fetch: async () =>
        available
          ? { status: "available", windows: [{ id: "weekly", label: "Weekly", usedPct: 42 }] }
          : { status: "error", error: "Rate limited" },
    }),
  );
  const [success] = await registry.listReports();
  available = false;
  discoveryFails = true;
  const [duringDiscoveryFailure] = await registry.listReports({ forceRefresh: true });
  expect(duringDiscoveryFailure?.lastSuccessful).toEqual({
    fetchedAt: success?.successfulAt,
    report: success?.report,
  });
  discoveryFails = false;
  const [afterDiscoveryRecovery] = await registry.listReports({ forceRefresh: true });
  expect(afterDiscoveryRecovery?.lastSuccessful).toEqual(duringDiscoveryFailure?.lastSuccessful);
  expect(afterDiscoveryRecovery?.report).toEqual({ status: "error", error: "Rate limited" });
  present = false;
  expect(await registry.listReports()).toEqual([]);
  present = true;
  expect((await registry.listReports())[0]?.lastSuccessful).toBeUndefined();
});

test("uses provider activity as a defaultEnabled hint without blocking discovery", async () => {
  const activeProviders = new Set(["claude"]);
  const registry = new UsageSourceRegistry(Date.now, 300_000, undefined, {
    hasAgent: () => false,
    usageSession: () => null,
    isProviderActive: async (provider) => activeProviders.has(provider),
  });
  registry.register(
    source({
      id: "claude",
      providers: ["claude", "pi"],
      discover: async () => [
        { key: "cli", provider: "claude", input: "cli" },
        { key: "pi-only", provider: "pi", input: "pi" },
      ],
    }),
  );
  registry.register(
    source({
      id: "copilot",
      providers: ["copilot"],
      discover: async () => [{ key: "default", input: {} }],
    }),
  );
  registry.register(
    source({
      id: "openrouter",
      discover: async () => [{ key: "default", input: {} }],
    }),
  );

  const byId = (reports: Awaited<ReturnType<typeof registry.listReports>>) =>
    Object.fromEntries(reports.map((entry) => [entry.id, entry.defaultEnabled]));

  expect(byId(await registry.listReports())).toEqual({
    "claude:cli": undefined,
    "claude:pi-only": false,
    "copilot:default": false,
    "openrouter:default": undefined,
  });

  // Enabling a provider updates defaultEnabled on the next read without waiting for fetch cache expiry.
  activeProviders.add("copilot");
  expect(byId(await registry.listReports())).toEqual({
    "claude:cli": undefined,
    "claude:pi-only": false,
    "copilot:default": undefined,
    "openrouter:default": undefined,
  });
});

test("streams unrelated usage reports without waiting on a slow provider check and forwards forceRefresh", async () => {
  let resolveSlowCheck: ((active: boolean) => void) | undefined;
  const forceRefreshSeen: Array<{ provider: string; forceRefresh?: boolean }> = [];
  const registry = new UsageSourceRegistry(Date.now, 300_000, undefined, {
    hasAgent: () => false,
    usageSession: () => null,
    isProviderActive: (provider, options) => {
      forceRefreshSeen.push({ provider, forceRefresh: options?.forceRefresh });
      if (provider === "slow") {
        return new Promise<boolean>((resolve) => {
          resolveSlowCheck = resolve;
        });
      }
      return Promise.resolve(true);
    },
  });
  registry.register(
    source({
      id: "slow-source",
      providers: ["slow"],
      discover: async () => [{ key: "default", input: {} }],
    }),
  );
  registry.register(
    source({
      id: "fast-source",
      providers: ["fast"],
      discover: async () => [{ key: "default", input: {} }],
    }),
  );
  registry.register(
    source({
      id: "unhinted",
      discover: async () => [{ key: "default", input: {} }],
    }),
  );

  const streamed: string[] = [];
  let fastStreamed!: () => void;
  const bothFastStreamed = new Promise<void>((resolve) => {
    fastStreamed = resolve;
  });
  const pending = registry.listReports({
    forceRefresh: true,
    onReport: (report) => {
      streamed.push(report.id);
      if (streamed.includes("fast-source:default") && streamed.includes("unhinted:default")) {
        fastStreamed();
      }
    },
  });

  await bothFastStreamed;
  expect(streamed).not.toContain("slow-source:default");
  expect(forceRefreshSeen).toContainEqual({ provider: "slow", forceRefresh: true });
  expect(forceRefreshSeen).toContainEqual({ provider: "fast", forceRefresh: true });

  resolveSlowCheck?.(false);
  const reports = await pending;
  expect(reports.find((entry) => entry.id === "slow-source:default")?.defaultEnabled).toBe(false);
  expect(
    reports.find((entry) => entry.id === "fast-source:default")?.defaultEnabled,
  ).toBeUndefined();
});

test("Cursor multi-candidate discovery recovers from a 401 via fetchWithFallback", async () => {
  const root = await mkdtemp(join(tmpdir(), "cursor-fallback-"));
  const { createRequire } = await import("node:module");
  const testRequire = createRequire(import.meta.url);
  try {
    const appData = join(root, "AppData", "Roaming");
    const dbDir = join(appData, "Cursor", "User", "globalStorage");
    await mkdir(dbDir, { recursive: true });
    const staleToken = `e30.${Buffer.from(JSON.stringify({ sub: "user-same", nonce: "stale" })).toString("base64url")}.sig`;
    const freshToken = `e30.${Buffer.from(JSON.stringify({ sub: "user-same", nonce: "fresh" })).toString("base64url")}.sig`;

    const { DatabaseSync } = testRequire("node:sqlite") as {
      DatabaseSync: new (path: string) => {
        exec(sql: string): void;
        prepare(sql: string): { run(...params: unknown[]): void };
        close(): void;
      };
    };
    const db = new DatabaseSync(join(dbDir, "state.vscdb"));
    db.exec(
      "CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)",
    );
    db.prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)").run(
      "cursorAuth/accessToken",
      staleToken,
    );
    db.close();

    await writeFile(
      join(appData, "Cursor", "auth.json"),
      JSON.stringify({ accessToken: freshToken }),
    );

    const seenAuth: string[] = [];
    const fetchApi: typeof fetch = async (_url, init) => {
      const auth = new Headers(init?.headers).get("Authorization") ?? "";
      seenAuth.push(auth);
      if (auth === `Bearer ${staleToken}`) {
        return new Response(null, { status: 401 });
      }
      if (auth === `Bearer ${freshToken}`) {
        return Response.json({
          planUsage: {
            totalPercentUsed: 31.18,
            autoPercentUsed: 18.5,
            apiPercentUsed: 44.2,
          },
          billingCycleStart: "2026-11-01T00:00:00.000Z",
          billingCycleEnd: "2026-12-01T00:00:00.000Z",
        });
      }
      throw new Error("Unexpected token");
    };

    const discoveredStores: string[] = [];
    const registry = new UsageSourceRegistry();
    registry.register({
      id: "cursor",
      label: "Cursor",
      discover: async (scope) => {
        if (scope.kind !== "global") return [];
        const accounts = await discoverCursor({
          platform: "win32",
          home: root,
          env: { APPDATA: appData },
          readKeychain: async () => null,
        });
        discoveredStores.push(
          ...accounts.map((account) => cursorInputSchema.parse(account.input).store),
        );
        return accounts;
      },
      fetch: (input) => fetchCursorUsage(cursorInputSchema.parse(input), fetchApi),
    });

    const reports = await registry.listReports();
    expect(discoveredStores).toEqual(["sqlite", "file"]);
    expect(reports).toHaveLength(1);
    expect(new Set(seenAuth)).toEqual(new Set([`Bearer ${staleToken}`, `Bearer ${freshToken}`]));
    expect(reports[0]?.report).toMatchObject({
      status: "available",
      windows: [
        expect.objectContaining({ id: "plan_usage", usedPct: 31.18 }),
        expect.objectContaining({ id: "cursor_usage", usedPct: 18.5 }),
        expect.objectContaining({ id: "third_party_usage", usedPct: 44.2 }),
      ],
    });
    expect(reports[0]?.loginErrors).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Cursor macOS discovery recovers from a stale desktop 401 via Keychain fallback", async () => {
  const root = await mkdtemp(join(tmpdir(), "cursor-mac-fallback-"));
  const { createRequire } = await import("node:module");
  const testRequire = createRequire(import.meta.url);
  try {
    const dbDir = join(root, "Library", "Application Support", "Cursor", "User", "globalStorage");
    await mkdir(dbDir, { recursive: true });
    const staleToken = `e30.${Buffer.from(JSON.stringify({ sub: "user-mac", nonce: "stale" })).toString("base64url")}.sig`;
    const keychainToken = `e30.${Buffer.from(JSON.stringify({ sub: "user-mac", nonce: "keychain" })).toString("base64url")}.sig`;

    const { DatabaseSync } = testRequire("node:sqlite") as {
      DatabaseSync: new (path: string) => {
        exec(sql: string): void;
        prepare(sql: string): { run(...params: unknown[]): void };
        close(): void;
      };
    };
    const db = new DatabaseSync(join(dbDir, "state.vscdb"));
    db.exec(
      "CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)",
    );
    db.prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)").run(
      "cursorAuth/accessToken",
      staleToken,
    );
    db.close();

    const readKeychain = async () => keychainToken;
    const seenAuth: string[] = [];
    const fetchApi: typeof fetch = async (_url, init) => {
      const auth = new Headers(init?.headers).get("Authorization") ?? "";
      seenAuth.push(auth);
      if (auth === `Bearer ${staleToken}`) return new Response(null, { status: 401 });
      if (auth === `Bearer ${keychainToken}`) {
        return Response.json({
          planUsage: { totalPercentUsed: 19.7, autoPercentUsed: 18.9, apiPercentUsed: 42.2 },
        });
      }
      throw new Error("Unexpected token");
    };

    const discoveredStores: string[] = [];
    const registry = new UsageSourceRegistry();
    registry.register({
      id: "cursor",
      label: "Cursor",
      discover: async (scope) => {
        if (scope.kind !== "global") return [];
        const accounts = await discoverCursor({
          platform: "darwin",
          home: root,
          env: {},
          readKeychain,
        });
        discoveredStores.push(
          ...accounts.map((account) => cursorInputSchema.parse(account.input).store),
        );
        return accounts;
      },
      fetch: (input) =>
        fetchCursorUsage(cursorInputSchema.parse(input), fetchApi, {
          platform: "darwin",
          readKeychain,
        }),
    });

    const reports = await registry.listReports();
    expect(discoveredStores).toEqual(["sqlite", "keychain"]);
    expect(reports).toHaveLength(1);
    expect(new Set(seenAuth)).toEqual(new Set([`Bearer ${staleToken}`, `Bearer ${keychainToken}`]));
    expect(reports[0]?.report).toMatchObject({
      status: "available",
      windows: [
        expect.objectContaining({ id: "plan_usage", usedPct: 19.7 }),
        expect.objectContaining({ id: "cursor_usage", usedPct: 18.9 }),
        expect.objectContaining({ id: "third_party_usage", usedPct: 42.2 }),
      ],
    });
    expect(reports[0]?.loginErrors).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("#3589: host listings discover configured providers with distinct config dirs after global logins", async () => {
  let providers = [
    {
      id: "claude-work",
      provider: "claude",
      label: "Claude (work)",
      env: { CLAUDE_CONFIG_DIR: "/work" },
    },
    {
      id: "claude-secure",
      provider: "claude",
      label: "Claude (secure)",
      env: { CLAUDE_SECURESTORAGE_CONFIG_DIR: "/secure" },
    },
    {
      id: "claude-copy",
      provider: "claude",
      label: "Claude (copy)",
      env: { CLAUDE_CONFIG_DIR: "/default-copy" },
    },
    {
      id: "codex-work",
      provider: "codex",
      label: "Codex (work)",
      env: { CODEX_HOME: "/codex-work" },
    },
  ];
  const calls: unknown[] = [];
  const registry = new UsageSourceRegistry(Date.now, 300_000, undefined, {
    hasAgent: () => false,
    usageSession: () => null,
    usageProviders: async () => ({ environments: providers, hostProviders: [] }),
  });
  registry.register({
    id: "claude",
    label: "Claude",
    providers: ["claude", "pi", "omp"],
    locatorEnvKeys: ["CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR"],
    discover: async (scope) => {
      if (scope.kind === "global") return [{ key: "default", input: "/default" }];
      const dir = scope.env.CLAUDE_SECURESTORAGE_CONFIG_DIR ?? scope.env.CLAUDE_CONFIG_DIR;
      if (dir === "/work") return [{ key: "work", input: dir }];
      if (dir === "/secure") return [{ key: "secure", input: dir }];
      return [{ key: "default", input: dir }];
    },
    fetch: async (input) => {
      calls.push(input);
      return input === "/default"
        ? { status: "unavailable", problem: { kind: "rejected", status: 401 } }
        : { status: "available", windows: [] };
    },
  });
  registry.register({
    id: "codex",
    label: "Codex",
    providers: ["codex", "opencode", "pi", "omp"],
    locatorEnvKeys: ["CODEX_HOME"],
    discover: async (scope) => {
      if (scope.kind === "global") return [];
      return [{ key: "work", input: scope.env.CODEX_HOME }];
    },
    fetch: async (input) => {
      calls.push(input);
      return { status: "available", windows: [] };
    },
  });
  const reports = await registry.listReports();
  expect(reports.map((entry) => [entry.id, entry.report.status])).toEqual([
    ["claude:default", "available"],
    ["claude:work", "available"],
    ["claude:secure", "available"],
    ["codex:work", "available"],
  ]);
  expect(calls).toEqual(["/default", "/default-copy", "/work", "/secure", "/codex-work"]);
  providers = [];
  expect((await registry.listReports()).map((entry) => entry.id)).toEqual(["claude:default"]);
});

test("#3589: configured provider discovery dispatches ONLY to sources whose providers list matches", async () => {
  const seenBySource = new Map<
    string,
    Array<{ kind: string; provider?: string; env?: Record<string, string> }>
  >();
  const record = (
    id: string,
    scope: { kind: string; provider?: string; env?: Record<string, string> },
  ) => {
    const entries = seenBySource.get(id) ?? [];
    entries.push(scope);
    seenBySource.set(id, entries);
  };
  const registry = new UsageSourceRegistry(Date.now, 300_000, undefined, {
    hasAgent: () => false,
    usageSession: () => null,
    usageProviders: async () => ({
      environments: [
        {
          id: "claude-work",
          provider: "claude",
          label: "Claude (work)",
          env: { CLAUDE_CONFIG_DIR: "/claude-work" },
        },
        {
          id: "codex-work",
          provider: "codex",
          label: "Codex (work)",
          env: { CODEX_HOME: "/codex-work" },
        },
      ],
      hostProviders: [],
    }),
  });
  registry.register({
    id: "claude",
    label: "Claude",
    providers: ["claude", "pi", "omp"],
    locatorEnvKeys: ["CLAUDE_CONFIG_DIR"],
    discover: async (scope) => {
      record("claude", scope);
      return [];
    },
    fetch: async () => ({ status: "available", windows: [] }),
  });
  registry.register({
    id: "codex",
    label: "Codex",
    providers: ["codex", "opencode"],
    locatorEnvKeys: ["CODEX_HOME"],
    discover: async (scope) => {
      record("codex", scope);
      return [];
    },
    fetch: async () => ({ status: "available", windows: [] }),
  });
  registry.register({
    id: "third-party-unscoped",
    label: "Third-Party Unscoped",
    discover: async (scope) => {
      record("third-party-unscoped", scope);
      return [];
    },
    fetch: async () => ({ status: "available", windows: [] }),
  });
  registry.register({
    id: "third-party-other",
    label: "Third-Party Other",
    providers: ["other"],
    discover: async (scope) => {
      record("third-party-other", scope);
      return [];
    },
    fetch: async () => ({ status: "available", windows: [] }),
  });

  await registry.listReports();

  expect(seenBySource.get("claude")).toEqual([
    { kind: "global" },
    {
      kind: "session",
      provider: "claude",
      env: { CLAUDE_CONFIG_DIR: "/claude-work" },
      instance: { id: "claude-work", label: "Claude (work)" },
    },
  ]);
  expect(seenBySource.get("codex")).toEqual([
    { kind: "global" },
    {
      kind: "session",
      provider: "codex",
      env: { CODEX_HOME: "/codex-work" },
      instance: { id: "codex-work", label: "Codex (work)" },
    },
  ]);
  expect(seenBySource.get("third-party-unscoped")).toEqual([{ kind: "global" }]);
  expect(seenBySource.get("third-party-other")).toEqual([{ kind: "global" }]);
});

test("#3589: configured provider discovery strips secret, arbitrary, and undeclared env vars and skips secret-only providers", async () => {
  const receivedEnvs: Array<{
    source: string;
    env: Record<string, string>;
    hasLaunch: boolean;
  }> = [];
  const registry = new UsageSourceRegistry(Date.now, 300_000, undefined, {
    hasAgent: () => false,
    usageSession: () => null,
    usageProviders: async () => ({
      environments: [
        {
          id: "claude-mixed",
          provider: "claude",
          label: "Claude (mixed)",
          env: {
            HOME: "/home/alice",
            CLAUDE_CONFIG_DIR: "/claude-work",
            CLAUDE_SECURESTORAGE_CONFIG_DIR: "/claude-secure",
            XDG_CONFIG_HOME: "/home/alice/.config",
            XDG_DATA_HOME: "/home/alice/.local/share",
            OPENCODE_CONFIG_DIR: "/opencode-cfg",
            OPENCODE_DB: "/opencode-data/opencode.db",
            OPENAI_API_KEY: "sk-openai-secret",
            GITHUB_TOKEN: "ghp-secret",
            MY_SECRET: "arbitrary-secret",
          },
          launch: { command: "/opt/claude-nightly/claude", args: [] },
        },
        {
          id: "codex-work-with-openai-api-key-in-shell",
          provider: "codex",
          label: "Codex (work with OPENAI_API_KEY in shell)",
          env: {
            HOME: "/home/alice",
            CODEX_HOME: "/codex-work",
            OPENAI_API_KEY: "sk-openai-secret",
            MY_SECRET: "arbitrary-secret",
          },
          launch: { command: "codex", args: [] },
        },
        {
          id: "claude-secret-only",
          provider: "claude",
          label: "Claude (secret-only)",
          env: {
            HOME: "/home/alice",
            ANTHROPIC_API_KEY: "sk-ant-only",
            MY_SECRET: "only-secret",
          },
          configuredEnvKeys: ["ANTHROPIC_API_KEY", "MY_SECRET"],
        },
      ],
      hostProviders: [],
    }),
  });
  registry.register({
    id: "claude",
    label: "Claude",
    providers: ["claude"],
    locatorEnvKeys: ["CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR"],
    discover: async (scope) => {
      if (scope.kind === "session") {
        receivedEnvs.push({
          source: "claude",
          env: scope.env,
          hasLaunch: scope.launch !== undefined,
        });
      }
      return [];
    },
    fetch: async () => ({ status: "available", windows: [] }),
  });
  registry.register({
    id: "codex",
    label: "Codex",
    providers: ["codex"],
    locatorEnvKeys: ["CODEX_HOME"],
    discover: async (scope) => {
      if (scope.kind === "session") {
        receivedEnvs.push({
          source: "codex",
          env: scope.env,
          hasLaunch: scope.launch !== undefined,
        });
      }
      return [];
    },
    fetch: async () => ({ status: "available", windows: [] }),
  });

  await registry.listReports();

  expect(receivedEnvs).toEqual([
    {
      source: "claude",
      env: {
        HOME: "/home/alice",
        CLAUDE_CONFIG_DIR: "/claude-work",
        CLAUDE_SECURESTORAGE_CONFIG_DIR: "/claude-secure",
        XDG_CONFIG_HOME: "/home/alice/.config",
        XDG_DATA_HOME: "/home/alice/.local/share",
      },
      hasLaunch: false,
    },
    {
      source: "codex",
      env: {
        HOME: "/home/alice",
        CODEX_HOME: "/codex-work",
      },
      hasLaunch: false,
    },
  ]);
});

test("#3589: a failed provider login is named after its provider; one the host already has keeps the host's name", async () => {
  const registry = new UsageSourceRegistry(Date.now, 300_000, undefined, {
    hasAgent: () => false,
    usageSession: () => null,
    usageProviders: async () => ({
      environments: [
        {
          id: "claude-home",
          provider: "claude",
          label: "Claude (home)",
          env: { CLAUDE_CONFIG_DIR: "/default" },
        },
        {
          id: "claude-a",
          provider: "claude",
          label: "Claude (a)",
          env: { CLAUDE_CONFIG_DIR: "/a" },
        },
        {
          id: "claude-b",
          provider: "claude",
          label: "Claude (b)",
          env: { CLAUDE_CONFIG_DIR: "/b" },
        },
        {
          id: "claude-b-again",
          provider: "claude",
          label: "Claude (b again)",
          env: { CLAUDE_CONFIG_DIR: "/b" },
        },
      ],
      hostProviders: [],
    }),
  });
  registry.register({
    id: "claude",
    label: "Claude",
    providers: ["claude"],
    locatorEnvKeys: ["CLAUDE_CONFIG_DIR"],
    discover: async (scope) => {
      const dir = scope.kind === "global" ? "/default" : scope.env.CLAUDE_CONFIG_DIR;
      return [{ key: `dir${dir?.replace("/", "-")}`, harness: "Claude", input: dir }];
    },
    fetch: async () => ({
      status: "unavailable",
      problem: { kind: "expired", expiresAt: "1970-01-01T00:00:01.000Z", refreshedBy: "claude" },
    }),
  });
  const reports = await registry.listReports();
  expect(
    reports.map((entry) => [entry.id, entry.loginErrors?.map((login) => login.harness)]),
  ).toEqual([
    ["claude:dir-default", ["Claude"]],
    ["claude:dir-a", ["Claude (a)"]],
    ["claude:dir-b", ["Claude (b)"]],
  ]);
});

test("#3589: a provider's failed discovery keeps only that provider's last logins", async () => {
  let providers = [
    {
      id: "claude-work",
      provider: "claude",
      label: "Claude (work)",
      env: { CLAUDE_CONFIG_DIR: "/work" },
    },
  ];
  const failing = new Set<string>();
  const registry = new UsageSourceRegistry(
    Date.now,
    300_000,
    { warn: () => {} },
    {
      hasAgent: () => false,
      usageSession: () => null,
      usageProviders: async () => ({ environments: providers, hostProviders: [] }),
    },
  );
  registry.register({
    id: "claude",
    label: "Claude",
    providers: ["claude"],
    locatorEnvKeys: ["CLAUDE_CONFIG_DIR"],
    discover: async (scope) => {
      const dir = scope.kind === "global" ? "/default" : scope.env.CLAUDE_CONFIG_DIR;
      if (dir && failing.has(dir)) throw new Error("Login store temporarily unavailable");
      return [{ key: dir!.slice(1), input: dir }];
    },
    fetch: async () => ({ status: "available", windows: [] }),
  });
  const listIds = async () => (await registry.listReports()).map((entry) => entry.id);
  expect(await listIds()).toEqual(["claude:default", "claude:work"]);
  failing.add("/work");
  expect(await listIds()).toEqual(["claude:default", "claude:work"]);
  // Renaming a provider keeps its launch environment.
  providers = [
    {
      id: "claude-work",
      provider: "claude",
      label: "Claude (Work)",
      env: { CLAUDE_CONFIG_DIR: "/work" },
    },
  ];
  expect(await listIds()).toEqual(["claude:default", "claude:work"]);
  // A changed launch environment has no previous result to keep.
  providers = [
    {
      id: "claude-work",
      provider: "claude",
      label: "Claude (work)",
      env: { CLAUDE_CONFIG_DIR: "/other" },
    },
  ];
  failing.add("/other");
  expect(await listIds()).toEqual(["claude:default"]);
  failing.clear();
  providers = [
    {
      id: "claude-work",
      provider: "claude",
      label: "Claude (work)",
      env: { CLAUDE_CONFIG_DIR: "/work" },
    },
  ];
  expect(await listIds()).toEqual(["claude:default", "claude:work"]);
  // The host's own failed discovery keeps the host's logins, not a disabled provider's.
  providers = [];
  failing.add("/default");
  expect(await listIds()).toEqual(["claude:default"]);
});

test("#3589: renaming a provider preserves cached usage and recovery history while updating error labels", async () => {
  let label = "Before";
  let available = true;
  let polls = 0;
  const registry = new UsageSourceRegistry(Date.now, 300_000, undefined, {
    hasAgent: () => false,
    usageSession: () => null,
    usageProviders: async () => ({
      environments: [
        { id: "claude-work", provider: "claude", label, env: { CLAUDE_CONFIG_DIR: "/work" } },
      ],
      hostProviders: [],
    }),
  });
  registry.register({
    id: "claude",
    label: "Claude",
    providers: ["claude"],
    locatorEnvKeys: ["CLAUDE_CONFIG_DIR"],
    discover: async (scope) =>
      scope.kind === "global" ? [] : [{ key: "work", input: { path: "/work" } }],
    fetch: async () => {
      polls++;
      return available
        ? { status: "available", windows: [{ id: "weekly", label: "Weekly", usedPct: 42 }] }
        : { status: "error", error: "offline" };
    },
  });
  const [success] = await registry.listReports();
  available = false;
  label = "After";
  const [cached] = await registry.listReports();
  expect(cached?.report).toEqual(success?.report);
  expect(polls).toBe(1);
  const [failed] = await registry.listReports({ forceRefresh: true });
  expect(failed?.lastSuccessful?.report).toEqual(success?.report);
  expect(failed?.loginErrors?.map((login) => login.harness)).toEqual(["After"]);
  label = "Renamed again";
  const [relabeled] = await registry.listReports();
  expect(polls).toBe(2);
  expect(relabeled?.lastSuccessful).toEqual(failed?.lastSuccessful);
  expect(relabeled?.loginErrors?.map((login) => login.harness)).toEqual(["Renamed again"]);
});

test("unregistering a source drops the accounts each host scope kept for it", async () => {
  let fails = false;
  const registry = new UsageSourceRegistry(Date.now, 300_000, { warn: () => {} });
  const claude = source({
    id: "claude",
    providers: ["claude"],
    discover: async () => {
      if (fails) throw new Error("Login store temporarily unavailable");
      return [{ key: "default", input: {} }];
    },
  });
  registry.register(claude);
  expect((await registry.listReports()).map((entry) => entry.id)).toEqual(["claude:default"]);
  registry.unregister("claude");
  registry.register(claude);
  fails = true;
  expect(await registry.listReports()).toEqual([]);
});

test("a failed fetch is retried after 30 seconds, backing off to the five-minute cache", async () => {
  let now = 0;
  let fetches = 0;
  let result: unknown = { status: "error", error: "Claude usage API returned 500" };
  const registry = new UsageSourceRegistry(() => now);
  registry.register(
    source({
      id: "quota",
      discover: async () => [{ key: "account", input: {} }],
      fetch: async () => {
        fetches++;
        return result;
      },
    }),
  );
  const fetchesAt = async (at: number) => {
    now = at;
    await registry.listReports();
    return fetches;
  };
  expect(await fetchesAt(0)).toBe(1);
  expect(await fetchesAt(29_999)).toBe(1);
  expect(await fetchesAt(30_000)).toBe(2);
  // The second failure in a row waits twice as long.
  expect(await fetchesAt(89_999)).toBe(2);
  expect(await fetchesAt(90_000)).toBe(3);
  result = { status: "available", windows: [] };
  expect(await fetchesAt(210_000)).toBe(4);
  // A success is kept for the full five minutes again.
  expect(await fetchesAt(509_999)).toBe(4);
  expect(await fetchesAt(510_000)).toBe(5);
});

function observedUsageRegistry(now: () => number) {
  const sessions = new Map([
    ["working", { provider: "claude", env: { HOME: "/work" }, sessionKey: "launch-1" }],
    ["elsewhere", { provider: "claude", env: { HOME: "/other" }, sessionKey: "launch-2" }],
    ["codex-agent", { provider: "codex", env: { HOME: "/work" }, sessionKey: "launch-3" }],
    ["no-account", { provider: "claude", env: { HOME: "/missing" }, sessionKey: "launch-4" }],
  ]);
  const fetched: string[] = [];
  const registry = new UsageSourceRegistry(now, 300_000, undefined, {
    hasAgent: (id) => sessions.has(id),
    usageSession: (id) => sessions.get(id) ?? null,
  });
  registry.register({
    id: "claude",
    label: "Claude",
    discover: async (scope) => {
      if (scope.kind === "session" && scope.provider !== "claude") return [];
      if (scope.kind === "session" && scope.env.HOME === "/missing") return [];
      const key = scope.kind === "session" && scope.env.HOME === "/other" ? "other" : "work";
      return [{ key, input: key }];
    },
    fetch: async (input) => {
      fetched.push(String(input));
      return {
        status: "available",
        observedAt: "2026-11-27T00:00:00.000Z",
        windows: [
          { id: "five_hour", label: "Session", usedPct: 10, remainingPct: 90, tone: "ok" },
          { id: "weekly", label: "Weekly", usedPct: 50, remainingPct: 50, tone: "ok" },
          { id: "weekly_model_fable", label: "Weekly · Fable", usedPct: 30, remainingPct: 70 },
        ],
      };
    },
  });
  registry.register({
    id: "codex",
    label: "Codex",
    discover: async (scope) => {
      if (scope.kind === "session" && scope.provider !== "codex") return [];
      return [{ key: "codex-acct", input: "codex-acct" }];
    },
    fetch: async (input) => {
      fetched.push(String(input));
      return {
        status: "available",
        planLabel: "plus",
        observedAt: "2026-11-27T00:00:00.000Z",
        windows: [
          { id: "five_hour", label: "5-hour", usedPct: 5, remainingPct: 95, tone: "ok" },
          { id: "weekly", label: "Weekly", usedPct: 20, remainingPct: 80, tone: "ok" },
        ],
        balances: [{ id: "credits", label: "Credits", remaining: 10, unit: "credits", tone: "ok" }],
      };
    },
  });
  return { registry, fetched };
}

test("usage an agent observes moves only its account's cached report, and keeps windows the observation lacks", async () => {
  let now = 1_000;
  const { registry, fetched } = observedUsageRegistry(() => now);
  const announced: Array<{ id: string; windows: unknown }> = [];
  registry.subscribe((entry) =>
    announced.push({
      id: entry.id,
      windows: entry.report.status === "available" ? entry.report.windows : null,
    }),
  );
  await registry.listReports();
  await registry.listReports({ agentId: "elsewhere" });
  expect(fetched).toEqual(["work", "codex-acct", "other"]);

  now = 61_000;
  await registry.observeUsage("working", {
    sourceId: "claude",
    windows: [
      {
        id: "five_hour",
        label: "Session",
        usedPct: 73,
        remainingPct: 27,
        resetsAt: "2026-11-27T20:40:00.000Z",
        tone: "warning",
      },
      {
        id: "weekly",
        label: "Weekly",
        usedPct: 91,
        remainingPct: 9,
        resetsAt: null,
        tone: "danger",
      },
    ],
  });
  // Another source's observation and an unknown agent change nothing.
  await registry.observeUsage("working", {
    sourceId: "codex",
    windows: [{ id: "weekly", label: "Weekly", usedPct: 1, resetsAt: null }],
  });
  await registry.observeUsage("gone", {
    sourceId: "claude",
    windows: [{ id: "weekly", label: "Weekly", usedPct: 1, resetsAt: null }],
  });

  const merged = [
    {
      id: "five_hour",
      label: "Session",
      usedPct: 73,
      remainingPct: 27,
      resetsAt: "2026-11-27T20:40:00.000Z",
      tone: "warning",
    },
    { id: "weekly", label: "Weekly", usedPct: 91, remainingPct: 9, resetsAt: null, tone: "danger" },
    { id: "weekly_model_fable", label: "Weekly · Fable", usedPct: 30, remainingPct: 70 },
  ];
  expect(announced).toEqual([{ id: "claude:work", windows: merged }]);
  const reports = await registry.listReports();
  expect(fetched).toEqual(["work", "codex-acct", "other"]);
  const work = reports.find((entry) => entry.id === "claude:work");
  expect(work).toMatchObject({
    fetchedAt: new Date(now).toISOString(),
    successfulAt: new Date(now).toISOString(),
    report: { status: "available", windows: merged },
  });
  // The observation is the newest sample, so the fetch's observation time no longer applies.
  expect(work?.report).not.toHaveProperty("observedAt");
  expect(reports.find((entry) => entry.id === "claude:other")?.report).toMatchObject({
    windows: [{ usedPct: 10 }, { usedPct: 50 }, { usedPct: 30 }],
  });

  // The cache keeps its fetch time, so the per-model window still refreshes on schedule.
  now = 301_000;
  await registry.listReports();
  expect(fetched.filter((input) => input === "work")).toHaveLength(2);
});

test("Codex observations update windows, balances, and planLabel on the discovered account's cached report", async () => {
  let now = 1_000;
  const { registry } = observedUsageRegistry(() => now);
  const announced: UsageReportEntry[] = [];
  registry.subscribe((entry) => announced.push(entry));
  await registry.listReports();

  now = 31_000;
  await registry.observeUsage("codex-agent", {
    sourceId: "codex",
    planLabel: "pro",
    windows: [
      {
        id: "five_hour",
        label: "5-hour",
        usedPct: 31,
        remainingPct: 69,
        resetsAt: "2026-11-27T20:40:00.000Z",
        tone: "ok",
      },
      {
        id: "weekly",
        label: "Weekly",
        usedPct: 64,
        remainingPct: 36,
        resetsAt: "2026-11-29T02:00:00.000Z",
        tone: "ok",
      },
    ],
    balances: [{ id: "credits", label: "Credits", remaining: 19.5, unit: "credits", tone: "ok" }],
  });

  expect(announced).toHaveLength(1);
  expect(announced[0]).toMatchObject({
    id: "codex:codex-acct",
    fetchedAt: new Date(now).toISOString(),
    successfulAt: new Date(now).toISOString(),
    report: {
      status: "available",
      planLabel: "pro",
      windows: [
        {
          id: "five_hour",
          label: "5-hour",
          usedPct: 31,
          remainingPct: 69,
          resetsAt: "2026-11-27T20:40:00.000Z",
          tone: "ok",
        },
        {
          id: "weekly",
          label: "Weekly",
          usedPct: 64,
          remainingPct: 36,
          resetsAt: "2026-11-29T02:00:00.000Z",
          tone: "ok",
        },
      ],
      balances: [{ id: "credits", label: "Credits", remaining: 19.5, unit: "credits", tone: "ok" }],
    },
  });
  expect(announced[0]?.report).not.toHaveProperty("observedAt");
});

test("ignores observations when the agent has no discovered disk account for that source", async () => {
  let now = 1_000;
  const { registry, fetched } = observedUsageRegistry(() => now);
  const announced: string[] = [];
  registry.subscribe((entry) => announced.push(entry.id));

  await registry.observeUsage("no-account", {
    sourceId: "claude",
    windows: [{ id: "five_hour", label: "Session", usedPct: 45, resetsAt: null }],
  });
  await new Promise((resolve) => setImmediate(resolve));

  expect(fetched).toEqual([]);
  expect(announced).toEqual([]);
});

test("an observation never fetches: not without usage, not before a fetch, not with no app listening", async () => {
  let now = 0;
  const { registry, fetched } = observedUsageRegistry(() => now);
  const announced: string[] = [];
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  // No app listening, nothing listed yet.
  await registry.observeUsage("working", {
    sourceId: "claude",
    windows: [{ id: "weekly", label: "Weekly", usedPct: 91, resetsAt: null }],
  });
  await settle();
  expect(fetched).toEqual([]);

  // An app listening, but no report fetched to merge into.
  registry.subscribe((entry) => announced.push(entry.id));
  await registry.observeUsage("working", {
    sourceId: "claude",
    windows: [{ id: "weekly", label: "Weekly", usedPct: 91, resetsAt: null }],
  });
  await settle();
  expect(fetched).toEqual([]);

  // A listed report, and observations that carry no usage, as at the end of every turn.
  await registry.listReports();
  for (const at of [10_000, 70_000, 130_000]) {
    now = at;
    await registry.observeUsage("working", { sourceId: "claude", windows: [] });
    await settle();
  }
  expect(fetched.filter((input) => input === "work")).toEqual(["work"]);
  expect(announced).toEqual([]);
});

test("unregister clears failure backoff for that source", async () => {
  let now = 0;
  let fetches = 0;
  const registry = new UsageSourceRegistry(() => now);
  const makeSource = () =>
    source({
      id: "claude",
      discover: async () => [{ key: "acct", input: {} }],
      fetch: async () => {
        fetches++;
        return { status: "error", error: "500" };
      },
    });
  registry.register(makeSource());
  await registry.listReports();
  expect(fetches).toBe(1);

  registry.unregister("claude");
  registry.register(makeSource());
  now = 1_000;
  await registry.listReports();
  expect(fetches).toBe(2);
});

test("a failure with retryAt is not fetched again before then, except on the user's refresh", async () => {
  let now = 0;
  let fetches = 0;
  const retryAt = new Date(600_000).toISOString();
  const registry = new UsageSourceRegistry(() => now);
  registry.register(
    source({
      id: "quota",
      discover: async () => [{ key: "account", input: {} }],
      fetch: async () => {
        fetches++;
        return { status: "error", error: "Rate limited. Try again in 10m.", retryAt };
      },
    }),
  );
  const [first] = await registry.listReports();
  expect(first?.report).toEqual({
    status: "error",
    error: "Rate limited. Try again in 10m.",
    retryAt,
  });
  for (const at of [30_000, 90_000, 300_000, 599_999]) {
    now = at;
    await registry.listReports();
  }
  expect(fetches).toBe(1);
  now = 600_000;
  await registry.listReports();
  expect(fetches).toBe(2);
  // Refresh reaches the source, which owns whether its vendor may be called yet.
  await registry.listReports({ forceRefresh: true });
  expect(fetches).toBe(3);
});

test("an account with one login waiting on retryAt still retries its other failed login on backoff", async () => {
  let now = 0;
  const fetched: string[] = [];
  const registry = new UsageSourceRegistry(() => now);
  registry.register(
    source({
      id: "quota",
      discover: async () => [
        { key: "account", input: "limited" },
        { key: "account", input: "broken" },
      ],
      fetch: async (input) => {
        fetched.push(String(input));
        return input === "limited"
          ? { status: "error", error: "Rate limited", retryAt: new Date(3_600_000).toISOString() }
          : { status: "error", error: "500" };
      },
    }),
  );
  await registry.listReports();
  now = 30_000;
  await registry.listReports();
  expect(fetched).toEqual(["limited", "broken", "limited", "broken"]);
});

function manualSource(fetch: () => Promise<unknown>) {
  let fetches = 0;
  const registered = {
    ...source({
      id: "manual",
      discover: async () => [{ key: "account", input: {} }],
      fetch: async () => {
        fetches++;
        return fetch();
      },
    }),
    refresh: "manual" as const,
  };
  return { registered, fetches: () => fetches };
}

test("a manual source is listed as not fetched and never fetched by lists, polls or agents", async () => {
  let now = 0;
  const registry = new UsageSourceRegistry(() => now, 300_000, undefined, {
    hasAgent: (id) => id === "working",
    usageSession: (id) =>
      id === "working" ? { provider: "claude", env: {}, sessionKey: "s1" } : null,
  });
  const manual = manualSource(async () => ({ status: "available", windows: [] }));
  registry.register(manual.registered);

  const [listed] = await registry.listReports();
  expect(listed).toMatchObject({
    id: "manual:account",
    refresh: "manual",
    report: { status: "not_fetched" },
  });
  for (const at of [30_000, 300_000, 3_600_000]) {
    now = at;
    await registry.listReports();
    await registry.listReports({ agentId: "working" });
    await registry.listReports({ reportIds: ["manual:account"] });
  }
  expect(manual.fetches()).toBe(0);
  // COMPAT(providerUsageList): the legacy list has no status for a report nobody fetched.
  expect((await registry.listLegacyUsage()).providers).toEqual([]);
});

test("a manual source fetches once per explicit refresh and keeps the result for later lists", async () => {
  let now = 0;
  const registry = new UsageSourceRegistry(() => now);
  const manual = manualSource(async () => ({
    status: "available",
    windows: [{ id: "weekly", label: "Weekly", usedPct: 7 }],
  }));
  registry.register(manual.registered);
  await registry.listReports();

  now = 1_000;
  const [refreshed] = await registry.listReports({
    reportIds: ["manual:account"],
    forceRefresh: true,
  });
  expect(manual.fetches()).toBe(1);
  expect(refreshed).toMatchObject({
    refresh: "manual",
    successfulAt: new Date(1_000).toISOString(),
    report: { status: "available", windows: [{ id: "weekly", usedPct: 7 }] },
  });

  // Long past the five-minute cache, a list still answers from the user's last refresh.
  now = 24 * 3_600_000;
  const [later] = await registry.listReports();
  expect(later?.report.status).toBe("available");
  expect(later?.successfulAt).toBe(new Date(1_000).toISOString());
  expect(manual.fetches()).toBe(1);

  // Refreshing the whole host is also the user's click.
  await registry.listReports({ forceRefresh: true });
  expect(manual.fetches()).toBe(2);
});

test("a failed manual refresh is shown without any retry", async () => {
  let now = 0;
  const registry = new UsageSourceRegistry(() => now);
  const manual = manualSource(async () => ({
    status: "error",
    error: "Usage is not available with API key sign-in",
  }));
  registry.register(manual.registered);
  await registry.listReports();
  await registry.listReports({ reportIds: ["manual:account"], forceRefresh: true });
  for (const at of [30_000, 90_000, 300_000, 3_600_000]) {
    now = at;
    const [listed] = await registry.listReports();
    expect(listed?.report).toEqual({
      status: "error",
      error: "Usage is not available with API key sign-in",
    });
  }
  expect(manual.fetches()).toBe(1);
});

test("an agent's observation never refetches a manual source", async () => {
  const registry = new UsageSourceRegistry(() => 0, 300_000, undefined, {
    hasAgent: (id) => id === "working",
    usageSession: (id) =>
      id === "working" ? { provider: "claude", env: {}, sessionKey: "s1" } : null,
  });
  const manual = manualSource(async () => ({ status: "available", windows: [] }));
  registry.register(manual.registered);
  registry.subscribe(() => {});
  await registry.listReports();
  await registry.observeUsage("working", { sourceId: "manual", windows: [] });
  await new Promise((resolve) => setImmediate(resolve));
  expect(manual.fetches()).toBe(0);
});

test("a manual result survives agents joining and leaving the account", async () => {
  // Each agent launches with its own env, so each one adds a login to the same account.
  const agents = new Map([
    ["a", { provider: "antigravity", env: { PASEO_AGENT_ID: "a" }, sessionKey: "a" }],
  ]);
  const registry = new UsageSourceRegistry(() => 0, 300_000, undefined, {
    hasAgent: (id) => agents.has(id),
    usageSession: (id) => agents.get(id) ?? null,
  });
  let fetches = 0;
  registry.register({
    id: "manual",
    label: "Manual",
    refresh: "manual",
    discover: async (scope) =>
      scope.kind === "session" ? [{ key: "account", input: scope.env.PASEO_AGENT_ID }] : [],
    fetch: async () => {
      fetches++;
      return { status: "available", windows: [] };
    },
  });
  await registry.listReports({ agentId: "a" });
  await registry.listReports({ reportIds: ["manual:account"], forceRefresh: true });

  agents.set("b", { provider: "antigravity", env: { PASEO_AGENT_ID: "b" }, sessionKey: "b" });
  const [joined] = await registry.listReports({ agentId: "b" });
  expect(joined?.report.status).toBe("available");
  expect((await registry.listReports())[0]?.report.status).toBe("available");

  agents.delete("a");
  expect((await registry.listReports())[0]?.report.status).toBe("available");
  expect(fetches).toBe(1);
});

test("selectProviderUsageEnv forwards only OS base keys plus source-declared locatorEnvKeys", () => {
  const env = {
    HOME: "/home/alice",
    XDG_CONFIG_HOME: "/home/alice/.config",
    CUSTOM_HOME: "/custom",
    UNRELATED_LOCATOR: "/unrelated",
    API_SECRET: "secret",
  };
  expect(selectProviderUsageEnv({ env })).toEqual({
    HOME: "/home/alice",
    XDG_CONFIG_HOME: "/home/alice/.config",
  });
  expect(
    selectProviderUsageEnv({
      env,
      locatorEnvKeys: ["CUSTOM_HOME"],
      configuredEnvKeys: ["CUSTOM_HOME", "API_SECRET"],
    }),
  ).toEqual({
    HOME: "/home/alice",
    XDG_CONFIG_HOME: "/home/alice/.config",
    CUSTOM_HOME: "/custom",
  });
  expect(
    selectProviderUsageEnv({
      env,
      locatorEnvKeys: ["CUSTOM_HOME"],
      configuredEnvKeys: ["UNRELATED_LOCATOR", "API_SECRET"],
    }),
  ).toBeNull();
});

test("target discovery shares the deadline and continues warming after a timeout", async () => {
  let finish!: (value: unknown) => void;
  const registry = new UsageSourceRegistry();
  registry.register({
    id: "slow",
    label: "Slow",
    discover: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
    fetch: async () => ({ status: "available", windows: [] }),
  });
  const scope = { kind: "session", provider: "slow", env: {} } as const;
  expect(await registry.resolveTargetReports([scope], { maxWaitMs: 10 })).toEqual([[]]);
  finish([{ key: "account", input: {} }]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(await registry.resolveTargetReports([scope], { maxWaitMs: 10 })).toMatchObject([
    [{ id: "slow:account", entry: { report: { status: "available" } } }],
  ]);
});

test("target reads reuse host account usage and keep target accounts out of the host list", async () => {
  let fetches = 0;
  const registry = new UsageSourceRegistry();
  registry.register({
    id: "shared",
    label: "Shared",
    discover: async (scope) =>
      scope.kind === "global"
        ? [
            { key: "account", input: { login: 1 } },
            { key: "account", input: { login: 2 } },
          ]
        : [
            { key: "account", input: { login: 1 } },
            { key: "target-only", input: {} },
          ],
    fetch: async () => {
      fetches++;
      return { status: "available", windows: [] };
    },
  });
  expect((await registry.listReports()).map((entry) => entry.id)).toEqual(["shared:account"]);
  const hostFetches = fetches;
  const scope = { kind: "session", provider: "test", env: {} } as const;
  const reports = await registry.resolveTargetReports([scope, scope], { maxWaitMs: 100 });
  expect(reports[0]?.map((entry) => entry.id)).toEqual(["shared:account", "shared:target-only"]);
  expect(reports[1]).toEqual(reports[0]);
  expect(fetches).toBe(hostFetches + 1);
  expect((await registry.listReports()).map((entry) => entry.id)).toEqual(["shared:account"]);
});

test("stale target usage returns immediately after the deadline and refreshes in the background", async () => {
  let now = 0;
  let finish!: (value: unknown) => void;
  let fetches = 0;
  const registry = new UsageSourceRegistry(() => now, 100);
  registry.register({
    id: "test",
    label: "Test",
    discover: async () => [{ key: "account", input: {} }],
    fetch: async () =>
      ++fetches === 1
        ? { status: "available", windows: [] }
        : new Promise((resolve) => {
            finish = resolve;
          }),
  });
  const scope = { kind: "session", provider: "test", env: {} } as const;
  await registry.resolveTargetReports([scope], { maxWaitMs: 100 });
  now = 101;
  expect(await registry.resolveTargetReports([scope], { maxWaitMs: 10 })).toMatchObject([
    [{ status: "ready", stale: true }],
  ]);
  finish({ status: "available", windows: [] });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(await registry.resolveTargetReports([scope], { maxWaitMs: 10 })).toMatchObject([
    [{ status: "ready", stale: false }],
  ]);
});

test("manual target readings retain their timestamp until explicit refresh", async () => {
  let now = 0;
  let fetches = 0;
  const registry = new UsageSourceRegistry(() => now);
  registry.register({
    id: "manual",
    label: "Manual",
    refresh: "manual",
    discover: async () => [{ key: "account", input: {} }],
    fetch: async () => {
      fetches++;
      return { status: "available", windows: [] };
    },
  });
  const scope = { kind: "session", provider: "manual", env: {} } as const;
  const first = await registry.resolveTargetReports([scope], { maxWaitMs: 100 });
  now = 100;
  const second = await registry.resolveTargetReports([scope], { maxWaitMs: 100 });
  expect(first).toEqual(second);
  expect(fetches).toBe(0);
  await registry.listReports();
  await registry.listReports({ reportIds: ["manual:account"], forceRefresh: true });
  expect(await registry.resolveTargetReports([scope], { maxWaitMs: 100 })).toMatchObject([
    [{ entry: { report: { status: "available" } } }],
  ]);
  expect(fetches).toBe(1);
});

test("shared account reports do not depend on target order", async () => {
  const registry = new UsageSourceRegistry();
  registry.register({
    id: "shared",
    label: "Shared",
    discover: async (scope) =>
      scope.kind === "session" ? [{ key: "account", input: { provider: scope.provider } }] : [],
    fetch: async (input) =>
      (input as { provider: string }).provider === "good"
        ? { status: "available", windows: [] }
        : { status: "error", error: "failed" },
  });
  const good = { kind: "session", provider: "good", env: {} } as const;
  const bad = { kind: "session", provider: "bad", env: {} } as const;
  for (const scopes of [
    [good, bad],
    [bad, good],
  ]) {
    const reports = await registry.resolveTargetReports(scopes, { maxWaitMs: 100 });
    expect(reports).toMatchObject([
      [{ entry: { report: { status: "available" } } }],
      [{ entry: { report: { status: "available" } } }],
    ]);
  }
});

test("an exact report lookup can refresh an account discovered only by a target", async () => {
  let fetches = 0;
  const registry = new UsageSourceRegistry();
  registry.register({
    id: "manual",
    label: "Manual",
    refresh: "manual",
    discover: async (scope) => (scope.kind === "session" ? [{ key: "account", input: {} }] : []),
    fetch: async () => {
      fetches++;
      return { status: "available", windows: [] };
    },
  });
  const scope = { kind: "session", provider: "test", env: {} } as const;
  await registry.resolveTargetReports([scope], { maxWaitMs: 100 });
  expect(await registry.listReports()).toEqual([]);
  expect(
    await registry.listReports({ reportIds: ["manual:account"], forceRefresh: true }),
  ).toMatchObject([{ report: { status: "available" } }]);
  expect(fetches).toBe(1);
  expect(await registry.listReports()).toEqual([]);
});

test("a slow scope does not hide a ready target at the shared deadline", async () => {
  let finish!: (scope: { kind: "session"; provider: string; env: {} }) => void;
  const slow = new Promise<{ kind: "session"; provider: string; env: {} }>((resolve) => {
    finish = resolve;
  });
  const registry = new UsageSourceRegistry();
  registry.register({
    id: "test",
    label: "Test",
    discover: async () => [{ key: "account", input: {} }],
    fetch: async () => ({ status: "available", windows: [] }),
  });
  const fast = { kind: "session", provider: "fast", env: {} } as const;
  const reports = await registry.resolveTargetReports([Promise.resolve(fast), slow], {
    maxWaitMs: 20,
  });
  expect(reports).toMatchObject([[{ entry: { report: { status: "available" } } }], []]);
  finish({ kind: "session", provider: "slow", env: {} });
});

test("abandoned target accounts expire without entering the host list", async () => {
  let now = 0;
  const registry = new UsageSourceRegistry(() => now);
  registry.register({
    id: "test",
    label: "Test",
    discover: async (scope) =>
      scope.kind === "session" ? [{ key: scope.provider, input: {} }] : [],
    fetch: async () => ({ status: "available", windows: [] }),
  });
  await registry.resolveTargetReports([{ kind: "session", provider: "old", env: {} }], {
    maxWaitMs: 100,
  });
  now = 300_001;
  await registry.resolveTargetReports([{ kind: "session", provider: "new", env: {} }], {
    maxWaitMs: 100,
  });
  expect(await registry.listReports({ reportIds: ["test:old"] })).toEqual([]);
  expect(await registry.listReports()).toEqual([]);
});

test("slow source discovery does not hide a ready source", async () => {
  let finish!: (value: unknown) => void;
  const registry = new UsageSourceRegistry();
  registry.register({
    id: "slow",
    label: "Slow",
    discover: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
    fetch: async () => ({ status: "available", windows: [] }),
  });
  registry.register({
    id: "fast",
    label: "Fast",
    discover: async () => [{ key: "account", input: {} }],
    fetch: async () => ({ status: "available", windows: [] }),
  });
  const scope = { kind: "session", provider: "test", env: {} } as const;
  const reports = await registry.resolveTargetReports([scope], { maxWaitMs: 20 });
  expect(reports).toMatchObject([
    [{ id: "fast:account", entry: { report: { status: "available" } } }],
  ]);
  finish([]);
});

test("a batch preserves manual readings for every still-requested scope after idle", async () => {
  let now = 0;
  const registry = new UsageSourceRegistry(() => now);
  registry.register({
    id: "manual",
    label: "Manual",
    refresh: "manual",
    discover: async (scope) =>
      scope.kind === "session" ? [{ key: scope.provider, input: {} }] : [],
    fetch: async () => ({ status: "available", windows: [] }),
  });
  const first = { kind: "session", provider: "first", env: {} } as const;
  const second = { kind: "session", provider: "second", env: {} } as const;
  await registry.resolveTargetReports([first, second], { maxWaitMs: 100 });
  await registry.listReports({ reportIds: ["manual:second"], forceRefresh: true });
  now = 300_001;
  const results = await registry.resolveTargetReports(
    [Promise.resolve(first), Promise.resolve(second)],
    { maxWaitMs: 100 },
  );
  expect(results[1]).toMatchObject([{ entry: { report: { status: "available" } } }]);
});

test("fresh cached readings return while discovery refresh is slow", async () => {
  let now = 0;
  let discoveries = 0;
  let finish!: (value: unknown) => void;
  const registry = new UsageSourceRegistry(() => now);
  registry.register({
    id: "test",
    label: "Test",
    discover: async () =>
      ++discoveries === 1
        ? [{ key: "account", input: {} }]
        : new Promise((resolve) => {
            finish = resolve;
          }),
    fetch: async () => ({ status: "available", windows: [] }),
  });
  const scope = { kind: "session", provider: "test", env: {} } as const;
  await registry.resolveTargetReports([scope], { maxWaitMs: 100 });
  now = 60_001;
  const reading = registry.resolveTargetReports([scope], { maxWaitMs: 1000 });
  const returned = await Promise.race([
    reading.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 40)),
  ]);
  finish([{ key: "account", input: {} }]);
  await reading;
  expect(returned).toBe(true);
});

test("listReports streams fast sources before a slow source finishes discovery", async () => {
  let finishSlow!: (value: unknown) => void;
  const slowStarted = new Promise<void>((resolve) => {
    void resolve;
  });
  let markSlowStarted!: () => void;
  const slowDiscovering = new Promise<void>((resolve) => {
    markSlowStarted = resolve;
  });
  void slowStarted;

  const registry = new UsageSourceRegistry(Date.now, 300_000, { warn: () => {} });
  registry.register({
    id: "claude",
    label: "Claude",
    providers: ["claude"],
    discover: async () => [{ key: "native", label: "native@example.com", input: "/claude" }],
    fetch: async () => ({
      status: "available",
      windows: [{ id: "five_hour", label: "5-hour", usedPct: 22 }],
    }),
  });
  registry.register({
    id: "omp",
    label: "Oh My Pi",
    provider: "omp",
    providers: ["omp"],
    discover: () => {
      markSlowStarted();
      return new Promise((resolve) => {
        finishSlow = resolve;
      });
    },
    fetch: async () => ({ status: "available", windows: [] }),
  });

  const streamed: string[] = [];
  const listPromise = registry.listReports({
    onReport: (entry) => streamed.push(entry.id),
  });

  await slowDiscovering;
  await expect.poll(() => streamed, { timeout: 1_000 }).toEqual(["claude:native"]);

  finishSlow([
    {
      key: "acct",
      label: "Anthropic · broker@example.com",
      input: { accountKey: "acct" },
      report: { status: "available", windows: [{ id: "5h", label: "5 Hour", usedPct: 5 }] },
    },
  ]);

  const all = await listPromise;
  expect(streamed).toEqual(["claude:native", "omp:acct"]);
  expect(all.map((entry) => entry.id)).toEqual(["claude:native", "omp:acct"]);
});

test("failed discovery on a discovery-reported source preserves lastSuccessful without retrying fetch in the same list", async () => {
  let now = 1_000;
  let ompFetches = 0;
  let failDiscovery = false;

  const registry = new UsageSourceRegistry(() => now, 300_000, { warn: () => {} });
  registry.register({
    id: "claude",
    label: "Claude",
    providers: ["claude"],
    discover: async () => [{ key: "native", input: "/claude" }],
    fetch: async () => ({
      status: "available",
      windows: [{ id: "five_hour", label: "5-hour", usedPct: 12 }],
    }),
  });
  registry.register({
    id: "omp",
    label: "Oh My Pi",
    provider: "omp",
    providers: ["omp"],
    discover: async () => {
      if (failDiscovery) throw new Error("Oh My Pi usage command timed out.");
      return [
        {
          key: "acct",
          label: "Anthropic · alice@example.com",
          input: { accountKey: "acct" },
          report: {
            status: "available",
            windows: [{ id: "5h", label: "5 Hour", usedPct: 20 }],
          },
        },
      ];
    },
    fetch: async () => {
      ompFetches += 1;
      return { status: "available", windows: [] };
    },
  });

  // Initial warm list discovers both reports cleanly without calling omp.fetch.
  const initial = await registry.listReports();
  expect(initial.map((entry) => [entry.id, entry.report.status])).toEqual([
    ["claude:native", "available"],
    ["omp:acct", "available"],
  ]);
  expect(ompFetches).toBe(0);

  // Expire cache and fail OMP discovery: listReports preserves OMP with lastSuccessful and
  // reports the discovery error directly without retrying omp.fetch in the same request.
  now += 400_000;
  failDiscovery = true;
  const duringFailure = await registry.listReports();
  expect(ompFetches).toBe(0);
  expect(duringFailure.find((entry) => entry.id === "claude:native")?.report.status).toBe(
    "available",
  );
  const ompDuringFailure = duringFailure.find((entry) => entry.id === "omp:acct");
  expect(ompDuringFailure?.report).toEqual({
    status: "error",
    error: "Oh My Pi usage command timed out.",
  });
  expect(ompDuringFailure?.lastSuccessful?.report).toMatchObject({
    status: "available",
    windows: [expect.objectContaining({ id: "5h", usedPct: 20 })],
  });
});

test("failed discovery after an agent model switch does not reuse the previous model account", async () => {
  let model = "anthropic/claude-opus-4-6";
  let failDiscovery = false;

  const registry = new UsageSourceRegistry(
    Date.now,
    300_000,
    { warn: () => {} },
    {
      hasAgent: (id) => id === "agent-1",
      usageSession: (id) =>
        id === "agent-1" ? { provider: "omp", model, env: {}, sessionKey: "session-1" } : null,
    },
  );
  registry.register({
    id: "omp",
    label: "Oh My Pi",
    provider: "omp",
    providers: ["omp"],
    discover: async (scope) => {
      if (scope.kind !== "session") return [];
      if (failDiscovery) throw new Error("Broker unavailable");
      const key = scope.model === "openai-codex/gpt-5.4" ? "codex" : "claude";
      return [
        {
          key,
          input: { key },
          report: {
            status: "available",
            windows: [{ id: "5h", label: "5 Hour", usedPct: 10 }],
          },
        },
      ];
    },
    fetch: async () => ({ status: "available", windows: [] }),
  });

  expect((await registry.listReports({ agentId: "agent-1" })).map((entry) => entry.id)).toEqual([
    "omp:claude",
  ]);

  // Switch model to Codex and fail broker discovery: must NOT return the old Anthropic account.
  model = "openai-codex/gpt-5.4";
  failDiscovery = true;
  expect(await registry.listReports({ agentId: "agent-1", forceRefresh: true })).toEqual([]);
  expect(await registry.listReports()).toEqual([]);
});

test("overlapping agent usage lookups across a model switch do not erase the newer session reports", async () => {
  let model = "anthropic/claude-opus-4-6";
  let releaseOldRequest!: (value: unknown) => void;
  let holdOldDiscovery = false;
  let fetches = 0;

  const registry = new UsageSourceRegistry(
    Date.now,
    300_000,
    { warn: () => {} },
    {
      hasAgent: (id) => id === "agent-1",
      usageSession: (id) =>
        id === "agent-1" ? { provider: "omp", model, env: {}, sessionKey: "session-1" } : null,
    },
  );
  registry.register({
    id: "omp",
    label: "Oh My Pi",
    provider: "omp",
    providers: ["omp"],
    discover: async (scope) => {
      if (scope.kind !== "session") return [];
      if (holdOldDiscovery && scope.model === "anthropic/claude-opus-4-6") {
        return new Promise((resolve) => {
          releaseOldRequest = resolve;
        });
      }
      const key = scope.model === "openai-codex/gpt-5.4" ? "codex" : "claude";
      return [
        {
          key,
          input: { key },
          report: {
            status: "available",
            windows: [{ id: "5h", label: "5 Hour", usedPct: key === "codex" ? 45 : 10 }],
          },
        },
      ];
    },
    fetch: async () => {
      fetches += 1;
      return {
        status: "available",
        windows: [{ id: "5h", label: "5 Hour", usedPct: 45 }],
      };
    },
  });

  // Seed initial byAgent entry on model 1.
  const first = await registry.listReports({ agentId: "agent-1" });
  expect(first.map((entry) => entry.id)).toEqual(["omp:claude"]);

  // Start request A on model 1 (held), switch to model 2, complete request B, then settle A.
  holdOldDiscovery = true;
  const staleRequestA = registry.listReports({ agentId: "agent-1" });
  model = "openai-codex/gpt-5.4";
  const newerRequestB = await registry.listReports({ agentId: "agent-1" });
  expect(newerRequestB.map((entry) => entry.id)).toEqual(["omp:codex"]);

  releaseOldRequest([{ key: "claude", input: { key: "claude" } }]);
  expect(await staleRequestA).toEqual([]);

  // Targeted lookup for model 2's report must still find the cached report without being erased by A.
  const targeted = await registry.listReports({ reportIds: ["omp:codex"] });
  expect(targeted.map((entry) => entry.id)).toEqual(["omp:codex"]);
  expect(fetches).toBe(0);
});

test("per-source cacheTtlMs overrides the default registry TTL without affecting other sources", async () => {
  let now = 0;
  let fastFetches = 0;
  let slowFetches = 0;
  const registry = new UsageSourceRegistry(() => now, 300_000);
  registry.register(
    source({
      id: "fast",
      discover: async () => [{ key: "acct", input: {} }],
      fetch: async () => {
        fastFetches += 1;
        return { status: "available", windows: [] };
      },
    }),
  );
  registry.register({
    ...source({
      id: "slow",
      discover: async () => [{ key: "acct", input: {} }],
      fetch: async () => {
        slowFetches += 1;
        return { status: "available", windows: [] };
      },
    }),
    cacheTtlMs: 900_000,
  });

  await registry.listReports();
  expect({ fastFetches, slowFetches }).toEqual({ fastFetches: 1, slowFetches: 1 });

  now = 300_000;
  await registry.listReports();
  expect({ fastFetches, slowFetches }).toEqual({ fastFetches: 2, slowFetches: 1 });

  now = 899_999;
  await registry.listReports();
  expect({ fastFetches, slowFetches }).toEqual({ fastFetches: 3, slowFetches: 1 });

  now = 900_000;
  await registry.listReports();
  expect({ fastFetches, slowFetches }).toEqual({ fastFetches: 3, slowFetches: 2 });

  // Explicit forceRefresh still bypasses the longer per-source TTL.
  await registry.listReports({ reportIds: ["slow:acct"], forceRefresh: true });
  expect(slowFetches).toBe(3);
});

test("scheduled retryAt failures stay calm and available for 30m with cached data, then promote to error without an extra vendor call", async () => {
  const MIN = 60_000;
  let now = Date.parse("2026-12-07T08:00:00.000Z");
  let fetches = 0;
  let nextResult: unknown = {
    status: "available",
    windows: [{ id: "five_hour", label: "Session", usedPct: 20, remainingPct: 80, tone: "ok" }],
  };
  const registry = new UsageSourceRegistry(() => now, 300_000);
  registry.register({
    ...source({
      id: "claude",
      discover: async () => [{ key: "acct", input: {} }],
      fetch: async () => {
        fetches += 1;
        return nextResult;
      },
    }),
    cacheTtlMs: 15 * MIN,
  });

  const readOne = async (options?: Parameters<UsageSourceRegistry["listReports"]>[0]) => {
    const [entry] = await registry.listReports(options);
    expect(entry).toBeDefined();
    return entry!;
  };

  const t0 = now;
  const initial = await readOne();
  expect(initial.report.status).toBe("available");
  expect(initial.successfulAt).toBe(new Date(t0).toISOString());
  expect(initial.refreshDeferred).toBeUndefined();
  expect(fetches).toBe(1);

  // 15m: first 429 (+5m wait -> t0 + 20m). Stays available with honest successfulAt + refreshDeferred.
  now = t0 + 15 * MIN;
  const retry1 = new Date(t0 + 20 * MIN).toISOString();
  nextResult = { status: "error", error: "Rate limited by Claude.", retryAt: retry1 };
  const deferred1 = await readOne();
  expect(fetches).toBe(2);
  expect(deferred1).toMatchObject({
    fetchedAt: new Date(t0 + 15 * MIN).toISOString(),
    successfulAt: new Date(t0).toISOString(),
    refreshDeferred: { reason: "Rate limited by Claude.", retryAt: retry1 },
    report: {
      status: "available",
      windows: [{ id: "five_hour", usedPct: 20 }],
    },
  });
  expect(deferred1.lastSuccessful).toBeUndefined();
  expect(deferred1.loginErrors).toBeUndefined();

  // Polling before retry1 serves cache without calling vendor.
  now = t0 + 17 * MIN;
  await registry.listReports();
  expect(fetches).toBe(2);

  // Explicit Refresh during cooldown reaches source (which returns same retryAt) and stays deferred.
  now = t0 + 18 * MIN;
  const forced = await readOne({ reportIds: ["claude:acct"], forceRefresh: true });
  expect(fetches).toBe(3);
  expect(forced.report.status).toBe("available");
  expect(forced.fetchedAt).toBe(new Date(t0 + 18 * MIN).toISOString());
  expect(forced.successfulAt).toBe(new Date(t0).toISOString());
  expect(forced.refreshDeferred).toEqual({ reason: "Rate limited by Claude.", retryAt: retry1 });

  // 20m: second 429 (+15m wait -> t0 + 35m). Elapsed from backoffStartedAt (15m) is 5m < 30m.
  now = t0 + 20 * MIN;
  const retry2 = new Date(t0 + 35 * MIN).toISOString();
  nextResult = { status: "error", error: "Rate limited by Claude.", retryAt: retry2 };
  const deferred2 = await readOne();
  expect(fetches).toBe(4);
  expect(deferred2.report.status).toBe("available");
  expect(deferred2.refreshDeferred).toEqual({
    reason: "Rate limited by Claude.",
    retryAt: retry2,
  });

  // 35m: third 429 (+30m wait -> t0 + 65m). Elapsed is 20m < 30m, so still transient at 35m.
  now = t0 + 35 * MIN;
  const retry3 = new Date(t0 + 65 * MIN).toISOString();
  nextResult = { status: "error", error: "Rate limited by Claude.", retryAt: retry3 };
  const deferred3 = await readOne();
  expect(fetches).toBe(5);
  expect(deferred3.report.status).toBe("available");
  expect(deferred3.refreshDeferred).toEqual({
    reason: "Rate limited by Claude.",
    retryAt: retry3,
  });

  // 44m59s (29m59s since backoffStartedAt): still transient, no extra vendor call.
  now = t0 + 45 * MIN - 1_000;
  const stillDeferred = await readOne();
  expect(fetches).toBe(5);
  expect(stillDeferred.report.status).toBe("available");
  expect(stillDeferred.refreshDeferred).toBeDefined();

  // 45m (30m since backoffStartedAt, while retry3 is still 20m away): promotes to error WITHOUT calling vendor!
  now = t0 + 45 * MIN;
  const sustained = await readOne();
  expect(fetches).toBe(5);
  expect(sustained).toMatchObject({
    report: { status: "error", error: "Rate limited by Claude.", retryAt: retry3 },
    lastSuccessful: {
      fetchedAt: new Date(t0).toISOString(),
      report: { status: "available", windows: [{ id: "five_hour", usedPct: 20 }] },
    },
  });
  expect(sustained.refreshDeferred).toBeUndefined();

  // Still waits until retry3 before calling vendor again.
  now = t0 + 65 * MIN - 1_000;
  await registry.listReports();
  expect(fetches).toBe(5);

  // 65m: vendor recovers -> available without refreshDeferred, backoff reset.
  now = t0 + 65 * MIN;
  nextResult = {
    status: "available",
    windows: [{ id: "five_hour", label: "Session", usedPct: 45, remainingPct: 55, tone: "ok" }],
  };
  const recovered = await readOne();
  expect(fetches).toBe(6);
  expect(recovered.report).toMatchObject({
    status: "available",
    windows: [{ id: "five_hour", usedPct: 45 }],
  });
  expect(recovered.refreshDeferred).toBeUndefined();
  expect(recovered.successfulAt).toBe(new Date(t0 + 65 * MIN).toISOString());

  // 80m: a later 429 starts a fresh 30m transient window.
  now = t0 + 80 * MIN;
  const retry4 = new Date(t0 + 85 * MIN).toISOString();
  nextResult = { status: "error", error: "Rate limited by Claude.", retryAt: retry4 };
  const freshDeferred = await readOne();
  expect(fetches).toBe(7);
  expect(freshDeferred.report.status).toBe("available");
  expect(freshDeferred.refreshDeferred).toEqual({
    reason: "Rate limited by Claude.",
    retryAt: retry4,
  });
});

test("unscheduled errors (no retryAt) emit error immediately even with cached data", async () => {
  let now = 0;
  let nextResult: unknown = {
    status: "available",
    windows: [{ id: "five_hour", label: "Session", usedPct: 20, remainingPct: 80 }],
  };
  const registry = new UsageSourceRegistry(() => now, 300_000);
  registry.register(
    source({
      id: "claude",
      discover: async () => [{ key: "acct", input: {} }],
      fetch: async () => nextResult,
    }),
  );

  await registry.listReports();
  now = 300_000;
  nextResult = { status: "error", error: "Claude usage API returned 500" };
  const [failed] = await registry.listReports();
  expect(failed?.report).toEqual({ status: "error", error: "Claude usage API returned 500" });
  expect(failed?.refreshDeferred).toBeUndefined();
  expect(failed?.lastSuccessful?.report.windows[0]?.usedPct).toBe(20);
});

test("observeUsage keeps updating windows during transient backoff and sustained error without clearing backoff or calling other sources", async () => {
  const MIN = 60_000;
  let now = Date.parse("2026-12-07T08:00:00.000Z");
  const t0 = now;
  const discoveredScopes: Array<{ sourceId: string; scope: unknown }> = [];
  let nextResult: unknown = {
    status: "available",
    windows: [
      { id: "five_hour", label: "Session", usedPct: 10, remainingPct: 90, tone: "ok" },
      { id: "weekly", label: "Weekly", usedPct: 30, remainingPct: 70, tone: "ok" },
    ],
  };

  const registry = new UsageSourceRegistry(
    () => now,
    300_000,
    { warn: () => {} },
    {
      hasAgent: (id) => id === "claude-agent",
      usageSession: (id) =>
        id === "claude-agent"
          ? { provider: "claude", env: { HOME: "/work" }, sessionKey: "session-1" }
          : null,
    },
  );
  registry.register({
    id: "claude",
    label: "Claude",
    discover: async (scope) => {
      discoveredScopes.push({ sourceId: "claude", scope });
      return [{ key: "work", input: "work" }];
    },
    fetch: async () => nextResult,
  });
  registry.register({
    id: "other",
    label: "Other",
    discover: async (scope) => {
      discoveredScopes.push({ sourceId: "other", scope });
      return [];
    },
    fetch: async () => ({ status: "available", windows: [] }),
  });

  const announced: UsageReportEntry[] = [];
  registry.subscribe((entry) => announced.push(entry));

  // Before any report is cached, observeUsage does not even call discover.
  await registry.observeUsage("claude-agent", {
    sourceId: "claude",
    windows: [{ id: "five_hour", label: "Session", usedPct: 15, remainingPct: 85 }],
  });
  expect(discoveredScopes).toEqual([]);

  // Seed initial report.
  await registry.listReports();
  discoveredScopes.length = 0;

  // Enter transient backoff at t0 + 5m (retryAt at t0 + 50m so 30m grace expires before retryAt).
  now = t0 + 5 * MIN;
  const retryAt = new Date(t0 + 50 * MIN).toISOString();
  nextResult = { status: "error", error: "Rate limited by Claude.", retryAt };
  const [deferred] = await registry.listReports();
  expect(deferred?.report.status).toBe("available");
  expect(deferred?.refreshDeferred).toEqual({ reason: "Rate limited by Claude.", retryAt });
  discoveredScopes.length = 0;

  // Live observation during transient backoff: routes offline ONLY to claude, updates bars, keeps refreshDeferred.
  now = t0 + 10 * MIN;
  await registry.observeUsage("claude-agent", {
    sourceId: "claude",
    windows: [{ id: "five_hour", label: "Session", usedPct: 42, remainingPct: 58, tone: "ok" }],
  });
  expect(discoveredScopes).toEqual([
    {
      sourceId: "claude",
      scope: {
        kind: "session",
        provider: "claude",
        model: undefined,
        env: { HOME: "/work" },
        launch: undefined,
        offline: true,
      },
    },
  ]);
  expect(announced).toHaveLength(1);
  expect(announced[0]).toMatchObject({
    id: "claude:work",
    fetchedAt: new Date(t0 + 10 * MIN).toISOString(),
    successfulAt: new Date(t0 + 10 * MIN).toISOString(),
    refreshDeferred: { reason: "Rate limited by Claude.", retryAt },
    report: {
      status: "available",
      windows: [
        { id: "five_hour", usedPct: 42 },
        { id: "weekly", usedPct: 30 },
      ],
    },
  });

  // 30m after backoffStartedAt (t0 + 35m): promotes to sustained error WITH the observed 42% retained!
  now = t0 + 35 * MIN;
  const [sustained] = await registry.listReports();
  expect(sustained?.report).toEqual({ status: "error", error: "Rate limited by Claude.", retryAt });
  expect(sustained?.lastSuccessful).toMatchObject({
    fetchedAt: new Date(t0 + 10 * MIN).toISOString(),
    report: {
      status: "available",
      windows: [
        { id: "five_hour", usedPct: 42 },
        { id: "weekly", usedPct: 30 },
      ],
    },
  });

  // Live observation during sustained error: updates lastSuccessful and announces, keeping error status.
  now = t0 + 40 * MIN;
  await registry.observeUsage("claude-agent", {
    sourceId: "claude",
    windows: [{ id: "five_hour", label: "Session", usedPct: 68, remainingPct: 32, tone: "ok" }],
  });
  expect(announced).toHaveLength(2);
  expect(announced[1]).toMatchObject({
    id: "claude:work",
    fetchedAt: new Date(t0 + 40 * MIN).toISOString(),
    report: { status: "error", error: "Rate limited by Claude.", retryAt },
    lastSuccessful: {
      fetchedAt: new Date(t0 + 40 * MIN).toISOString(),
      report: {
        status: "available",
        windows: [
          { id: "five_hour", usedPct: 68 },
          { id: "weekly", usedPct: 30 },
        ],
      },
    },
  });
});

test("observeUsage promotes an elapsed transient backoff to error without waiting for another listReports call", async () => {
  const MIN = 60_000;
  let now = Date.parse("2026-12-07T08:00:00.000Z");
  const t0 = now;
  let nextResult: unknown = {
    status: "available",
    windows: [{ id: "five_hour", label: "Session", usedPct: 12, remainingPct: 88, tone: "ok" }],
  };
  const registry = new UsageSourceRegistry(
    () => now,
    300_000,
    { warn: () => {} },
    {
      hasAgent: (id) => id === "claude-agent",
      usageSession: (id) =>
        id === "claude-agent"
          ? { provider: "claude", env: { HOME: "/work" }, sessionKey: "session-1" }
          : null,
    },
  );
  registry.register({
    id: "claude",
    label: "Claude",
    discover: async () => [{ key: "work", input: "work" }],
    fetch: async () => nextResult,
  });

  const announced: UsageReportEntry[] = [];
  registry.subscribe((entry) => announced.push(entry));

  await registry.listReports();

  // Enter transient backoff with retryAt 60m away.
  now = t0 + 5 * MIN;
  const retryAt = new Date(t0 + 65 * MIN).toISOString();
  nextResult = { status: "error", error: "Rate limited by Claude.", retryAt };
  const [deferred] = await registry.listReports();
  expect(deferred?.report.status).toBe("available");
  expect(deferred?.refreshDeferred).toEqual({ reason: "Rate limited by Claude.", retryAt });

  // 31m into cooldown, without calling listReports(), a live observation arrives -> must promote
  // to error immediately and announce the error with the live reading in lastSuccessful.
  now = t0 + 36 * MIN;
  await registry.observeUsage("claude-agent", {
    sourceId: "claude",
    windows: [{ id: "five_hour", label: "Session", usedPct: 55, remainingPct: 45, tone: "ok" }],
  });
  expect(announced).toHaveLength(1);
  expect(announced[0]).toMatchObject({
    id: "claude:work",
    fetchedAt: new Date(t0 + 36 * MIN).toISOString(),
    report: { status: "error", error: "Rate limited by Claude.", retryAt },
    lastSuccessful: {
      fetchedAt: new Date(t0 + 36 * MIN).toISOString(),
      report: { status: "available", windows: [{ id: "five_hour", usedPct: 55 }] },
    },
  });
  expect(announced[0]?.refreshDeferred).toBeUndefined();
});

test("grace-deadline timer promotes and announces a sustained error even when no polls or observations arrive", async () => {
  vi.useFakeTimers();
  try {
    const MIN = 60_000;
    const t0 = Date.parse("2026-12-07T08:00:00.000Z");
    vi.setSystemTime(t0);
    let fetches = 0;
    let nextResult: unknown = {
      status: "available",
      windows: [{ id: "five_hour", label: "Session", usedPct: 12, remainingPct: 88, tone: "ok" }],
    };
    const registry = new UsageSourceRegistry(() => Date.now(), 300_000);
    registry.register({
      id: "claude",
      label: "Claude",
      discover: async () => [{ key: "work", input: "work" }],
      fetch: async () => {
        fetches += 1;
        return nextResult;
      },
    });
    const announced: UsageReportEntry[] = [];
    registry.subscribe((entry) => announced.push(entry));

    await registry.listReports();
    vi.advanceTimersByTime(5 * MIN);
    const retryAt = new Date(Date.now() + 60 * MIN).toISOString();
    nextResult = { status: "error", error: "Rate limited by Claude.", retryAt };
    const [deferred] = await registry.listReports();
    expect(deferred?.report.status).toBe("available");
    expect(fetches).toBe(2);

    // Advance 30m with no polls and no live observations: timer promotes and announces without fetching.
    vi.advanceTimersByTime(30 * MIN);
    expect(fetches).toBe(2);
    expect(announced).toHaveLength(1);
    expect(announced[0]).toMatchObject({
      id: "claude:work",
      report: { status: "error", error: "Rate limited by Claude.", retryAt },
      lastSuccessful: {
        report: { status: "available", windows: [{ id: "five_hour", usedPct: 12 }] },
      },
    });
    expect(announced[0]?.refreshDeferred).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

test("grace-deadline timer still promotes and announces when retryAt precedes the 30m deadline and no poll runs", async () => {
  vi.useFakeTimers();
  try {
    const MIN = 60_000;
    const t0 = Date.parse("2026-12-07T08:00:00.000Z");
    vi.setSystemTime(t0);
    let nextResult: unknown = {
      status: "available",
      windows: [{ id: "five_hour", label: "Session", usedPct: 12, remainingPct: 88, tone: "ok" }],
    };
    const registry = new UsageSourceRegistry(() => Date.now(), 300_000);
    registry.register({
      id: "claude",
      label: "Claude",
      discover: async () => [{ key: "work", input: "work" }],
      fetch: async () => nextResult,
    });
    const announced: UsageReportEntry[] = [];
    registry.subscribe((entry) => announced.push(entry));

    await registry.listReports();
    vi.advanceTimersByTime(5 * MIN);
    // First-strike retry 6m out (< 30m grace window), then no polls arrive.
    const retryAt = new Date(Date.now() + 6 * MIN).toISOString();
    nextResult = { status: "error", error: "Rate limited by Claude.", retryAt };
    const [deferred] = await registry.listReports();
    expect(deferred?.report.status).toBe("available");

    vi.advanceTimersByTime(30 * MIN);
    expect(announced).toHaveLength(1);
    expect(announced[0]?.report).toEqual({
      status: "error",
      error: "Rate limited by Claude.",
      retryAt,
    });
  } finally {
    vi.useRealTimers();
  }
});

test("an empty offline discovery miss is retried once online discovery identifies the account", async () => {
  let now = Date.parse("2026-12-07T08:00:00.000Z");
  let verifiedOnline = false;
  const registry = new UsageSourceRegistry(
    () => now,
    300_000,
    { warn: () => {} },
    {
      hasAgent: (id) => id === "agent-1",
      usageSession: (id) =>
        id === "agent-1"
          ? { provider: "claude", env: { HOME: "/work" }, sessionKey: "session-1" }
          : null,
    },
  );
  registry.register({
    id: "claude",
    label: "Claude",
    discover: async (scope) => {
      if (scope.kind === "session" && scope.offline && !verifiedOnline) return [];
      return [{ key: "new-acct", input: "new-acct" }];
    },
    fetch: async () => ({
      status: "available",
      windows: [{ id: "five_hour", label: "Session", usedPct: 12, remainingPct: 88, tone: "ok" }],
    }),
  });
  const announced: UsageReportEntry[] = [];
  registry.subscribe((entry) => announced.push(entry));

  // Initial host poll caches the new account; simulate offline miss before online verification.
  await registry.listReports();
  await registry.observeUsage("agent-1", {
    sourceId: "claude",
    windows: [{ id: "five_hour", label: "Session", usedPct: 40, remainingPct: 60, tone: "ok" }],
  });
  expect(announced).toEqual([]);

  // Once online discovery verifies the token, the next live observation from the same agent succeeds.
  verifiedOnline = true;
  now += 60_000;
  await registry.observeUsage("agent-1", {
    sourceId: "claude",
    windows: [
      { id: "five_hour", label: "Session", usedPct: 90, remainingPct: 10, tone: "warning" },
    ],
  });
  expect(announced).toHaveLength(1);
  expect(announced[0]).toMatchObject({
    id: "claude:new-acct",
    report: { status: "available", windows: [{ id: "five_hour", usedPct: 90 }] },
  });
});

test("an agent login's promoted error does not broadcast over a healthy multi-login host report for the same account", async () => {
  vi.useFakeTimers();
  try {
    const MIN = 60_000;
    const t0 = Date.parse("2026-12-07T08:00:00.000Z");
    vi.setSystemTime(t0);
    let loginAFailing = false;
    const registry = new UsageSourceRegistry(
      () => Date.now(),
      300_000,
      { warn: () => {} },
      {
        hasAgent: (id) => id === "agent-1",
        usageSession: (id) =>
          id === "agent-1"
            ? { provider: "claude", env: { HOME: "/work" }, sessionKey: "session-1" }
            : null,
      },
    );
    registry.register({
      id: "claude",
      label: "Claude",
      discover: async (scope) =>
        scope.kind === "global"
          ? [
              { key: "acct", input: "login-a", harness: "Claude" },
              { key: "acct", input: "login-b", harness: "Pi" },
            ]
          : [{ key: "acct", input: "login-a", harness: "Claude" }],
      fetch: async (input) => {
        if (input === "login-a" && loginAFailing) {
          return {
            status: "error",
            error: "Rate limited by Claude.",
            retryAt: new Date(Date.now() + 60 * MIN).toISOString(),
          };
        }
        return {
          status: "available",
          windows: [
            { id: "five_hour", label: "Session", usedPct: 20, remainingPct: 80, tone: "ok" },
          ],
        };
      },
    });
    const announced: UsageReportEntry[] = [];
    registry.subscribe((entry) => announced.push(entry));

    // Seed both host (login-a + login-b) and agent (login-a only) caches while healthy.
    await registry.listReports();
    await registry.listReports({ agentId: "agent-1" });

    // Login A starts failing; host falls back to Login B (healthy), agent enters cooldown.
    vi.advanceTimersByTime(5 * MIN);
    loginAFailing = true;
    const [hostReport] = await registry.listReports();
    const [agentReport] = await registry.listReports({ agentId: "agent-1" });
    expect(hostReport?.report.status).toBe("available");
    expect(hostReport?.refreshDeferred).toBeUndefined();
    expect(agentReport?.report.status).toBe("available");
    expect(agentReport?.refreshDeferred).toBeDefined();

    // After 30m, agent's grace timer promotes agent's cache entry to error, but must NOT broadcast
    // an error that would clobber the healthy host report.
    vi.advanceTimersByTime(30 * MIN);
    expect(announced).toEqual([]);
    const [agentAfterGrace] = await registry.listReports({ agentId: "agent-1" });
    expect(agentAfterGrace?.report.status).toBe("error");
  } finally {
    vi.useRealTimers();
  }
});

test("grace-deadline timer does not race an in-flight refresh and stamp a newer error over its success", async () => {
  vi.useFakeTimers();
  try {
    const MIN = 60_000;
    const t0 = Date.parse("2026-12-07T08:00:00.000Z");
    vi.setSystemTime(t0);
    let mode: "initial" | "deferred" | "slow-success" = "initial";
    let resolveSlowFetch!: (value: unknown) => void;
    const registry = new UsageSourceRegistry(() => Date.now(), 300_000);
    registry.register({
      id: "claude",
      label: "Claude",
      discover: async () => [{ key: "work", input: "work" }],
      fetch: async () => {
        if (mode === "initial") {
          return {
            status: "available",
            windows: [{ id: "five_hour", label: "Session", usedPct: 12, remainingPct: 88 }],
          };
        }
        if (mode === "deferred") {
          return {
            status: "error",
            error: "Rate limited by Claude.",
            retryAt: new Date(Date.now() + 6 * MIN).toISOString(),
          };
        }
        return new Promise((resolve) => {
          resolveSlowFetch = resolve;
        });
      },
    });
    const announced: UsageReportEntry[] = [];
    registry.subscribe((entry) => announced.push(entry));

    await registry.listReports();
    vi.advanceTimersByTime(5 * MIN);
    mode = "deferred";
    const [deferred] = await registry.listReports();
    expect(deferred?.report.status).toBe("available");

    // Start a refresh 1 second before the 30m grace deadline.
    vi.advanceTimersByTime(30 * MIN - 1_000);
    mode = "slow-success";
    const inFlight = registry.listReports({ reportIds: ["claude:work"], forceRefresh: true });

    // Grace deadline passes while the refresh is still waiting on the vendor.
    vi.advanceTimersByTime(2_000);
    expect(announced).toEqual([]);

    // Refresh succeeds; no promoted error overwrote it or raced ahead with a newer fetchedAt.
    resolveSlowFetch({
      status: "available",
      windows: [{ id: "five_hour", label: "Session", usedPct: 25, remainingPct: 75 }],
    });
    const [recovered] = await inFlight;
    expect(recovered?.report).toMatchObject({
      status: "available",
      windows: [{ id: "five_hour", usedPct: 25 }],
    });
    expect(recovered?.refreshDeferred).toBeUndefined();
    expect(announced).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

test("deduplicates concurrent shared-scope discovery and respects discoveryTtlMs, empty negative cache, and forceRefresh", async () => {
  let now = 10_000;
  let discoverCount = 0;
  let globalAvailable = false;
  let resolveSlowDiscover: (() => void) | null = null;

  const registry = new UsageSourceRegistry(
    () => now,
    300_000,
    undefined,
    undefined,
    20_000,
    60_000,
  );

  registry.register(
    source({
      id: "omp",
      provider: "omp",
      discover: async () => {
        discoverCount += 1;
        if (resolveSlowDiscover) {
          await new Promise<void>((resolve) => {
            resolveSlowDiscover = resolve;
          });
        }
        return globalAvailable ? [{ key: "acct", input: { id: "acct" } }] : [];
      },
      fetch: async () => ({ status: "available", windows: [] }),
    }),
  );

  // Concurrent calls coalesce into a single discover() call and cache empty (negative) results.
  let releasePending!: () => void;
  resolveSlowDiscover = () => {};
  const gate = new Promise<void>((resolve) => {
    releasePending = resolve;
  });
  registry.unregister("omp");
  registry.register(
    source({
      id: "omp",
      provider: "omp",
      discover: async () => {
        discoverCount += 1;
        await gate;
        return globalAvailable ? [{ key: "acct", input: { id: "acct" } }] : [];
      },
      fetch: async () => ({ status: "available", windows: [] }),
    }),
  );

  const first = registry.listReports();
  const second = registry.listReports();
  await expect.poll(() => discoverCount).toBe(1);
  releasePending();
  await expect(Promise.all([first, second])).resolves.toEqual([[], []]);

  // Empty result stays cached within discoveryTtlMs even if binary becomes available.
  globalAvailable = true;
  now += 30_000;
  await expect(registry.listReports()).resolves.toEqual([]);
  expect(discoverCount).toBe(1);

  // forceRefresh: true bypasses the cached discovery immediately.
  const forced = await registry.listReports({ forceRefresh: true });
  expect(forced).toHaveLength(1);
  expect(discoverCount).toBe(2);

  // Cached non-empty discovery persists inside TTL and expires after TTL.
  now += 30_000;
  await registry.listReports();
  expect(discoverCount).toBe(2);
  now += 35_000;
  await registry.listReports();
  expect(discoverCount).toBe(3);

  // invalidateDiscovery clears cached discovery before TTL expires.
  registry.invalidateDiscovery("omp");
  await registry.listReports();
  expect(discoverCount).toBe(4);
});

test("in-flight normal discovery cannot overwrite a newer forceRefresh result", async () => {
  let now = 10_000;
  let releaseOld!: () => void;
  let callIndex = 0;

  const registry = new UsageSourceRegistry(
    () => now,
    300_000,
    undefined,
    undefined,
    20_000,
    60_000,
  );
  registry.register(
    source({
      id: "omp",
      provider: "omp",
      discover: async () => {
        callIndex += 1;
        if (callIndex === 1) {
          await new Promise<void>((resolve) => {
            releaseOld = resolve;
          });
          return [{ key: "stale", input: { id: "stale" } }];
        }
        return [{ key: "fresh", input: { id: "fresh" } }];
      },
      fetch: async () => ({ status: "available", windows: [] }),
    }),
  );

  const staleRequest = registry.listReports();
  const forcedReports = await registry.listReports({ forceRefresh: true });
  expect(forcedReports.map((entry) => entry.id)).toEqual(["omp:fresh"]);

  releaseOld();
  const staleReports = await staleRequest;
  expect(staleReports.map((entry) => entry.id)).toEqual(["omp:stale"]);

  // Cache must still hold the forced result, not the late-resolving stale result.
  const cachedReports = await registry.listReports();
  expect(cachedReports.map((entry) => entry.id)).toEqual(["omp:fresh"]);
  expect(callIndex).toBe(2);
});

test("concurrent forceRefresh discoveries share one forced probe", async () => {
  let now = 10_000;
  let releaseOld!: () => void;
  const oldGate = new Promise<void>((resolve) => {
    releaseOld = resolve;
  });
  let releaseForced!: () => void;
  const forcedGate = new Promise<void>((resolve) => {
    releaseForced = resolve;
  });
  let callIndex = 0;

  const registry = new UsageSourceRegistry(
    () => now,
    300_000,
    undefined,
    undefined,
    20_000,
    60_000,
  );
  registry.register(
    source({
      id: "omp",
      provider: "omp",
      discover: async () => {
        callIndex += 1;
        if (callIndex === 1) {
          await oldGate;
          return [{ key: "stale", input: { id: "stale" } }];
        }
        await forcedGate;
        return [{ key: `fresh-${callIndex}`, input: { id: `fresh-${callIndex}` } }];
      },
      fetch: async () => ({ status: "available", windows: [] }),
    }),
  );

  // Start a normal discovery that hangs, then launch two concurrent forceRefresh requests.
  const staleRequest = registry.listReports();
  const forcedOne = registry.listReports({ forceRefresh: true });
  const forcedTwo = registry.listReports({ forceRefresh: true });

  releaseForced();
  const [oneReports, twoReports] = await Promise.all([forcedOne, forcedTwo]);
  expect(oneReports.map((entry) => entry.id)).toEqual(["omp:fresh-2"]);
  expect(twoReports.map((entry) => entry.id)).toEqual(["omp:fresh-2"]);
  expect(callIndex).toBe(2);

  releaseOld();
  await staleRequest;
  const cachedReports = await registry.listReports();
  expect(cachedReports.map((entry) => entry.id)).toEqual(["omp:fresh-2"]);
  expect(callIndex).toBe(2);
});

test("refreshing an expired discoveryCache key at capacity does not evict an unrelated entry", async () => {
  let now = 0;
  const sessions = new Map<
    string,
    { sessionKey: string; provider: string; env: Record<string, string> }
  >();
  for (let i = 0; i < 256; i += 1) {
    sessions.set(`agent-${i}`, {
      sessionKey: `session-${i}`,
      provider: "omp",
      env: { AGENT_INDEX: String(i) },
    });
  }

  let discoverCountAgent0 = 0;
  const registry = new UsageSourceRegistry(
    () => now,
    300_000,
    undefined,
    {
      hasAgent: (id) => sessions.has(id),
      usageSession: (id) => sessions.get(id) ?? null,
    },
    20_000,
    100,
  );
  registry.register({
    id: "omp",
    label: "omp",
    providers: ["omp"],
    discover: async (scope) => {
      const idx = scope.kind === "session" ? scope.env.AGENT_INDEX : "host";
      if (idx === "0") {
        discoverCountAgent0 += 1;
      }
      return [{ key: `acct-${idx}`, input: { idx } }];
    },
    fetch: async () => ({ status: "available", windows: [] }),
  });

  // Insert agent-0 first (expires at 100), then agents 1..254 (expire at 150).
  await registry.listReports({ agentId: "agent-0" });
  now = 50;
  for (let i = 1; i < 255; i += 1) {
    await registry.listReports({ agentId: `agent-${i}` });
  }

  // At now=110, refresh expired agent-0 below capacity so it updates in place at position 0 (expires at 210),
  // then insert agent-255 to reach capacity 256.
  now = 110;
  await registry.listReports({ agentId: "agent-0" });
  await registry.listReports({ agentId: "agent-255" });
  expect(discoverCountAgent0).toBe(2);

  // At now=160, agent-1 (expired, expiresAt=150) refreshes while cache is at capacity (256),
  // and agent-0 at position 0 is still valid (expiresAt=210).
  now = 160;
  await registry.listReports({ agentId: "agent-1" });

  // Refreshing agent-1 must not have evicted unrelated valid agent-0.
  now = 170;
  await registry.listReports({ agentId: "agent-0" });
  expect(discoverCountAgent0).toBe(2);
});

test("declarative locatorEnvKeys and owner provider launch work for any provider without core vendor branches", async () => {
  const ownerScopes: UsageScope[] = [];
  const consumerScopes: UsageScope[] = [];
  const otherConsumerScopes: UsageScope[] = [];

  const registry = new UsageSourceRegistry(Date.now, 300_000, undefined, {
    hasAgent: () => false,
    usageSession: () => null,
    usageProviders: async () => ({
      environments: [
        {
          id: "acme-work",
          provider: "acme",
          label: "Acme (Work)",
          env: {
            HOME: "/home/alice",
            ACME_CONFIG_DIR: "/acme-work",
            OTHER_LOCATOR: "/other-dir",
            ACME_API_KEY: "secret-acme-key",
          },
          configuredEnvKeys: ["ACME_CONFIG_DIR", "OTHER_LOCATOR", "ACME_API_KEY"],
          launch: { command: "/opt/acme/bin/acme-cli", args: ["--acp"] },
        },
        {
          id: "acme-secret-only",
          provider: "acme",
          label: "Acme (Secret Only)",
          env: {
            HOME: "/home/alice",
            ACME_API_KEY: "secret-only",
          },
          configuredEnvKeys: ["ACME_API_KEY"],
          launch: { command: "/opt/acme/bin/acme-cli", args: ["--acp"] },
        },
      ],
      hostProviders: [],
    }),
  });

  registry.register({
    id: "acme-owner",
    label: "Acme Owner",
    provider: "acme",
    providers: ["acme"],
    locatorEnvKeys: ["ACME_CONFIG_DIR"],
    discover: async (scope) => {
      ownerScopes.push(scope);
      return [];
    },
    fetch: async () => ({ status: "available", windows: [] }),
  });

  registry.register({
    id: "acme-consumer",
    label: "Acme Consumer",
    providers: ["acme"],
    locatorEnvKeys: ["ACME_CONFIG_DIR"],
    discover: async (scope) => {
      consumerScopes.push(scope);
      return [];
    },
    fetch: async () => ({ status: "available", windows: [] }),
  });

  registry.register({
    id: "other-consumer",
    label: "Other Consumer",
    providers: ["acme"],
    locatorEnvKeys: ["OTHER_LOCATOR"],
    discover: async (scope) => {
      otherConsumerScopes.push(scope);
      return [];
    },
    fetch: async () => ({ status: "available", windows: [] }),
  });

  await registry.listReports();

  expect(ownerScopes).toEqual([
    { kind: "global" },
    {
      kind: "session",
      provider: "acme",
      env: { HOME: "/home/alice", ACME_CONFIG_DIR: "/acme-work" },
      instance: { id: "acme-work", label: "Acme (Work)" },
      launch: {
        command: "/opt/acme/bin/acme-cli",
        args: ["--acp"],
        env: {
          HOME: "/home/alice",
          ACME_CONFIG_DIR: "/acme-work",
          OTHER_LOCATOR: "/other-dir",
          ACME_API_KEY: "secret-acme-key",
        },
      },
    },
    {
      kind: "session",
      provider: "acme",
      env: {},
      instance: { id: "acme-secret-only", label: "Acme (Secret Only)" },
      launch: {
        command: "/opt/acme/bin/acme-cli",
        args: ["--acp"],
        env: {
          HOME: "/home/alice",
          ACME_API_KEY: "secret-only",
        },
      },
    },
  ]);

  expect(consumerScopes).toEqual([
    { kind: "global" },
    {
      kind: "session",
      provider: "acme",
      env: { HOME: "/home/alice", ACME_CONFIG_DIR: "/acme-work" },
      instance: { id: "acme-work", label: "Acme (Work)" },
    },
  ]);

  expect(otherConsumerScopes).toEqual([
    { kind: "global" },
    {
      kind: "session",
      provider: "acme",
      env: { HOME: "/home/alice", OTHER_LOCATOR: "/other-dir" },
      instance: { id: "acme-work", label: "Acme (Work)" },
    },
  ]);
});

function heldValue<T>() {
  let release!: (value: T) => void;
  let reached!: () => void;
  const released = new Promise<T>((resolve) => {
    release = resolve;
  });
  const arrived = new Promise<void>((resolve) => {
    reached = resolve;
  });
  return {
    release,
    arrived,
    /** Called by the code under test; resolves `arrived` and waits for `release`. */
    hold: () => {
      reached();
      return released;
    },
  };
}

function availableReport(planLabel: string) {
  return { status: "available" as const, planLabel, windows: [] };
}

test("invalidateProviders drops cached reports so the next list fetches fresh data", async () => {
  const registry = new UsageSourceRegistry(Date.now, 300_000);
  let planLabel = "Account A";
  let fetchCalls = 0;
  registry.register({
    id: "auth-linked",
    label: "Auth Linked",
    provider: "acme",
    discover: async () => [{ key: "default", input: {} }],
    fetch: async () => {
      fetchCalls += 1;
      return availableReport(planLabel);
    },
  });

  expect((await registry.listReports())[0]?.report).toMatchObject({ planLabel: "Account A" });
  planLabel = "Account B";
  registry.invalidateProviders(["acme"]);

  expect((await registry.listReports())[0]?.report).toMatchObject({ planLabel: "Account B" });
  expect(fetchCalls).toBe(2);
});

test("invalidateProviders ignores a fetch that started before the account changed", async () => {
  const registry = new UsageSourceRegistry(Date.now, 300_000);
  const staleFetch = heldValue<ReturnType<typeof availableReport>>();
  let fetchCalls = 0;
  registry.register({
    id: "auth-linked-race",
    label: "Auth Linked Race",
    provider: "acme",
    discover: async () => [{ key: "default", input: {} }],
    fetch: () => {
      fetchCalls += 1;
      return fetchCalls === 1 ? staleFetch.hold() : Promise.resolve(availableReport("Account B"));
    },
  });

  const staleList = registry.listReports();
  await staleFetch.arrived;
  registry.invalidateProviders(["acme"]);
  staleFetch.release(availableReport("Stale Account A"));
  await staleList;

  expect((await registry.listReports())[0]?.report).toMatchObject({ planLabel: "Account B" });
  expect(fetchCalls).toBe(2);
});

test("invalidateProviders discards accounts discovered before the account changed", async () => {
  const registry = new UsageSourceRegistry(Date.now, 300_000);
  const staleDiscovery = heldValue<Array<{ key: string; input: object; report?: unknown }>>();
  let discoveries = 0;
  let fetchCalls = 0;
  registry.register({
    id: "auth-linked-discovery",
    label: "Auth Linked Discovery",
    provider: "acme",
    discover: () => {
      discoveries += 1;
      return discoveries === 1
        ? staleDiscovery.hold()
        : Promise.resolve([{ key: "default", input: {} }]);
    },
    fetch: async () => {
      fetchCalls += 1;
      return availableReport("Account B");
    },
  });

  const list = registry.listReports();
  await staleDiscovery.arrived;
  registry.invalidateProviders(["acme"]);
  staleDiscovery.release([
    { key: "default", input: {}, report: availableReport("Stale Account A") },
  ]);
  const reports = await list;

  expect(reports[0]?.report).toMatchObject({ planLabel: "Account B" });
  expect(discoveries).toBe(2);
  expect(fetchCalls).toBe(1);
});

test("invalidateProviders keeps reports of sources tied to other providers", async () => {
  const registry = new UsageSourceRegistry(Date.now, 300_000);
  const fetches = { linked: 0, unrelated: 0 };
  registry.register({
    id: "linked",
    label: "Linked",
    provider: "acme",
    discover: async () => [{ key: "default", input: {} }],
    fetch: async () => {
      fetches.linked += 1;
      return { status: "available", planLabel: "Linked", windows: [] };
    },
  });
  registry.register({
    id: "unrelated",
    label: "Unrelated",
    provider: "other",
    discover: async () => [{ key: "default", input: {} }],
    fetch: async () => {
      fetches.unrelated += 1;
      return { status: "available", planLabel: "Unrelated", windows: [] };
    },
  });

  await registry.listReports();
  expect(fetches).toEqual({ linked: 1, unrelated: 1 });

  registry.invalidateProviders(["acme"]);
  await registry.listReports();

  expect(fetches).toEqual({ linked: 2, unrelated: 1 });
});

test("a targeted refresh after the account changed never fetches with the previous account's input", async () => {
  const registry = new UsageSourceRegistry(Date.now, 300_000);
  let account = "a";
  const fetchedInputs: unknown[] = [];
  registry.register({
    id: "switching",
    label: "Switching",
    provider: "acme",
    discover: async () => [{ key: "default", input: { account } }],
    fetch: async (input) => {
      fetchedInputs.push(input);
      return availableReport(`Account ${(input as { account: string }).account}`);
    },
  });

  await registry.listReports();
  account = "b";
  registry.invalidateProviders(["acme"]);

  expect(
    await registry.listReports({ reportIds: ["switching:default"], forceRefresh: true }),
  ).toEqual([]);
  expect(fetchedInputs).toEqual([{ account: "a" }]);

  expect((await registry.listReports())[0]?.report).toMatchObject({ planLabel: "Account b" });
  expect(fetchedInputs).toEqual([{ account: "a" }, { account: "b" }]);
});

// A source with one login on the host and one per configured home, as CLI usage sources behave.
function loginsByHome(input: {
  providerEnvironments: () => ProviderUsageEnvironment[];
  hostProviders?: () => HostUsageProvider[];
  now?: () => number;
}) {
  const scopes: UsageScope[] = [];
  const fetches: unknown[] = [];
  const registry = new UsageSourceRegistry(input.now ?? Date.now, 300_000, undefined, {
    hasAgent: () => false,
    usageSession: () => null,
    usageProviders: async () => ({
      environments: input.providerEnvironments(),
      hostProviders: input.hostProviders?.() ?? [],
    }),
  });
  registry.register({
    id: "acme",
    label: "Acme",
    provider: "acme",
    providers: ["acme", "other"],
    locatorEnvKeys: ["ACME_HOME"],
    discover: async (scope) => {
      scopes.push(scope);
      if (scope.kind === "global") return [{ key: "personal", input: "personal" }];
      const account = scope.env.ACME_HOME === "/work" ? "work" : "personal";
      return [{ key: account, input: account }];
    },
    fetch: async (login) => {
      fetches.push(login);
      return availableReport("Pro");
    },
  });
  return { registry, scopes, fetches };
}

function acmeInstance(id: string, label: string, home: string): ProviderUsageEnvironment {
  return { id, provider: "acme", label, env: { ACME_HOME: home } };
}

const stockAcme = { id: "acme", provider: "acme", label: "Acme" };

function boundInstances(reports: UsageReportEntry[]) {
  return reports.map((report) => [report.id, report.providerInstances]);
}

test("instances on different subscriptions get separate reports naming their own instance", async () => {
  const { registry } = loginsByHome({
    providerEnvironments: () => [acmeInstance("acme-work", "Acme (Work)", "/work")],
    hostProviders: () => [stockAcme],
  });

  expect(boundInstances(await registry.listReports())).toEqual([
    ["acme:personal", [{ id: "acme", label: "Acme" }]],
    ["acme:work", [{ id: "acme-work", label: "Acme (Work)" }]],
  ]);
});

test("instances sharing a subscription collapse into one report naming each once", async () => {
  const { registry, fetches } = loginsByHome({
    providerEnvironments: () => [
      acmeInstance("acme-zed", "Zed", "/personal"),
      acmeInstance("acme-api", "Api", "/personal"),
    ],
    hostProviders: () => [stockAcme],
  });

  expect(boundInstances(await registry.listReports())).toEqual([
    [
      "acme:personal",
      [
        { id: "acme", label: "Acme" },
        { id: "acme-zed", label: "Zed" },
        { id: "acme-api", label: "Api" },
      ],
    ],
  ]);
  expect(fetches).toEqual(["personal"]);
});

test("a host login is named after the provider whose store holds it", async () => {
  const registry = new UsageSourceRegistry(Date.now, 300_000, undefined, {
    hasAgent: () => false,
    usageSession: () => null,
    usageProviders: async () => ({
      environments: [],
      hostProviders: [stockAcme, { id: "other", provider: "other", label: "Other" }],
    }),
  });
  registry.register({
    id: "acme",
    label: "Acme",
    provider: "acme",
    discover: async () => [
      { key: "own", input: "own" },
      { key: "borrowed", provider: "other", input: "borrowed" },
      { key: "unclaimed", provider: "gone", input: "unclaimed" },
    ],
    fetch: async () => availableReport("Pro"),
  });

  expect(boundInstances(await registry.listReports())).toEqual([
    ["acme:own", [{ id: "acme", label: "Acme" }]],
    ["acme:borrowed", [{ id: "other", label: "Other" }]],
    ["acme:unclaimed", undefined],
  ]);
});

test("renaming an instance renames its report without refetching", async () => {
  let label = "Acme (Work)";
  const { registry, fetches } = loginsByHome({
    providerEnvironments: () => [acmeInstance("acme-work", label, "/work")],
  });
  await registry.listReports();

  label = "Acme (Client)";
  const renamed = await registry.listReports();

  expect(boundInstances(renamed)).toEqual([
    ["acme:personal", undefined],
    ["acme:work", [{ id: "acme-work", label: "Acme (Client)" }]],
  ]);
  expect(fetches).toEqual(["personal", "work"]);
});

test("usage an agent observes keeps the report's instances", async () => {
  const registry = new UsageSourceRegistry(Date.now, 300_000, undefined, {
    hasAgent: () => true,
    usageSession: () => ({ sessionKey: "session", provider: "acme", env: {} }),
    usageProviders: async () => ({ environments: [], hostProviders: [stockAcme] }),
  });
  registry.register({
    id: "acme",
    label: "Acme",
    provider: "acme",
    discover: async () => [{ key: "personal", input: "personal" }],
    fetch: async () => ({
      status: "available",
      windows: [{ id: "weekly", label: "Weekly", usedPct: 10 }],
    }),
  });
  const pushed: UsageReportEntry[] = [];
  registry.subscribe((entry) => pushed.push(entry));
  await registry.listReports();

  await registry.observeUsage("agent", {
    sourceId: "acme",
    windows: [{ id: "weekly", label: "Weekly", usedPct: 40 }],
  });

  expect(boundInstances(pushed)).toEqual([["acme:personal", [{ id: "acme", label: "Acme" }]]]);
});

test("a source is told which provider instance a configured scope belongs to", async () => {
  const { registry, scopes } = loginsByHome({
    providerEnvironments: () => [
      { ...acmeInstance("acme-work", "Acme (Work)", "/work"), managedDirPath: "/homes/acme-work" },
      {
        id: "other-work",
        provider: "other",
        label: "Other (Work)",
        env: { ACME_HOME: "/work" },
      },
    ],
  });

  await registry.listReports();

  expect(scopes.map((scope) => scope.kind === "session" && scope.instance)).toEqual([
    false,
    { id: "acme-work", label: "Acme (Work)", dir: "/homes/acme-work" },
    { id: "other-work", label: "Other (Work)" },
  ]);
});

// One quota account that several provider instances can run on. Each instance's `autoRefresh`
// setting decides whether Paseo may fetch it on its own.
function optInSource(input: {
  instances: () => Array<{ id: string; settings?: Record<string, JsonValue> }>;
  now?: () => number;
  cacheTtlMs?: number;
  sessions?: Map<string, { provider: string; env: Record<string, string>; sessionKey: string }>;
  fetch?: () => Promise<unknown>;
}) {
  const scopes: UsageScope[] = [];
  let fetches = 0;
  const registry = new UsageSourceRegistry(input.now ?? (() => 0), 300_000, undefined, {
    hasAgent: (id) => input.sessions?.has(id) ?? false,
    usageSession: (id) => input.sessions?.get(id) ?? null,
    usageProviders: async () => ({
      environments: input.instances().map(({ id, settings }) => ({
        id,
        provider: "acme",
        label: id,
        env: { ACME_HOME: "/home" },
        launch: { command: "acme", args: [] },
        settings,
      })),
      hostProviders: [],
    }),
  });
  registry.register({
    id: "acme",
    label: "Acme",
    provider: "acme",
    locatorEnvKeys: ["ACME_HOME"],
    refresh: "manual",
    cacheTtlMs: input.cacheTtlMs,
    discover: async (scope) => {
      scopes.push(scope);
      const settings = scope.kind === "session" ? scope.instance?.settings : undefined;
      return [
        {
          key: "account",
          input: {},
          ...(settings?.autoRefresh === true ? { refresh: "automatic" } : {}),
        },
      ];
    },
    fetch: async () => {
      fetches++;
      return input.fetch ? input.fetch() : availableReport("Pro");
    },
  });
  return { registry, scopes, fetches: () => fetches };
}

test.each([
  ["base provider", "acme"],
  ["derived instance", "acme-work"],
])("the %s can opt its account into automatic refresh", async (_name, id) => {
  let now = 0;
  const { registry, fetches } = optInSource({
    instances: () => [{ id, settings: { autoRefresh: true } }],
    now: () => now,
    cacheTtlMs: 900_000,
  });

  const [first] = await registry.listReports();
  expect(first).toMatchObject({ id: "acme:account", report: { status: "available" } });
  expect(first).not.toHaveProperty("refresh");
  expect(fetches()).toBe(1);

  // The source's own cache window applies, not the registry's five minutes.
  now = 899_999;
  await registry.listReports();
  expect(fetches()).toBe(1);
  now = 900_000;
  await registry.listReports();
  expect(fetches()).toBe(2);
});

test("an instance that does not opt in keeps the source's manual refresh", async () => {
  const { registry, fetches } = optInSource({
    instances: () => [{ id: "acme", settings: { autoRefresh: false } }, { id: "acme-work" }],
  });

  expect(await registry.listReports()).toMatchObject([
    { id: "acme:account", refresh: "manual", report: { status: "not_fetched" } },
  ]);
  expect(fetches()).toBe(0);
});

test("one opted-in instance makes the account it shares with another refresh automatically", async () => {
  for (const settings of [
    [true, false],
    [false, true],
  ]) {
    const { registry, fetches } = optInSource({
      instances: () =>
        settings.map((autoRefresh, index) => ({ id: `acme-${index}`, settings: { autoRefresh } })),
    });
    const reports = await registry.listReports();
    expect(reports).toHaveLength(1);
    expect(reports[0]).not.toHaveProperty("refresh");
    expect(reports[0]?.report.status).toBe("available");
    expect(fetches()).toBe(1);
  }
});

test("turning automatic refresh on fetches at once, and turning it off keeps the last result", async () => {
  let now = 0;
  let autoRefresh = false;
  const { registry, fetches } = optInSource({
    instances: () => [{ id: "acme", settings: { autoRefresh } }],
    now: () => now,
    cacheTtlMs: 900_000,
  });
  expect(await registry.listReports()).toMatchObject([
    { refresh: "manual", report: { status: "not_fetched" } },
  ]);

  autoRefresh = true;
  registry.invalidateDiscovery();
  const [on] = await registry.listReports();
  expect(on).not.toHaveProperty("refresh");
  expect(on?.report.status).toBe("available");
  expect(fetches()).toBe(1);

  autoRefresh = false;
  registry.invalidateDiscovery();
  now = 24 * 3_600_000;
  expect(await registry.listReports()).toMatchObject([
    {
      refresh: "manual",
      successfulAt: new Date(0).toISOString(),
      report: { status: "available" },
    },
  ]);
  expect(fetches()).toBe(1);

  // The kept result is past its cache window, so turning it on again fetches again.
  autoRefresh = true;
  registry.invalidateDiscovery();
  await registry.listReports();
  expect(fetches()).toBe(2);
});

test("a recent manual result still counts toward the cache window after turning automatic refresh on", async () => {
  let now = 0;
  let autoRefresh = false;
  const { registry, fetches } = optInSource({
    instances: () => [{ id: "acme", settings: { autoRefresh } }],
    now: () => now,
    cacheTtlMs: 900_000,
  });
  await registry.listReports({ forceRefresh: true });

  autoRefresh = true;
  registry.invalidateDiscovery();
  now = 60_000;
  const [report] = await registry.listReports();
  expect(report).not.toHaveProperty("refresh");
  expect(report?.report.status).toBe("available");
  expect(fetches()).toBe(1);
});

test("an agent and a launch target follow the refresh its host account opted into", async () => {
  let autoRefresh = true;
  const session = { provider: "acme", env: {}, sessionKey: "s1" };
  const { registry, fetches } = optInSource({
    instances: () => [{ id: "acme", settings: { autoRefresh } }],
    sessions: new Map([["agent", session]]),
  });
  const target = { kind: "session", provider: "acme", env: {} } as const;

  // Neither scope names an instance, and nobody has listed the host yet.
  const [agent] = await registry.listReports({ agentId: "agent" });
  expect(agent).not.toHaveProperty("refresh");
  expect(agent?.report.status).toBe("available");
  const [[entry]] = await registry.resolveTargetReports([target], { maxWaitMs: 1_000 });
  expect(entry).toMatchObject({ status: "ready", entry: { report: { status: "available" } } });
  expect(fetches()).toBe(1);

  autoRefresh = false;
  registry.invalidateDiscovery();
  expect(await registry.listReports({ agentId: "agent" })).toMatchObject([{ refresh: "manual" }]);
  expect(await registry.resolveTargetReports([target], { maxWaitMs: 1_000 })).toMatchObject([
    [{ entry: { refresh: "manual", report: { status: "available" } } }],
  ]);
  expect(fetches()).toBe(1);
});

test("an automatic account of a manual source backs off as the vendor asks, and stops waiting once manual", async () => {
  let now = 0;
  let autoRefresh = true;
  let limited = false;
  const retryAt = new Date(3_600_000).toISOString();
  const { registry, fetches } = optInSource({
    instances: () => [{ id: "acme", settings: { autoRefresh } }],
    now: () => now,
    fetch: async () =>
      limited ? { status: "error", error: "Rate limited", retryAt } : availableReport("Pro"),
  });
  await registry.listReports();
  limited = true;
  now = 300_000;
  expect(await registry.listReports()).toMatchObject([
    { report: { status: "available" }, refreshDeferred: { reason: "Rate limited", retryAt } },
  ]);
  now = 900_000;
  await registry.listReports();
  expect(fetches()).toBe(2);

  autoRefresh = false;
  registry.invalidateDiscovery();
  now = 24 * 3_600_000;
  const [manual] = await registry.listReports();
  expect(manual).toMatchObject({
    refresh: "manual",
    fetchedAt: new Date(0).toISOString(),
    report: { status: "available" },
  });
  expect(manual).not.toHaveProperty("refreshDeferred");
  expect(fetches()).toBe(2);
});

test("an account can opt out of its source's automatic refresh", async () => {
  let now = 0;
  let fetches = 0;
  const registry = new UsageSourceRegistry(() => now);
  registry.register({
    id: "mixed",
    label: "Mixed",
    discover: async () => [
      { key: "polled", input: "polled" },
      { key: "asked", input: "asked", refresh: "manual" },
    ],
    fetch: async () => {
      fetches++;
      return availableReport("Pro");
    },
  });

  expect(await registry.listReports()).toMatchObject([
    { id: "mixed:polled", report: { status: "available" } },
    { id: "mixed:asked", refresh: "manual", report: { status: "not_fetched" } },
  ]);
  await registry.listReports({ reportIds: ["mixed:asked"], forceRefresh: true });
  now = 3_600_000;
  expect((await registry.listReports())[1]).toMatchObject({
    refresh: "manual",
    successfulAt: new Date(0).toISOString(),
  });
  expect(fetches).toBe(3);
});

test("only the source that owns a provider receives its instance settings", async () => {
  const { registry, scopes } = optInSource({
    instances: () => [{ id: "acme-work", settings: { autoRefresh: true, region: "eu" } }],
  });
  const seen: UsageScope[] = [];
  registry.register({
    id: "observer",
    label: "Observer",
    providers: ["acme"],
    locatorEnvKeys: ["ACME_HOME"],
    discover: async (scope) => {
      seen.push(scope);
      return [];
    },
    fetch: async () => availableReport("Pro"),
  });

  await registry.listReports();

  expect(scopes.find((scope) => scope.kind === "session")).toMatchObject({
    instance: { id: "acme-work", settings: { autoRefresh: true, region: "eu" } },
  });
  expect(seen.find((scope) => scope.kind === "session")).toMatchObject({
    instance: { id: "acme-work", label: "acme-work" },
  });
  expect(JSON.stringify(seen)).not.toContain("autoRefresh");
});
