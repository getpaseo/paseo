import { createRequire } from "node:module";
import { QueryClient, CancelledError, QueryObserver, onlineManager } from "@tanstack/react-query";
import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import type { GetProvidersSnapshotResponseMessage } from "@getpaseo/protocol/messages";
import { compactProviderSnapshot } from "@getpaseo/protocol/provider-snapshot-codec";
import { applyProvidersSnapshotUpdate } from "./push-router";
import { withFreshness } from "@/data/query";
import { createProviderSnapshotCache } from "./provider-snapshot-cache";
import { providerSnapshotIcons, replaceProviderSnapshotIcons } from "@/data/provider-icons";
import { describe, expect, it } from "vitest";
import {
  fetchProvidersSnapshot,
  isProvidersSnapshotHomeScope,
  normalizeProvidersSnapshotCwd,
  providersSnapshotQuery,
  providersSnapshotQueryKey,
  providersSnapshotQueryRoot,
  providersSnapshotRequestOptions,
  refreshAndApplyProvidersSnapshot,
  replaceProvidersSnapshotFetch,
} from "@/data/providers-snapshot";

describe("providers snapshot query scope", () => {
  it("normalizes blank cwd values to the home scope", () => {
    expect(normalizeProvidersSnapshotCwd(undefined)).toBeNull();
    expect(normalizeProvidersSnapshotCwd(null)).toBeNull();
    expect(normalizeProvidersSnapshotCwd("   ")).toBeNull();
    expect(isProvidersSnapshotHomeScope("")).toBe(true);
  });

  it("keeps home and workspace query keys separate under one server root", () => {
    expect(providersSnapshotQueryRoot("server-1")).toEqual(["providersSnapshot", "server-1"]);
    expect(providersSnapshotQueryKey("server-1")).toEqual([
      "providersSnapshot",
      "server-1",
      "home",
    ]);
    expect(providersSnapshotQueryKey("server-1", "/repo-a")).toEqual([
      "providersSnapshot",
      "server-1",
      "cwd",
      "/repo-a",
    ]);
  });

  it("builds request options with cwd only for workspace scopes", () => {
    expect(providersSnapshotRequestOptions({ cwd: null, providers: ["codex"] })).toEqual({
      providers: ["codex"],
    });
    expect(providersSnapshotRequestOptions({ cwd: "/repo-a", providers: ["codex"] })).toEqual({
      cwd: "/repo-a",
      providers: ["codex"],
    });
  });

  it("uses one query scope for Windows cwd values with either separator", () => {
    expect(normalizeProvidersSnapshotCwd("C:\\Users\\Ezekiel Bulver\\project")).toBe(
      "C:/Users/Ezekiel Bulver/project",
    );
    expect(providersSnapshotQueryKey("server-1", "C:\\Users\\Ezekiel Bulver\\project")).toEqual(
      providersSnapshotQueryKey("server-1", "C:/Users/Ezekiel Bulver/project"),
    );
  });
});

// Resolve the exact CommonJS implementation installed by React Native's setUpXHR.
// Its runtime signal deliberately lacks the newer methods in the DOM typings.
const nativeRequire = createRequire(require.resolve("react-native/package.json"));
const { AbortController: NativeAbortController }: { AbortController: typeof AbortController } =
  nativeRequire("abort-controller/dist/abort-controller");

function createStorage(onWrite: (key: string) => void = () => {}) {
  const values = new Map<string, string>();
  return {
    values,
    async getItem(key: string) {
      return values.get(key) ?? null;
    },
    async setItem(key: string, value: string) {
      values.set(key, value);
      onWrite(key);
    },
    async removeItem(key: string) {
      values.delete(key);
    },
    async getAllKeys() {
      return [...values.keys()];
    },
    async multiGet(keys: readonly string[]) {
      return keys.map((key) => [key, values.get(key) ?? null] as const);
    },
    async multiRemove(keys: readonly string[]) {
      for (const key of keys) values.delete(key);
    },
  };
}

const entries: ProviderSnapshotEntry[] = [
  {
    provider: "test-provider",
    status: "ready",
    enabled: true,
    iconSvg: '<svg xmlns="http://www.w3.org/2000/svg"/>',
    models: [
      { provider: "test-provider", id: "test-model", label: "Test model", thinkingOptions: [] },
    ],
  },
  {
    provider: "claude-work",
    extends: "claude",
    status: "ready",
    enabled: true,
    source: "custom",
    label: "Claude (Work)",
  },
];
const snapshot = {
  requestId: "test-request",
  entries: [],
  cwd: "/repo",
  generatedAt: "2026-09-07T00:00:00.000Z",
  snapshotHash: "test-hash",
  compactSnapshot: compactProviderSnapshot(entries),
} satisfies GetProvidersSnapshotResponseMessage["payload"];

describe("provider fetch with runtime abort signals", () => {
  it.each([
    ["React Native", NativeAbortController],
    ["default", AbortController],
  ])(
    "publishes ready models and persists the real compact snapshot with %s",
    async (_, Controller) => {
      const controller = new Controller();
      const cache = createProviderSnapshotCache(createStorage());
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 } },
      });
      const serverId = "successful-provider-fetch";
      const queryKey = providersSnapshotQueryKey(serverId, snapshot.cwd);
      try {
        const result = await queryClient.fetchQuery({
          queryKey,
          queryFn: () =>
            fetchProvidersSnapshot({
              client: { getProvidersSnapshot: async () => snapshot },
              serverId,
              cwd: snapshot.cwd,
              queryClient,
              cache,
              signal: controller.signal,
            }),
        });
        expect(result.entries).toEqual(entries);
        expect(queryClient.getQueryData(queryKey)).toEqual(result);
        expect((await cache.read(serverId, snapshot.cwd))?.entries).toEqual(entries);
        expect(providerSnapshotIcons.getState().get(serverId)?.get("test-provider")).toEqual(
          entries[0].iconSvg,
        );
        expect(providerSnapshotIcons.getState().get(serverId)?.get("claude-work")).toEqual({
          extends: "claude",
        });
      } finally {
        queryClient.clear();
        replaceProviderSnapshotIcons(serverId, []);
      }
    },
  );
});

describe.each([
  ["React Native", NativeAbortController],
  ["default", AbortController],
])("provider fetch cancellation with %s", (_, Controller) => {
  it.each([
    { boundary: "response", abortOnWrite: 0, hasBody: false, hasReference: false },
    { boundary: "body persistence", abortOnWrite: 1, hasBody: true, hasReference: false },
    { boundary: "directory persistence", abortOnWrite: 2, hasBody: true, hasReference: true },
  ])(
    "does not publish after cancellation at $boundary",
    async ({ abortOnWrite, hasBody, hasReference }) => {
      const controller = new Controller();
      let writes = 0;
      const storage = createStorage((key) => {
        // The boundaries are the stored snapshots, not the cache's own index of them.
        if (!key.startsWith("@paseo/provider-snapshot/")) return;
        writes += 1;
        if (writes === abortOnWrite) controller.abort();
      });
      const cache = createProviderSnapshotCache(storage);
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 } },
      });
      const serverId = "cancelled-provider-fetch";
      const queryKey = providersSnapshotQueryKey(serverId, snapshot.cwd);
      const previous = { ...snapshot, entries: [{ ...entries[0], iconSvg: "previous-icon" }] };
      queryClient.setQueryData(queryKey, previous);
      replaceProviderSnapshotIcons(serverId, previous.entries);
      try {
        await expect(
          queryClient.fetchQuery({
            queryKey,
            queryFn: () =>
              fetchProvidersSnapshot({
                client: {
                  getProvidersSnapshot: async () => {
                    if (abortOnWrite === 0) controller.abort();
                    return snapshot;
                  },
                },
                serverId,
                cwd: snapshot.cwd,
                queryClient,
                cache,
                signal: controller.signal,
              }),
          }),
        ).rejects.toBeInstanceOf(CancelledError);
        expect(controller.signal.aborted).toBe(true);
        expect(queryClient.getQueryData(queryKey)).toEqual(previous);
        expect(providerSnapshotIcons.getState().get(serverId)?.get("test-provider")).toEqual(
          "previous-icon",
        );
        expect((await cache.readHash(serverId, "test-hash"))?.entries ?? null).toEqual(
          hasBody ? entries : null,
        );
        expect((await cache.read(serverId, snapshot.cwd))?.entries ?? null).toEqual(
          hasReference ? entries : null,
        );
      } finally {
        queryClient.clear();
        replaceProviderSnapshotIcons(serverId, []);
      }
    },
  );
});

it("keeps a replacement query when the cancelled native fetch finishes late", async () => {
  const controller = new NativeAbortController();
  const cache = createProviderSnapshotCache(createStorage());
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const serverId = "superseded-provider-fetch";
  const queryKey = providersSnapshotQueryKey(serverId, snapshot.cwd);
  let finishResponse = () => {};
  const responseReady = new Promise<void>((resolve) => {
    finishResponse = resolve;
  });
  let markStarted = () => {};
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let oldFetch: Promise<GetProvidersSnapshotResponseMessage["payload"]> | undefined;
  try {
    const oldQuery = queryClient.fetchQuery({
      queryKey,
      queryFn: ({ signal }) => {
        signal.addEventListener("abort", () => controller.abort(), { once: true });
        oldFetch = fetchProvidersSnapshot({
          client: {
            getProvidersSnapshot: async () => {
              markStarted();
              await responseReady;
              return snapshot;
            },
          },
          serverId,
          cwd: snapshot.cwd,
          queryClient,
          cache,
          signal: controller.signal,
        });
        return oldFetch;
      },
    });
    const cancelledQuery = expect(oldQuery).rejects.toBeInstanceOf(CancelledError);
    await started;
    await queryClient.cancelQueries({ queryKey, exact: true });
    await cancelledQuery;
    expect(controller.signal.aborted).toBe(true);
    const replacementEntries = [{ ...entries[0], iconSvg: "replacement-icon", models: [] }];
    const replacement = await queryClient.fetchQuery({
      queryKey,
      queryFn: ({ signal }) =>
        fetchProvidersSnapshot({
          client: {
            getProvidersSnapshot: async () => ({
              ...snapshot,
              snapshotHash: "replacement-hash",
              compactSnapshot: compactProviderSnapshot(replacementEntries),
            }),
          },
          serverId,
          cwd: snapshot.cwd,
          queryClient,
          cache,
          signal,
        }),
    });
    finishResponse();
    await expect(oldFetch).rejects.toBeInstanceOf(CancelledError);
    expect(queryClient.getQueryData(queryKey)).toEqual(replacement);
    expect(replacement.entries).toEqual(replacementEntries);
    expect((await cache.read(serverId, snapshot.cwd))?.entries).toEqual(replacementEntries);
    expect(providerSnapshotIcons.getState().get(serverId)?.get("test-provider")).toEqual(
      "replacement-icon",
    );
  } finally {
    finishResponse();
    queryClient.clear();
    replaceProviderSnapshotIcons(serverId, []);
  }
});

describe("asking a provider again", () => {
  type Status = ProviderSnapshotEntry["status"];
  const serverId = "refreshed-provider";
  // A workspace scope: refreshing home also invalidates every scope, which adds fetches.
  const cwd = "/repo";
  const queryKey = providersSnapshotQueryKey(serverId, cwd);

  // A host whose snapshot bodies are held until the test releases them, so the test decides
  // which fetch is still running when an announcement lands.
  async function createRefreshScenario(options: { observed: boolean } = { observed: true }) {
    const cache = createProviderSnapshotCache(createStorage());
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const held: Array<() => void> = [];
    let onHeld = () => {};
    /** Settles when the host is next holding a download. Ask before doing what causes it. */
    const nextDownload = () => new Promise<void>((resolve) => (onHeld = resolve));
    let status: Status = "loading";
    function reply(): GetProvidersSnapshotResponseMessage["payload"] {
      return {
        requestId: status,
        cwd,
        entries: [],
        generatedAt: "2026-09-07T00:00:00.000Z",
        snapshotHash: status,
        compactSnapshot: compactProviderSnapshot([{ ...entries[0]!, status }]),
      };
    }
    const client = {
      getProvidersSnapshot() {
        const current = reply();
        return new Promise<typeof current>((resolve) => {
          held.push(() => resolve(current));
          onHeld();
        });
      },
      async refreshProvidersSnapshot() {
        return { requestId: "refresh", acknowledged: true };
      },
    };
    const cachedStatus = () =>
      queryClient.getQueryData<GetProvidersSnapshotResponseMessage["payload"]>(queryKey)
        ?.compactSnapshot?.entries[0]?.status;
    const releaseAll = () => held.forEach((release) => release());

    const observer = new QueryObserver(
      queryClient,
      withFreshness({
        ...providersSnapshotQuery({ serverId, cwd, client: () => client, queryClient, cache }),
        dataShape: "value",
        staleTimeMs: "untilInvalidated",
        gcTime: Infinity,
      }),
    );
    const loading = nextDownload();
    const unsubscribe = observer.subscribe(() => {});
    await loading;
    releaseAll();
    await expect.poll(cachedStatus).toBe("loading");
    if (!options.observed) unsubscribe();

    return {
      nextDownload,
      releaseAll,
      /** Resolves to the status in the cache at the moment the refresh ends. */
      refresh: () =>
        refreshAndApplyProvidersSnapshot({
          client,
          queryClient,
          serverId,
          cwd,
          cache,
        }).then(cachedStatus),
      /** By hash alone the app has to download the body, so applying it stays in flight. */
      announce(next: Status, carries: "hash" | "body" = "hash") {
        status = next;
        return applyProvidersSnapshotUpdate({
          serverId,
          queryClient,
          cache,
          client,
          message: {
            type: "providers_snapshot_update",
            payload:
              carries === "body"
                ? reply()
                : { cwd, entries: [], snapshotHash: next, generatedAt: reply().generatedAt },
          },
        });
      },
      finishCheck(next: Status) {
        status = next;
      },
      dispose() {
        unsubscribe();
        queryClient.clear();
        replaceProviderSnapshotIcons(serverId, []);
      },
    };
  }

  it("ends with the new status when the announcement lands before the answer", async () => {
    const host = await createRefreshScenario();
    try {
      let download = host.nextDownload();
      const announced = host.announce("error");
      await download;
      download = host.nextDownload();
      const ended = host.refresh();
      await download;
      host.releaseAll();

      await expect(ended).resolves.toBe("error");
      await announced;
    } finally {
      host.dispose();
    }
  });

  it("ends with the new status when the announcement lands after the answer", async () => {
    const host = await createRefreshScenario();
    try {
      host.finishCheck("error");
      let download = host.nextDownload();
      const ended = host.refresh();
      await download;
      download = host.nextDownload();
      const announced = host.announce("error");
      await download;
      host.releaseAll();

      await expect(ended).resolves.toBe("error");
      await announced;
    } finally {
      host.dispose();
    }
  });

  it("ends with the latest status when two announcements land after the answer", async () => {
    const host = await createRefreshScenario();
    try {
      host.finishCheck("error");
      let download = host.nextDownload();
      const ended = host.refresh();
      await download;
      download = host.nextDownload();
      const first = host.announce("unavailable");
      await download;
      download = host.nextDownload();
      const second = host.announce("ready");
      await download;
      host.releaseAll();

      await expect(ended).resolves.toBe("ready");
      await Promise.all([first, second]);
    } finally {
      host.dispose();
    }
  });

  it("ends with the new status when no screen is showing the snapshot", async () => {
    const host = await createRefreshScenario({ observed: false });
    try {
      host.finishCheck("error");
      const download = host.nextDownload();
      const ended = host.refresh();
      await download;
      await host.announce("error", "body");
      host.releaseAll();

      await expect(ended).resolves.toBe("error");
    } finally {
      host.dispose();
    }
  });
});

// The host may be on this machine or the local network while the browser reports offline.
it("reads the host's list while the browser reports offline", async () => {
  const serverId = "offline-host";
  const cache = createProviderSnapshotCache(createStorage());
  const queryClient = new QueryClient();
  let asked = 0;
  // Named by hash alone at first, so the body is a second read.
  const client = {
    async getProvidersSnapshot() {
      const { compactSnapshot, ...named } = snapshot;
      asked += 1;
      return asked === 1 ? named : { ...named, compactSnapshot };
    },
  };
  onlineManager.setOnline(false);
  try {
    const read = await replaceProvidersSnapshotFetch({
      client,
      queryClient,
      serverId,
      cwd: snapshot.cwd,
      cache,
    });
    expect(read.compactSnapshot).toEqual(snapshot.compactSnapshot);
    expect(asked).toBe(2);
  } finally {
    onlineManager.setOnline(true);
    queryClient.clear();
    replaceProviderSnapshotIcons(serverId, []);
  }
});

describe("provider snapshot publication identity", () => {
  it("keeps the hash cache's canonical objects across a catalog change and later announcements", async () => {
    const cache = createProviderSnapshotCache(createStorage());
    const queryClient = new QueryClient();
    const serverId = "canonical-provider-snapshot";
    const client = {
      async getProvidersSnapshot() {
        throw new Error("Unexpected content fetch");
      },
    };
    const changed = {
      ...snapshot,
      snapshotHash: "next-hash",
      compactSnapshot: compactProviderSnapshot([{ ...entries[0]!, label: "Updated provider" }]),
    };
    // Announcements only publish into a directory a screen is showing.
    const shownKey = providersSnapshotQueryKey(serverId, snapshot.cwd);
    queryClient.setQueryData(shownKey, snapshot);
    const unsubscribe = new QueryObserver(queryClient, {
      queryKey: shownKey,
      queryFn: async () => snapshot,
      staleTime: Infinity,
    }).subscribe(() => {});
    try {
      for (const body of [snapshot, changed, changed]) {
        await applyProvidersSnapshotUpdate({
          serverId,
          queryClient,
          cache,
          client,
          message: { type: "providers_snapshot_update", payload: body },
        });
        const canonical = await cache.materialize(serverId, body);
        const published = queryClient.getQueryData<GetProvidersSnapshotResponseMessage["payload"]>(
          providersSnapshotQueryKey(serverId, body.cwd),
        )!;
        expect(published.entries).toBe(canonical.entries);
        expect(published.compactSnapshot).toBe(canonical.compactSnapshot);
        expect(published.entries[0]!.models).toBe(canonical.entries[0]!.models);
      }
    } finally {
      unsubscribe();
      queryClient.clear();
    }
  });
});

describe("provider catalogs shared across directories", () => {
  const serverId = "shared-catalog-host";
  const shared = { hash: "shared-hash", entries };
  const custom = {
    hash: "custom-hash",
    entries: [
      {
        ...entries[0]!,
        models: [
          { provider: "test-provider", id: "local-model", label: "Local", thinkingOptions: [] },
        ],
      },
    ],
  };
  const worktrees = ["/wt-1", "/wt-2", "/wt-3", "/wt-4", "/wt-5"];

  // A daemon as the wire shows it: the directory decides the catalog, and a body travels
  // only when the request names no hash for it.
  function createHost(options: { comparesKnownHashes: boolean } = { comparesKnownHashes: true }) {
    const storage = createStorage();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const bodies: string[] = [];
    const client = {
      async getProvidersSnapshot(
        request: { cwd?: string; ifNoneMatch?: string; knownHashes?: string[] } = {},
      ) {
        const cwd = request.cwd!;
        const catalog = cwd.endsWith("custom") ? custom : shared;
        const reply = {
          requestId: cwd,
          cwd,
          entries: [],
          generatedAt: "2026-09-07T00:00:00.000Z",
          snapshotHash: catalog.hash,
        };
        const held =
          request.ifNoneMatch === catalog.hash ||
          (options.comparesKnownHashes && request.knownHashes?.includes(catalog.hash));
        if (held) return { ...reply, notModified: true };
        bodies.push(cwd);
        return { ...reply, compactSnapshot: compactProviderSnapshot(catalog.entries) };
      },
    };
    function launch() {
      const cache = createProviderSnapshotCache(storage);
      const open = (cwd: string) =>
        fetchProvidersSnapshot({ client, serverId, cwd, queryClient, cache });
      return { cache, open };
    }
    return { storage, bodies, launch, ...launch() };
  }

  it("opens five new worktrees of a held catalog without transferring a body", async () => {
    const host = createHost();
    await host.open("/repo");
    expect(host.bodies).toEqual(["/repo"]);
    const held = await host.cache.readHash(serverId, shared.hash);

    for (const cwd of worktrees) {
      const opened = await host.open(cwd);
      expect(opened.entries).toBe(held!.entries);
      expect((await host.cache.read(serverId, cwd))?.hash).toBe(shared.hash);
    }

    expect(host.bodies).toEqual(["/repo"]);
  });

  it("downloads the body of a directory whose catalog differs, once", async () => {
    const host = createHost();
    await host.open("/repo");

    const opened = await host.open("/custom");
    expect(opened.snapshotHash).toBe(custom.hash);
    expect(opened.entries).toEqual(custom.entries);
    expect((await host.open("/nested/custom")).entries).toBe(opened.entries);
    expect((await host.open("/wt-1")).entries).toEqual(shared.entries);

    expect(host.bodies).toEqual(["/repo", "/custom"]);
  });

  it("gets each directory's catalog from a daemon that compares only the directory's last hash", async () => {
    const host = createHost({ comparesKnownHashes: false });
    await host.open("/repo");

    for (const cwd of worktrees) {
      expect((await host.open(cwd)).entries).toEqual(shared.entries);
    }
    expect(host.bodies).toEqual(["/repo", ...worktrees]);

    expect((await host.open("/wt-1")).entries).toEqual(shared.entries);
    expect(host.bodies).toHaveLength(6);
  });

  it("downloads a body again when storage lost it behind a launched cache", async () => {
    const host = createHost();
    await host.open("/repo");
    // Another window sharing this storage evicts the body after this one indexed it.
    const window = host.launch();
    expect(await window.cache.read(serverId, "/unopened")).toBeNull();
    const bodyKeys = [...host.storage.values.keys()].filter((key) => key.includes('"hash"'));
    for (const key of bodyKeys) host.storage.values.delete(key);

    expect((await window.open("/wt-1")).entries).toEqual(shared.entries);
    expect(host.bodies).toEqual(["/repo", "/wt-1"]);
    expect((await window.open("/wt-2")).entries).toEqual(shared.entries);
    expect(host.bodies).toEqual(["/repo", "/wt-1"]);
  });
});
