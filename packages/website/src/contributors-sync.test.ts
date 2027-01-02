import { describe, expect, it } from "vitest";
import { CONTRIBUTORS_CACHE_KEY, SHOWN_CONTRIBUTOR_LIMIT, loadContributors } from "./contributors";
import {
  CONTRIBUTORS_SYNC_STATE_KEY,
  createCloudflareKvStore,
  isIncludedContributor,
  syncContributors,
  type CommitRecord,
  type ContributorStore,
  type ContributorsSyncState,
  type GitHubActorUser,
} from "./contributors-sync";
import { memoryKv } from "./memory-kv.fixture";

function actor(databaseId: number, login: string, avatarVersion = 4): GitHubActorUser {
  return {
    databaseId,
    login,
    avatarUrl: `https://avatars.githubusercontent.com/u/${databaseId}?v=${avatarVersion}`,
    url: `https://github.com/${login}`,
  };
}

function commit(
  oid: string,
  authors: GitHubActorUser[],
  options: { parentCount?: number; firstParentOid?: string | null } = {},
): CommitRecord {
  return {
    oid,
    parentCount: options.parentCount ?? (options.firstParentOid === null ? 0 : 1),
    firstParentOid: options.firstParentOid === undefined ? null : options.firstParentOid,
    authors,
  };
}

function memoryStore(): ContributorStore & { values: Map<string, string>; puts: string[] } {
  const values = new Map<string, string>();
  const puts: string[] = [];
  return {
    values,
    puts,
    async get(key) {
      return values.get(key) ?? null;
    },
    async put(key, value) {
      puts.push(key);
      values.set(key, value);
    },
  };
}

function serializeGraphQLTarget(
  commits: ReadonlyArray<CommitRecord>,
  cursor: string | null,
  pageSize: number,
) {
  const headOid = commits[0]?.oid ?? "empty";
  if (cursor && !cursor.startsWith(`${headOid} `)) {
    return { error: `Cursor ${cursor} does not match target commit ${headOid}` };
  }
  const offset = cursor ? Number(cursor.split(" ")[1]) + 1 : 0;
  const slice = commits.slice(offset, offset + pageSize);
  const hasNextPage = offset + slice.length < commits.length;
  const endCursor = slice.length > 0 ? `${headOid} ${offset + slice.length - 1}` : null;

  return {
    target: {
      oid: headOid,
      history: {
        pageInfo: { hasNextPage, endCursor },
        nodes: slice.map((item) => ({
          oid: item.oid,
          parents: {
            totalCount: item.parentCount,
            nodes: item.firstParentOid ? [{ oid: item.firstParentOid }] : [],
          },
          authors: {
            nodes: item.authors.map((user) => ({ user })),
          },
        })),
      },
    },
  };
}

/**
 * Fake GitHub GraphQL endpoint backed by an ordered commit list (newest first).
 * Selects `object` vs `defaultBranchRef` strictly from the GraphQL query text and supports
 * advancing `defaultBranchRef` mid-scan to prove multi-page walks stay pinned to page 1's OID.
 */
function fakeGraphQL(
  initialCommits: ReadonlyArray<CommitRecord>,
  options: {
    pageSize?: number;
    advanceBranchAfterFirstPage?: CommitRecord[];
    onRequest?: (
      attempt: number,
      body: { query: string; variables: Record<string, unknown> },
    ) => Response | null;
  } = {},
) {
  let requests = 0;
  let branchCommits = [...initialCommits];
  const commitsByHead = new Map<string, CommitRecord[]>();
  if (initialCommits[0]) commitsByHead.set(initialCommits[0].oid, [...initialCommits]);

  const queries: Array<{ query: string; variables: Record<string, unknown> }> = [];

  const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
    requests += 1;
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      query: string;
      variables: Record<string, unknown>;
    };
    queries.push(body);

    const custom = options.onRequest?.(requests, body);
    if (custom) return custom;

    const asksObject = body.query.includes("object(oid:");
    const asksDefaultBranch = body.query.includes("defaultBranchRef");
    if (asksObject === asksDefaultBranch) {
      throw new Error("Expected query to request either defaultBranchRef or object(oid:)");
    }

    const activeCommits = asksObject
      ? (commitsByHead.get(String(body.variables.oid ?? "")) ?? [])
      : branchCommits;
    const cursor = typeof body.variables.cursor === "string" ? body.variables.cursor : null;
    const pageSize = Number(body.variables.pageSize ?? options.pageSize ?? 100);
    const serialized = serializeGraphQLTarget(activeCommits, cursor, pageSize);
    if ("error" in serialized) {
      return Response.json({ errors: [{ message: serialized.error }] });
    }

    if (requests === 1 && options.advanceBranchAfterFirstPage) {
      branchCommits = [...options.advanceBranchAfterFirstPage, ...branchCommits];
      commitsByHead.set(branchCommits[0].oid, [...branchCommits]);
    }

    return Response.json({
      data: {
        repository: asksObject
          ? { object: serialized.target }
          : { defaultBranchRef: { target: serialized.target } },
      },
    });
  }) as typeof fetch;

  return {
    fetchFn,
    get requests() {
      return requests;
    },
    queries,
  };
}

const instantSleep = async () => undefined;

describe("isIncludedContributor", () => {
  it("excludes the maintainer and [bot] suffix accounts", () => {
    expect(isIncludedContributor({ databaseId: 711886, login: "boudra" })).toBe(false);
    expect(isIncludedContributor({ databaseId: 1, login: "paseo-bot[bot]" })).toBe(false);
    expect(isIncludedContributor({ databaseId: 2, login: "github-actions[bot]" })).toBe(false);
    expect(isIncludedContributor({ databaseId: 3, login: "factory-droid[bot]" })).toBe(false);
  });

  it("excludes known non-[bot] AI/bot accounts by databaseId alone even if renamed", () => {
    for (const id of [81847, 302489098, 267193182, 199161495, 291667613, 223556219]) {
      expect(isIncludedContributor({ databaseId: id, login: "renamed-account" })).toBe(false);
    }
  });

  it("excludes known non-[bot] AI/bot accounts by exact lowercase login alone", () => {
    for (const login of ["claude", "paseo-bot", "codex", "cursoragent", "antfubot", "Copilot"]) {
      expect(isIncludedContributor({ databaseId: 999_999_999, login })).toBe(false);
    }
  });

  it("never substring-excludes real human logins such as claudesortwell", () => {
    expect(isIncludedContributor({ databaseId: 41422239, login: "claudesortwell" })).toBe(true);
    expect(isIncludedContributor({ databaseId: 1001, login: "luoph" })).toBe(true);
    expect(isIncludedContributor({ databaseId: 1002, login: "RRD-dev" })).toBe(true);
  });
});

describe("syncContributors", () => {
  it("counts co-authors, skips merges, deduplicates per commit, pins multi-page scans, and produces a snapshot loadContributors reads", async () => {
    const luoph = actor(1001, "luoph");
    const rrd = actor(1002, "RRD-dev");
    const boudra = actor(711886, "boudra");
    const claude = actor(81847, "claude");
    const humanClaude = actor(41422239, "claudesortwell");

    const history = [
      // Co-authored follow-up PR merged by maintainer: counts luoph once even if listed twice.
      commit("c4", [boudra, luoph, luoph, claude], { firstParentOid: "c3" }),
      // Merge commit: skipped completely.
      commit("c3", [rrd], { parentCount: 2, firstParentOid: "c2" }),
      // Co-authored by two humans.
      commit("c2", [boudra, luoph, rrd], { firstParentOid: "c1" }),
      // Real human whose login contains "claude".
      commit("c1", [humanClaude], { parentCount: 0, firstParentOid: null }),
    ];

    const kv = memoryKv();
    const puts: string[] = [];
    const store: ContributorStore = {
      async get(key) {
        return kv.values.get(key) ?? null;
      },
      async put(key, value) {
        puts.push(key);
        await kv.put(key, value);
      },
    };
    const graphql = fakeGraphQL(history, {
      advanceBranchAfterFirstPage: [
        commit("c5", [actor(1004, "mid-scan-committer")], { firstParentOid: "c4" }),
      ],
    });

    const result = await syncContributors({
      owner: "getpaseo",
      repo: "paseo",
      githubToken: "token",
      store,
      pageSize: 2,
      now: () => 1_700_000_000_000,
      fetchFn: graphql.fetchFn,
      sleepFn: instantSleep,
    });

    expect(result.mode).toBe("full");
    expect(result.pagesFetched).toBe(2);
    expect(result.commitsScanned).toBe(4);
    expect(result.headOid).toBe("c4");
    expect(result.wroteKv).toBe(true);
    expect(result.entries.map((entry) => [entry.login, entry.commits])).toEqual([
      ["luoph", 2],
      ["claudesortwell", 1],
      ["RRD-dev", 1],
    ]);

    // Checkpoint stores raw avatar URLs without baking in display sizing.
    expect(result.entries[0].avatarUrl).toBe("https://avatars.githubusercontent.com/u/1001?v=4");

    // Page 2 pinned to c4 via object(oid:) even though defaultBranchRef moved to c5 after page 1.
    expect(graphql.queries[0].query).toContain("defaultBranchRef");
    expect(graphql.queries[1].query).toContain("object(oid:");
    expect(graphql.queries[1].variables.oid).toBe("c4");

    // Display snapshot is written before sync state and read directly by loadContributors.
    expect(puts).toEqual([CONTRIBUTORS_CACHE_KEY, CONTRIBUTORS_SYNC_STATE_KEY]);
    const loaded = await loadContributors({ cache: kv, waitUntil: () => undefined });
    expect(loaded).toEqual({
      total: 3,
      shown: [
        {
          login: "luoph",
          avatarUrl: "https://avatars.githubusercontent.com/u/1001?v=4&s=96",
          htmlUrl: "https://github.com/luoph",
        },
        {
          login: "claudesortwell",
          avatarUrl: "https://avatars.githubusercontent.com/u/41422239?v=4&s=96",
          htmlUrl: "https://github.com/claudesortwell",
        },
        {
          login: "RRD-dev",
          avatarUrl: "https://avatars.githubusercontent.com/u/1002?v=4&s=96",
          htmlUrl: "https://github.com/RRD-dev",
        },
      ],
    });
  });

  it("caps shown at SHOWN_CONTRIBUTOR_LIMIT while preserving the full total", async () => {
    const authors = Array.from({ length: 120 }, (_, index) =>
      actor(index + 1, `person-${String(index).padStart(3, "0")}`),
    );
    const commits = [
      commit("c2", [authors[0]], { firstParentOid: "c1" }),
      commit("c1", authors, { parentCount: 0, firstParentOid: null }),
    ];

    const result = await syncContributors({
      owner: "getpaseo",
      repo: "paseo",
      githubToken: "token",
      dryRun: true,
      fetchFn: fakeGraphQL(commits).fetchFn,
      sleepFn: instantSleep,
    });

    expect(result.contributors.total).toBe(120);
    expect(result.contributors.shown).toHaveLength(SHOWN_CONTRIBUTOR_LIMIT);
    expect(result.contributors.shown[0].login).toBe("person-000");
  });

  it("performs a fast incremental update from checkpoint and updates renamed handles", async () => {
    const luophOld = actor(1001, "luoph-old", 3);
    const luophNew = actor(1001, "luoph", 5);
    const happyOtter = actor(1003, "happy-otter");
    const store = memoryStore();

    const initialState: ContributorsSyncState = {
      version: 1,
      headOid: "c2",
      fullSyncAt: 1_700_000_000_000,
      syncedAt: 1_700_000_000_000,
      entries: [
        {
          id: 1001,
          login: luophOld.login,
          avatarUrl: luophOld.avatarUrl,
          htmlUrl: luophOld.url,
          commits: 2,
        },
      ],
    };
    await store.put(CONTRIBUTORS_SYNC_STATE_KEY, JSON.stringify(initialState));
    store.puts.length = 0;

    // 2 new commits on top of checkpoint c2, plus older commits below c2 that should not be fetched.
    const history = [
      commit("c4", [luophNew], { firstParentOid: "c3" }),
      commit("c3", [happyOtter], { firstParentOid: "c2" }),
      commit("c2", [luophOld], { firstParentOid: "c1" }),
      commit("c1", [luophOld], { parentCount: 0, firstParentOid: null }),
    ];
    const graphql = fakeGraphQL(history);

    const result = await syncContributors({
      owner: "getpaseo",
      repo: "paseo",
      githubToken: "token",
      store,
      pageSize: 3,
      now: () => 1_700_000_100_000,
      fetchFn: graphql.fetchFn,
      sleepFn: instantSleep,
    });

    expect(result.mode).toBe("incremental");
    expect(result.pagesFetched).toBe(1);
    expect(result.commitsScanned).toBe(2);
    expect(result.contributors.total).toBe(2);
    expect(result.entries).toEqual([
      {
        id: 1001,
        login: "luoph",
        avatarUrl: "https://avatars.githubusercontent.com/u/1001?v=5",
        htmlUrl: "https://github.com/luoph",
        commits: 3,
      },
      {
        id: 1003,
        login: "happy-otter",
        avatarUrl: "https://avatars.githubusercontent.com/u/1003?v=4",
        htmlUrl: "https://github.com/happy-otter",
        commits: 1,
      },
    ]);
    expect(result.contributors.shown[0].avatarUrl).toBe(
      "https://avatars.githubusercontent.com/u/1001?v=5&s=96",
    );
    const savedState = JSON.parse(
      store.values.get(CONTRIBUTORS_SYNC_STATE_KEY)!,
    ) as ContributorsSyncState;
    expect(savedState.fullSyncAt).toBe(1_700_000_000_000);
    expect(savedState.headOid).toBe("c4");
  });

  it("promotes to a full scan when checkpoint is missing (force-push), stale (>7d), or a merge commit lands", async () => {
    const luoph = actor(1001, "luoph");
    const rrd = actor(1002, "RRD-dev");
    const baseState: ContributorsSyncState = {
      version: 1,
      headOid: "c1",
      fullSyncAt: 1_000,
      syncedAt: 1_000,
      entries: [
        {
          id: 9999,
          login: "ghost-from-old-history",
          avatarUrl: "https://avatars.githubusercontent.com/u/9999?v=4",
          htmlUrl: "https://github.com/ghost-from-old-history",
          commits: 50,
        },
      ],
    };

    // 1. Merge commit after checkpoint promotes to full scan and drops stale ledger entries.
    const mergeStore = memoryStore();
    await mergeStore.put(CONTRIBUTORS_SYNC_STATE_KEY, JSON.stringify(baseState));
    const mergeResult = await syncContributors({
      owner: "getpaseo",
      repo: "paseo",
      githubToken: "token",
      store: mergeStore,
      now: () => 2_000,
      fetchFn: fakeGraphQL([
        commit("c3", [], { parentCount: 2, firstParentOid: "c1" }),
        commit("c2", [rrd], { firstParentOid: "c1" }),
        commit("c1", [luoph], { parentCount: 0, firstParentOid: null }),
      ]).fetchFn,
      sleepFn: instantSleep,
    });
    expect(mergeResult.mode).toBe("full");
    expect(mergeResult.contributors.total).toBe(2);

    // 2. Checkpoint OID not in history (force-push) promotes to full scan.
    const rewriteStore = memoryStore();
    await rewriteStore.put(CONTRIBUTORS_SYNC_STATE_KEY, JSON.stringify(baseState));
    const rewriteResult = await syncContributors({
      owner: "getpaseo",
      repo: "paseo",
      githubToken: "token",
      store: rewriteStore,
      now: () => 2_000,
      fetchFn: fakeGraphQL([
        commit("new-c2", [luoph], { firstParentOid: "new-c1" }),
        commit("new-c1", [rrd], { parentCount: 0, firstParentOid: null }),
      ]).fetchFn,
      sleepFn: instantSleep,
    });
    expect(rewriteResult.mode).toBe("full");
    expect(rewriteResult.contributors.total).toBe(2);

    // 3. Weekly full refresh interval triggers full scan even when HEAD is unchanged.
    const weeklyStore = memoryStore();
    await weeklyStore.put(CONTRIBUTORS_SYNC_STATE_KEY, JSON.stringify(baseState));
    const weeklyResult = await syncContributors({
      owner: "getpaseo",
      repo: "paseo",
      githubToken: "token",
      store: weeklyStore,
      fullSyncIntervalMs: 1000,
      now: () => 2_500,
      fetchFn: fakeGraphQL([commit("c1", [luoph], { parentCount: 0, firstParentOid: null })])
        .fetchFn,
      sleepFn: instantSleep,
    });
    expect(weeklyResult.mode).toBe("full");
    expect(weeklyResult.contributors.total).toBe(1);
    expect(weeklyResult.contributors.shown[0].login).toBe("luoph");
  });

  it("retries transient GitHub 502 responses and fails loudly on GraphQL errors or empty results", async () => {
    const luoph = actor(1001, "luoph");
    const retryGraphQL = fakeGraphQL(
      [commit("c1", [luoph], { parentCount: 0, firstParentOid: null })],
      {
        onRequest: (attempt) =>
          attempt === 1 ? new Response("bad gateway", { status: 502 }) : null,
      },
    );

    const retried = await syncContributors({
      owner: "getpaseo",
      repo: "paseo",
      githubToken: "token",
      dryRun: true,
      fetchFn: retryGraphQL.fetchFn,
      sleepFn: instantSleep,
    });
    expect(retryGraphQL.requests).toBe(2);
    expect(retried.contributors.total).toBe(1);
    expect(retried.wroteKv).toBe(false);

    // GraphQL error payload fails without touching KV.
    const store = memoryStore();
    await expect(
      syncContributors({
        owner: "getpaseo",
        repo: "paseo",
        githubToken: "token",
        store,
        fetchFn: (async () =>
          Response.json({ errors: [{ message: "API rate limit exceeded" }] })) as typeof fetch,
        sleepFn: instantSleep,
      }),
    ).rejects.toThrow("GitHub GraphQL error: API rate limit exceeded");
    expect(store.puts).toEqual([]);

    // Empty contributor list refuses to overwrite KV.
    await expect(
      syncContributors({
        owner: "getpaseo",
        repo: "paseo",
        githubToken: "token",
        store,
        fetchFn: fakeGraphQL([
          commit("c1", [actor(711886, "boudra")], { parentCount: 0, firstParentOid: null }),
        ]).fetchFn,
        sleepFn: instantSleep,
      }),
    ).rejects.toThrow("Refusing to write empty contributor snapshot");
    expect(store.puts).toEqual([]);
  });
});

describe("createCloudflareKvStore", () => {
  it("treats 404 as null on get, writes raw JSON on put, and surfaces 403 errors", async () => {
    const calls: Array<{ method: string; url: string; body?: string }> = [];
    let nextResponse = () => new Response("not found", { status: 404 });

    const kv = createCloudflareKvStore({
      accountId: "acc-1",
      namespaceId: "ns-1",
      apiToken: "secret-token",
      fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({
          method: init?.method ?? "GET",
          url: String(url),
          body: typeof init?.body === "string" ? init.body : undefined,
        });
        return nextResponse();
      }) as typeof fetch,
    });

    expect(await kv.get("github-contributors-sync:v1")).toBeNull();
    expect(calls[0].url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/acc-1/storage/kv/namespaces/ns-1/values/github-contributors-sync%3Av1",
    );

    nextResponse = () => Response.json({ success: true });
    await kv.put("github-contributors:v1", '{"ok":true}');
    expect(calls[1].method).toBe("PUT");
    expect(calls[1].body).toBe('{"ok":true}');

    nextResponse = () =>
      new Response('{"success":false,"errors":[{"code":10000,"message":"Authentication error"}]}', {
        status: 403,
      });
    await expect(kv.put("github-contributors:v1", "{}")).rejects.toThrow(
      "Cloudflare KV PUT github-contributors:v1 failed (403)",
    );
  });
});
