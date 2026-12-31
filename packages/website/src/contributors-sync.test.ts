import { describe, expect, it } from "vitest";
import { CONTRIBUTORS_CACHE_KEY, SHOWN_CONTRIBUTOR_LIMIT } from "./contributors";
import {
  CONTRIBUTORS_SYNC_STATE_KEY,
  applyCommitsToLedger,
  createCloudflareKvStore,
  isIncludedContributor,
  summarizeLedger,
  syncContributors,
  type CommitRecord,
  type ContributorStore,
  type ContributorsSyncState,
  type GitHubActorUser,
} from "./contributors-sync";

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

/** Fake GitHub GraphQL endpoint backed by an ordered commit list (newest first). */
function fakeGraphQL(
  commits: ReadonlyArray<CommitRecord>,
  options: {
    pageSize?: number;
    onRequest?: (
      attempt: number,
      body: { query: string; variables: Record<string, unknown> },
    ) => Response | null;
  } = {},
) {
  let requests = 0;
  const queries: Array<{ query: string; variables: Record<string, unknown> }> = [];
  const headOid = commits[0]?.oid ?? "empty";

  const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
    requests += 1;
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      query: string;
      variables: Record<string, unknown>;
    };
    queries.push(body);

    const custom = options.onRequest?.(requests, body);
    if (custom) return custom;

    const cursor = typeof body.variables.cursor === "string" ? body.variables.cursor : null;
    const pageSize = Number(body.variables.pageSize ?? options.pageSize ?? 100);
    const offset = cursor ? Number(cursor.split(" ")[1]) + 1 : 0;
    const slice = commits.slice(offset, offset + pageSize);
    const hasNextPage = offset + slice.length < commits.length;
    const endCursor = slice.length > 0 ? `${headOid} ${offset + slice.length - 1}` : null;

    const target = {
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
    };

    const isPinned = typeof body.variables.oid === "string";
    return Response.json({
      data: {
        repository: isPinned ? { object: target } : { defaultBranchRef: { target } },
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
  it("excludes the maintainer, [bot] accounts, and verified non-[bot] AI/bot accounts", () => {
    expect(isIncludedContributor({ databaseId: 711886, login: "boudra" })).toBe(false);
    expect(isIncludedContributor({ databaseId: 1, login: "paseo-bot[bot]" })).toBe(false);
    expect(isIncludedContributor({ databaseId: 2, login: "github-actions[bot]" })).toBe(false);
    expect(isIncludedContributor({ databaseId: 3, login: "factory-droid[bot]" })).toBe(false);
    expect(isIncludedContributor({ databaseId: 81847, login: "claude" })).toBe(false);
    expect(isIncludedContributor({ databaseId: 302489098, login: "paseo-bot" })).toBe(false);
    expect(isIncludedContributor({ databaseId: 267193182, login: "codex" })).toBe(false);
    expect(isIncludedContributor({ databaseId: 199161495, login: "cursoragent" })).toBe(false);
    expect(isIncludedContributor({ databaseId: 291667613, login: "antfubot" })).toBe(false);
    expect(isIncludedContributor({ databaseId: 223556219, login: "Copilot" })).toBe(false);
  });

  it("never substring-excludes real human logins such as claudesortwell", () => {
    expect(isIncludedContributor({ databaseId: 41422239, login: "claudesortwell" })).toBe(true);
    expect(isIncludedContributor({ databaseId: 1001, login: "luoph" })).toBe(true);
    expect(isIncludedContributor({ databaseId: 1002, login: "RRD-dev" })).toBe(true);
  });
});

describe("applyCommitsToLedger and summarizeLedger", () => {
  it("counts co-authors, skips merge commits, deduplicates per commit, and ranks by commits", () => {
    const luoph = actor(1001, "luoph");
    const rrd = actor(1002, "RRD-dev");
    const boudra = actor(711886, "boudra");
    const claude = actor(81847, "claude");
    const humanClaude = actor(41422239, "claudesortwell");

    const entries = applyCommitsToLedger(
      [],
      [
        // Co-authored follow-up PR merged by maintainer: counts luoph once even if listed twice.
        commit("c4", [boudra, luoph, luoph, claude], { firstParentOid: "c3" }),
        // Merge commit: skipped completely.
        commit("c3", [rrd], { parentCount: 2, firstParentOid: "c2" }),
        // Co-authored by two humans.
        commit("c2", [boudra, luoph, rrd], { firstParentOid: "c1" }),
        // Real human whose login contains "claude".
        commit("c1", [humanClaude], { parentCount: 0, firstParentOid: null }),
      ],
    );

    expect(entries.map((entry) => [entry.login, entry.commits])).toEqual([
      ["luoph", 2],
      ["claudesortwell", 1],
      ["RRD-dev", 1],
    ]);

    const summary = summarizeLedger(entries);
    expect(summary).toEqual({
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

  it("caps shown at SHOWN_CONTRIBUTOR_LIMIT while preserving the full total", () => {
    const entries = Array.from({ length: 120 }, (_, index) => ({
      id: index + 1,
      login: `person-${String(index).padStart(3, "0")}`,
      avatarUrl: `https://avatars.githubusercontent.com/u/${index + 1}?v=4`,
      htmlUrl: `https://github.com/person-${index}`,
      commits: 200 - index,
    }));

    const summary = summarizeLedger(entries);
    expect(summary.total).toBe(120);
    expect(summary.shown).toHaveLength(SHOWN_CONTRIBUTOR_LIMIT);
    expect(summary.shown[0].login).toBe("person-000");
  });
});

describe("syncContributors", () => {
  it("performs a multi-page full scan pinned to page-1 headOid and writes display snapshot before state", async () => {
    const luoph = actor(1001, "luoph");
    const rrd = actor(1002, "RRD-dev");
    const history = [
      commit("c3", [luoph], { firstParentOid: "c2" }),
      commit("c2", [luoph, rrd], { firstParentOid: "c1" }),
      commit("c1", [rrd], { parentCount: 0, firstParentOid: null }),
    ];
    const store = memoryStore();
    const graphql = fakeGraphQL(history);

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
    expect(result.commitsScanned).toBe(3);
    expect(result.headOid).toBe("c3");
    expect(result.wroteKv).toBe(true);
    expect(result.contributors.total).toBe(2);
    expect(result.contributors.shown.map((item) => item.login)).toEqual(["luoph", "RRD-dev"]);

    // Page 2 pins to the immutable page-1 headOid via object(oid: $oid).
    expect(graphql.queries[0].variables.oid).toBeUndefined();
    expect(graphql.queries[1].variables.oid).toBe("c3");

    // Display snapshot is written before sync state.
    expect(store.puts).toEqual([CONTRIBUTORS_CACHE_KEY, CONTRIBUTORS_SYNC_STATE_KEY]);
    expect(JSON.parse(store.values.get(CONTRIBUTORS_CACHE_KEY)!)).toEqual({
      fetchedAt: 1_700_000_000_000,
      value: result.contributors,
    });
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
          avatarUrl: "https://avatars.githubusercontent.com/u/1001?v=3&s=96",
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
        avatarUrl: "https://avatars.githubusercontent.com/u/1001?v=5&s=96",
        htmlUrl: "https://github.com/luoph",
        commits: 3,
      },
      {
        id: 1003,
        login: "happy-otter",
        avatarUrl: "https://avatars.githubusercontent.com/u/1003?v=4&s=96",
        htmlUrl: "https://github.com/happy-otter",
        commits: 1,
      },
    ]);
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
          avatarUrl: "https://avatars.githubusercontent.com/u/9999?v=4&s=96",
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
