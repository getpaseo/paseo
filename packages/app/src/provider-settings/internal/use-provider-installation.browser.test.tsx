import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type {
  GetProvidersSnapshotResponseMessage,
  ProviderInstallation,
  ProviderInstallationUpdate,
  ProviderInstallationUpdateCheck,
} from "@getpaseo/protocol/messages";
import { QueryClientProvider, skipToken, useQuery } from "@tanstack/react-query";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { askProviderInstallationAgain, installationQueryKey } from "@/data/provider-installation";
import { providersSnapshotQueryKey } from "@/data/providers-snapshot";
import { HostRuntimeStoreProvider, type HostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { renderInHost } from "./render-in-host";
import { hostWith } from "./settings-host";
import {
  useProviderInstallation,
  type ProviderInstallationRead,
} from "./use-provider-installation";
import { releasable } from "@/test/releasable";

interface Request<Result> {
  answer: (result: Result) => void;
  fail: (message: string) => void;
}

/** The part of the client an installation is read through. */
type HostClient = Pick<
  DaemonClient,
  "inspectProviderInstallation" | "checkProviderUpdates" | "observeProviderUpdates"
>;
type Inspection = Awaited<ReturnType<HostClient["inspectProviderInstallation"]>>;
type UpdateCheck = Awaited<ReturnType<HostClient["checkProviderUpdates"]>>;
type UpdateObservation = ReturnType<HostClient["observeProviderUpdates"]>;
type UpdateListener = Parameters<UpdateObservation["subscribe"]>[0];

/** A host that answers each inspection and update check only when told to. */
function installationHost() {
  const inspections: Request<ProviderInstallation>[] = [];
  const updateChecks: Request<ProviderInstallationUpdateCheck>[] = [];
  const observersByProvider = new Map<string, Set<UpdateListener>>();
  const subscribeCounts = new Map<string, number>();
  const releaseCounts = new Map<string, number>();
  const observersFor = (provider: string) => {
    let listeners = observersByProvider.get(provider);
    if (!listeners) {
      listeners = new Set<UpdateListener>();
      observersByProvider.set(provider, listeners);
    }
    return listeners;
  };
  /** Tells whoever observes `provider`'s update where it stands. */
  const reportUpdate = (
    operation: ProviderInstallationUpdate["operation"],
    provider = "claude-work",
  ) => {
    for (const observer of observersFor(provider)) {
      observer.update?.({
        type: "provider.installation.update.progress",
        payload: { provider, operation, output: [] },
      });
    }
  };
  const client: HostClient = {
    inspectProviderInstallation: (provider) =>
      new Promise<Inspection>((resolve) => {
        const answered = { requestId: "inspect", provider };
        inspections.push({
          answer: (installation) => resolve({ ...answered, installation, error: null }),
          fail: (error) => resolve({ ...answered, installation: null, error }),
        });
      }),
    checkProviderUpdates: (provider) =>
      new Promise<UpdateCheck>((resolve) => {
        const answered = { requestId: "updates", provider };
        updateChecks.push({
          answer: (updateCheck) => resolve({ ...answered, updateCheck, error: null }),
          fail: (error) => resolve({ ...answered, updateCheck: null, error }),
        });
      }),
    observeProviderUpdates: (provider) => {
      subscribeCounts.set(provider, (subscribeCounts.get(provider) ?? 0) + 1);
      const listeners = observersFor(provider);
      const base = releasable();
      return {
        subscriptionId: null,
        ready: new Promise<never>(() => {}),
        subscribe: (observer) => {
          listeners.add(observer);
          return () => listeners.delete(observer);
        },
        closed: base.closed,
        release: () => {
          releaseCounts.set(provider, (releaseCounts.get(provider) ?? 0) + 1);
          return base.release();
        },
      };
    },
  };
  return {
    client,
    inspections,
    updateChecks,
    subscribeCounts,
    releaseCounts,
    reportUpdate,
  };
}

const installed = (version: string): ProviderInstallation => ({
  inspection: { status: "installed", version },
});
const unreadable: ProviderInstallation = {
  inspection: { status: "error", message: "Could not run the program" },
};
const newer = (version: string): ProviderInstallationUpdateCheck => ({
  status: "available",
  versions: [version],
});

/** A provider with a required API key, saved with these values. */
function saved(
  values: Record<string, unknown> = {},
  { keyStored = true, provider = "claude-work" } = {},
): ProviderSnapshotEntry {
  return {
    provider,
    status: "ready",
    enabled: true,
    instanceSettings: {
      fields: [{ type: "secret", key: "apiKey", label: "API key", required: true }],
      values: values as NonNullable<ProviderSnapshotEntry["instanceSettings"]>["values"],
      secretStatus: { apiKey: keyStored },
    },
  };
}

const keyMissing = saved({}, { keyStored: false });

/** The part of the runtime store the hook reads: each host's client and online status. */
function storeFor(hosts: Record<string, { client: HostClient }>): HostRuntimeStore {
  return {
    subscribe: () => () => {},
    getClient: (serverId: string) => hosts[serverId]?.client ?? null,
    getSnapshot: (serverId: string) => ({
      client: hosts[serverId]?.client ?? null,
      connectionStatus: hosts[serverId]?.client ? "online" : "connecting",
    }),
  } as unknown as HostRuntimeStore;
}

/**
 * A provider's page: the hook, fed by the snapshot cache the settings writer updates. `host` and
 * `otherHost` both know the provider, as `claude-work` and `codex`.
 */
function openPage({ snapshot = [saved()] }: { snapshot?: ProviderSnapshotEntry[] | null } = {}) {
  const settings = hostWith({});
  const { queryClient } = settings;
  queryClient.setDefaultOptions({ queries: { retry: false } });
  const hosts = { host: installationHost(), otherHost: installationHost() };
  for (const serverId of Object.keys(hosts)) {
    const sessions = useSessionStore.getState();
    sessions.initializeSession(serverId, null);
    onTestFinished(() => sessions.clearSession(serverId));
    sessions.updateSessionServerInfo(serverId, {
      serverId,
      hostname: serverId,
      version: null,
      features: { providerInstallation: true },
    });
  }
  const store = storeFor(hosts);

  const publish = (entries: ProviderSnapshotEntry[], serverId = "host") =>
    queryClient.setQueryData(providersSnapshotQueryKey(serverId), {
      requestId: "push",
      entries,
      generatedAt: "pushed",
    });
  if (snapshot) publish(snapshot);
  publish([saved()], "otherHost");

  let latest: ProviderInstallationRead | undefined;
  /** What every render showed for Installation and Updates, oldest first. */
  const rendered: string[] = [];
  const renderedUpdates: string[] = [];
  function Page({ serverId, provider }: { serverId: string; provider: string }) {
    const { data } = useQuery<GetProvidersSnapshotResponseMessage["payload"]>({
      queryKey: providersSnapshotQueryKey(serverId),
      queryFn: skipToken,
    });
    const entry = data?.entries.find((candidate) => candidate.provider === provider) ?? null;
    latest = useProviderInstallation({ serverId, provider, entry });
    rendered.push(latest.state.status);
    renderedUpdates.push(latest.updates.status);
    return null;
  }
  const tree = (serverId: string, provider: string) => (
    <QueryClientProvider client={queryClient}>
      <HostRuntimeStoreProvider store={store}>
        <Page serverId={serverId} provider={provider} />
      </HostRuntimeStoreProvider>
    </QueryClientProvider>
  );
  const rerender = renderInHost(tree("host", "claude-work"));

  /** Writes the key. The host's push reaches the page before the host answers the write. */
  const writeKey = async (value: string | null) => {
    const entries = [saved({}, { keyStored: value !== null })];
    const answerWrite = settings.holdSecretReplies();
    const written = settings.writer().saveSecret("apiKey", value);
    publish(entries);
    answerWrite();
    await expect.poll(() => settings.snapshots.length).toBeGreaterThan(0);
    settings.snapshots.shift()?.("after the write", entries);
    await written;
  };

  return {
    ...hosts,
    queryClient,
    publish,
    writeKey,
    rendered,
    renderedUpdates,
    show: ({ serverId = "host", provider = "claude-work" }) => rerender(tree(serverId, provider)),
    unmount: () => rerender(null),
    refresh: () => latest?.refresh(),
    read: () => ({ installation: latest?.state, updates: latest?.updates }),
    beforeAsking: () => ({
      installation: latest?.beforeAsking.state,
      updates: latest?.beforeAsking.updates,
    }),
    updateStatus: () => latest?.action?.current?.operation.status,
  };
}

type Page = ReturnType<typeof openPage>;

const checking = { installation: { status: "loading" }, updates: { status: "hidden" } };
const showing = (version: string, available: string) => ({
  installation: { status: "ready", installation: installed(version) },
  updates: { status: "ready", updateCheck: newer(available) },
});
const noSection = { installation: { status: "unsupported" }, updates: { status: "hidden" } };

/** The request a host received `ordinal`-th, once it has arrived. */
async function nth<Result>(requests: Request<Result>[], ordinal: number) {
  await expect.poll(() => requests.length).toBeGreaterThanOrEqual(ordinal);
  return requests[ordinal - 1] as Request<Result>;
}

/** Lets the host answer the page's `ordinal`-th inspection and update check. */
async function answer(page: Page, ordinal: number, version: string, available: string) {
  (await nth(page.host.inspections, ordinal)).answer(installed(version));
  (await nth(page.host.updateChecks, ordinal)).answer(newer(available));
  await expect.poll(page.read).toEqual(showing(version, available));
}

const asked = (page: Page) => [page.host.inspections.length, page.host.updateChecks.length];

describe("a provider's installation", () => {
  it("is asked for again after a setting is saved, keeping the last answers until then", async () => {
    const page = openPage();
    await answer(page, 1, "1.0.0", "2.0.0");
    page.rendered.length = 0;

    page.publish([saved({ baseUrl: "https://llm.example.test" })]);

    await expect.poll(() => asked(page)).toEqual([2, 2]);
    expect(page.read()).toEqual(showing("1.0.0", "2.0.0"));
    expect(page.rendered).not.toContain("loading");
    await answer(page, 2, "1.1.0", "2.1.0");
  });

  it("is inspected and checked for updates again when refreshed", async () => {
    const page = openPage();
    await answer(page, 1, "1.0.0", "2.0.0");

    page.refresh();

    await answer(page, 2, "1.1.0", "2.1.0");
  });

  it("says Checking only when the last answer was not a success", async () => {
    const page = openPage();
    await expect.poll(page.read).toEqual(checking);

    (await nth(page.host.inspections, 1)).answer(unreadable);
    await expect
      .poll(page.read)
      .toMatchObject({ installation: { status: "ready", installation: unreadable } });

    page.publish([saved({ configDir: "a" })]);
    await nth(page.host.inspections, 2);
    await expect.poll(page.read).toEqual(checking);
    (await nth(page.host.inspections, 2)).answer(installed("1.0.0"));
    await expect
      .poll(page.read)
      .toMatchObject({ installation: { status: "ready", installation: installed("1.0.0") } });

    page.publish([saved({ configDir: "b" })]);
    await nth(page.host.inspections, 3);
    expect(page.read().installation).toEqual({
      status: "ready",
      installation: installed("1.0.0"),
    });
    (await nth(page.host.inspections, 3)).fail("Timed out");
    await expect
      .poll(page.read)
      .toMatchObject({ installation: { status: "error", message: "Timed out" } });

    // The success from before the failure does not come back.
    page.publish([saved({ configDir: "c" })]);
    await nth(page.host.inspections, 4);
    await expect.poll(page.read).toEqual(checking);
  });

  it("does not keep an update check that could not tell", async () => {
    const page = openPage();
    (await nth(page.host.inspections, 1)).answer(installed("1.0.0"));
    (await nth(page.host.updateChecks, 1)).answer({
      status: "error",
      message: "Registry unreachable",
    });
    await expect.poll(() => page.read().updates?.status).toBe("ready");

    page.publish([saved({ configDir: "a" })]);

    await nth(page.host.inspections, 2);
    await expect.poll(page.read).toEqual({
      installation: { status: "ready", installation: installed("1.0.0") },
      updates: { status: "loading" },
    });
  });

  it("keeps the newest answer when one for earlier settings arrives late", async () => {
    const page = openPage();
    const slow = await nth(page.host.inspections, 1);
    page.publish([saved({ configDir: "a" })]);
    (await nth(page.host.inspections, 2)).answer(installed("2.0.0"));
    (await nth(page.host.updateChecks, 1)).answer(newer("3.0.0"));
    await expect.poll(page.read).toEqual(showing("2.0.0", "3.0.0"));

    slow.answer(installed("1.0.0"));
    page.publish([saved({ configDir: "b" })]);

    await nth(page.host.inspections, 3);
    expect(page.read()).toEqual(showing("2.0.0", "3.0.0"));
  });

  it.each([
    { from: "another host", to: { serverId: "otherHost" }, asks: "otherHost" as const },
    { from: "another provider", to: { provider: "codex" }, asks: "host" as const },
  ])("shows nothing from $from, and inspects before checking for updates", async ({ to, asks }) => {
    const page = openPage({ snapshot: [saved(), saved({}, { provider: "codex" })] });
    await answer(page, 1, "1.0.0", "2.0.0");
    const host = page[asks];
    const before = { inspections: host.inspections.length, checks: host.updateChecks.length };

    page.show(to);

    const inspection = await nth(host.inspections, before.inspections + 1);
    expect(page.read()).toEqual(checking);
    expect(host.updateChecks).toHaveLength(before.checks);
    inspection.answer(installed("9.0.0"));
    await nth(host.updateChecks, before.checks + 1);
    await expect.poll(page.read).toEqual({
      installation: { status: "ready", installation: installed("9.0.0") },
      updates: { status: "loading" },
    });
  });

  it("is neither shown nor asked for while a required secret is missing", async () => {
    const page = openPage({ snapshot: [keyMissing] });

    page.refresh();

    expect(page.read()).toEqual(noSection);
    expect(page.beforeAsking()).toEqual(checking);
    expect(asked(page)).toEqual([0, 0]);

    page.publish([saved()]);
    await answer(page, 1, "1.0.0", "2.0.0");
  });

  it("shows before asking what it goes on showing while the host is asked", async () => {
    const page = openPage();
    await answer(page, 1, "1.0.0", "2.0.0");
    await page.writeKey(null);
    await expect.poll(page.read).toEqual(noSection);
    const before = page.beforeAsking();
    expect(before).toEqual(showing("1.0.0", "2.0.0"));

    page.publish([saved({ baseUrl: "https://llm.example.test" })]);

    await expect.poll(() => asked(page)).toEqual([2, 2]);
    expect(page.read()).toEqual(before);
  });

  it("leaves the page when the secret is cleared, without asking again", async () => {
    const page = openPage();
    await answer(page, 1, "1.0.0", "2.0.0");

    await page.writeKey(null);

    await expect.poll(page.read).toEqual(noSection);
    expect(asked(page)).toEqual([1, 1]);
  });

  it("keeps following a running update after the secret is cleared", async () => {
    const page = openPage();
    await answer(page, 1, "1.0.0", "2.0.0");
    const operation = { id: "update-1", startedAt: "2026-01-01T00:00:00.000Z" };
    page.host.reportUpdate({ ...operation, status: "running" });

    await page.writeKey(null);
    await expect.poll(page.read).toEqual(noSection);
    page.host.reportUpdate({
      ...operation,
      status: "succeeded",
      finishedAt: "2026-01-01T00:01:00.000Z",
    });

    await expect.poll(page.updateStatus).toBe("succeeded");
    expect(asked(page)).toEqual([1, 1]);
  });

  it("is not asked for before the host's snapshot names the provider", async () => {
    const page = openPage({ snapshot: null });

    await expect.poll(page.read).toEqual(checking);
    expect(asked(page)).toEqual([0, 0]);
  });
});

describe("saving a secret", () => {
  it("asks once when the key is saved for the first time", async () => {
    const page = openPage({ snapshot: [keyMissing] });

    await page.writeKey("sk-first");

    // A second request would have replaced the first, whose answer would then never show.
    await answer(page, 1, "1.0.0", "2.0.0");
    expect(asked(page)).toEqual([1, 1]);
  });

  it("asks again when a stored key is replaced, keeping the last answers", async () => {
    const page = openPage();
    await answer(page, 1, "1.0.0", "2.0.0");

    await page.writeKey("sk-replaced");

    await expect.poll(() => asked(page)).toEqual([2, 2]);
    expect(page.read()).toEqual(showing("1.0.0", "2.0.0"));
  });

  it("drops a request made before the key was replaced", async () => {
    const page = openPage();
    const slow = await nth(page.host.inspections, 1);

    await page.writeKey("sk-replaced");

    const current = await nth(page.host.inspections, 2);
    slow.answer(installed("0.9.0"));
    current.answer(installed("1.0.0"));
    await expect
      .poll(page.read)
      .toMatchObject({ installation: { status: "ready", installation: installed("1.0.0") } });
  });

  it("asks afresh when the key is cleared and saved again before the first answer", async () => {
    const page = openPage();
    const slow = await nth(page.host.inspections, 1);

    await page.writeKey(null);
    await expect.poll(page.read).toEqual(noSection);
    await page.writeKey("sk-next");

    const current = await nth(page.host.inspections, 2);
    slow.answer(installed("0.9.0"));
    current.answer(installed("1.0.0"));
    await expect
      .poll(page.read)
      .toMatchObject({ installation: { status: "ready", installation: installed("1.0.0") } });
  });
});

describe("cache stability and shared update observation", () => {
  it("tapping between providers after >30s triggers no extra RPCs or subscribe churn", async () => {
    let now = Date.now();
    const dateNow = vi.spyOn(Date, "now").mockImplementation(() => now);
    onTestFinished(() => dateNow.mockRestore());

    const settings = hostWith({});
    const { queryClient } = settings;
    queryClient.setDefaultOptions({ queries: { retry: false } });
    const host = installationHost();
    const sessions = useSessionStore.getState();
    sessions.initializeSession("host", null);
    onTestFinished(() => sessions.clearSession("host"));
    sessions.updateSessionServerInfo("host", {
      serverId: "host",
      hostname: "host",
      version: null,
      features: { providerInstallation: true },
    });
    const store = storeFor({ host });
    const claude = saved({}, { provider: "claude-work" });
    const codex = saved({}, { provider: "codex" });
    queryClient.setQueryData(providersSnapshotQueryKey("host"), {
      requestId: "push",
      entries: [claude, codex],
      generatedAt: "pushed",
    });

    const reads = new Map<string, ProviderInstallationRead>();
    const detailRendered: string[] = [];
    function Row({ entry }: { entry: ProviderSnapshotEntry }) {
      const read = useProviderInstallation({ serverId: "host", provider: entry.provider, entry });
      reads.set(`row:${entry.provider}`, read);
      return null;
    }
    function Detail({ entry }: { entry: ProviderSnapshotEntry }) {
      const read = useProviderInstallation({ serverId: "host", provider: entry.provider, entry });
      reads.set("detail", read);
      detailRendered.push(read.state.status);
      return null;
    }
    const render = (selected: ProviderSnapshotEntry) => (
      <QueryClientProvider client={queryClient}>
        <HostRuntimeStoreProvider store={store}>
          <Row entry={claude} />
          <Row entry={codex} />
          <Detail key={selected.provider} entry={selected} />
        </HostRuntimeStoreProvider>
      </QueryClientProvider>
    );

    const rerender = renderInHost(render(claude));
    (await nth(host.inspections, 1)).answer(installed("1.0.0"));
    (await nth(host.inspections, 2)).answer(installed("2.0.0"));
    (await nth(host.updateChecks, 1)).answer(newer("1.1.0"));
    (await nth(host.updateChecks, 2)).answer(newer("2.1.0"));
    await expect.poll(() => reads.get("detail")?.updates.status).toBe("ready");

    const inspectsBefore = host.inspections.length;
    const checksBefore = host.updateChecks.length;
    const subscribesClaudeBefore = host.subscribeCounts.get("claude-work");
    const subscribesCodexBefore = host.subscribeCounts.get("codex");

    // Advance past 30 seconds before tapping A -> B -> A.
    now += 60_000;
    detailRendered.length = 0;

    rerender(render(codex));
    expect(reads.get("detail")?.state).toEqual({
      status: "ready",
      installation: installed("2.0.0"),
    });
    rerender(render(claude));
    expect(reads.get("detail")?.state).toEqual({
      status: "ready",
      installation: installed("1.0.0"),
    });

    expect(host.inspections).toHaveLength(inspectsBefore);
    expect(host.updateChecks).toHaveLength(checksBefore);
    expect(subscribesClaudeBefore).toBe(1);
    expect(subscribesCodexBefore).toBe(1);
    expect(host.subscribeCounts.get("claude-work")).toBe(1);
    expect(host.subscribeCounts.get("codex")).toBe(1);
    expect(host.releaseCounts.get("claude-work") ?? 0).toBe(0);
    expect(host.releaseCounts.get("codex") ?? 0).toBe(0);
    expect(detailRendered).not.toContain("loading");
  });

  it("keeps settled error and unknown answers visible during a same-key background refetch", async () => {
    const page = openPage();
    (await nth(page.host.inspections, 1)).answer(unreadable);
    await expect
      .poll(page.read)
      .toMatchObject({ installation: { status: "ready", installation: unreadable } });

    page.rendered.length = 0;
    page.refresh();
    await nth(page.host.inspections, 2);
    // Wait for React Query to notify the hook about the background fetch.
    await expect.poll(() => page.queryClient.isFetching()).toBeGreaterThan(0);
    await expect.poll(() => page.rendered.length).toBeGreaterThan(0);
    expect(page.read().installation).toEqual({ status: "ready", installation: unreadable });
    expect(page.rendered).not.toContain("loading");

    (await nth(page.host.inspections, 2)).answer(installed("1.0.0"));
    (await nth(page.host.updateChecks, 1)).answer({
      status: "error",
      message: "Registry unreachable",
    });
    await expect
      .poll(() => page.read().updates)
      .toEqual({
        status: "ready",
        updateCheck: { status: "error", message: "Registry unreachable" },
      });

    page.renderedUpdates.length = 0;
    page.refresh();
    await nth(page.host.updateChecks, 2);
    await expect.poll(() => page.queryClient.isFetching()).toBeGreaterThan(0);
    await expect.poll(() => page.renderedUpdates.length).toBeGreaterThan(0);
    expect(page.read().updates).toEqual({
      status: "ready",
      updateCheck: { status: "error", message: "Registry unreachable" },
    });
    expect(page.renderedUpdates).not.toContain("loading");

    (await nth(page.host.updateChecks, 2)).answer({
      status: "unknown",
      message: "Cannot determine",
    });
    await expect
      .poll(() => page.read().updates)
      .toEqual({
        status: "ready",
        updateCheck: { status: "unknown", message: "Cannot determine" },
      });

    page.renderedUpdates.length = 0;
    page.refresh();
    await nth(page.host.updateChecks, 3);
    await expect.poll(() => page.queryClient.isFetching()).toBeGreaterThan(0);
    await expect.poll(() => page.renderedUpdates.length).toBeGreaterThan(0);
    expect(page.read().updates).toEqual({
      status: "ready",
      updateCheck: { status: "unknown", message: "Cannot determine" },
    });
    expect(page.renderedUpdates).not.toContain("loading");
  });

  it("keeps a settled query error visible during a same-key background refetch", async () => {
    const page = openPage();
    (await nth(page.host.inspections, 1)).answer(installed("1.0.0"));
    await expect
      .poll(page.read)
      .toMatchObject({ installation: { status: "ready", installation: installed("1.0.0") } });

    page.refresh();
    (await nth(page.host.inspections, 2)).fail("Timed out");
    await expect
      .poll(page.read)
      .toMatchObject({ installation: { status: "error", message: "Timed out" } });

    page.rendered.length = 0;
    page.refresh();
    await nth(page.host.inspections, 3);
    await expect.poll(() => page.queryClient.isFetching()).toBeGreaterThan(0);
    await expect.poll(() => page.rendered.length).toBeGreaterThan(0);
    expect(page.read().installation).toEqual({ status: "error", message: "Timed out" });
    expect(page.rendered).not.toContain("loading");
  });

  it("routes update progress by provider and releases once the last consumer unmounts", async () => {
    const settings = hostWith({});
    const { queryClient } = settings;
    queryClient.setDefaultOptions({ queries: { retry: false } });
    const host = installationHost();
    const sessions = useSessionStore.getState();
    sessions.initializeSession("host", null);
    onTestFinished(() => sessions.clearSession("host"));
    sessions.updateSessionServerInfo("host", {
      serverId: "host",
      hostname: "host",
      version: null,
      features: { providerInstallation: true },
    });
    const store = storeFor({ host });
    const claude = saved({}, { provider: "claude-work" });
    const codex = saved({}, { provider: "codex" });
    queryClient.setQueryData(providersSnapshotQueryKey("host"), {
      requestId: "push",
      entries: [claude, codex],
      generatedAt: "pushed",
    });

    const reads = new Map<string, ProviderInstallationRead>();
    function Consumer({ id, entry }: { id: string; entry: ProviderSnapshotEntry }) {
      reads.set(id, useProviderInstallation({ serverId: "host", provider: entry.provider, entry }));
      return null;
    }
    const render = (showClaudeDetail: boolean, showClaudeRow: boolean, showCodexRow: boolean) => (
      <QueryClientProvider client={queryClient}>
        <HostRuntimeStoreProvider store={store}>
          {showClaudeRow ? <Consumer id="row:claude" entry={claude} /> : null}
          {showCodexRow ? <Consumer id="row:codex" entry={codex} /> : null}
          {showClaudeDetail ? <Consumer id="detail:claude" entry={claude} /> : null}
        </HostRuntimeStoreProvider>
      </QueryClientProvider>
    );

    const rerender = renderInHost(render(true, true, true));
    expect(host.subscribeCounts.get("claude-work")).toBe(1);
    expect(host.subscribeCounts.get("codex")).toBe(1);

    const claudeOp = { id: "claude-op", startedAt: "2026-01-01T00:00:00.000Z" };
    const codexOp = { id: "codex-op", startedAt: "2026-01-01T00:00:00.000Z" };
    host.reportUpdate({ ...claudeOp, status: "running" }, "claude-work");
    await expect
      .poll(() => reads.get("row:claude")?.action?.current?.operation.id)
      .toBe("claude-op");
    expect(reads.get("detail:claude")?.action?.current?.operation.id).toBe("claude-op");
    expect(reads.get("row:codex")?.action?.current).toBeNull();

    host.reportUpdate({ ...codexOp, status: "running" }, "codex");
    await expect.poll(() => reads.get("row:codex")?.action?.current?.operation.id).toBe("codex-op");
    expect(reads.get("row:claude")?.action?.current?.operation.id).toBe("claude-op");
    expect(reads.get("detail:claude")?.action?.current?.operation.id).toBe("claude-op");

    // Unmount detail while claude row stays mounted: no release yet.
    rerender(render(false, true, true));
    expect(host.releaseCounts.get("claude-work") ?? 0).toBe(0);
    expect(host.releaseCounts.get("codex") ?? 0).toBe(0);

    // Unmount last claude consumer: release once for claude only.
    rerender(render(false, false, true));
    expect(host.releaseCounts.get("claude-work")).toBe(1);
    expect(host.releaseCounts.get("codex") ?? 0).toBe(0);

    // Unmount last codex consumer: release once for codex.
    rerender(render(false, false, false));
    expect(host.releaseCounts.get("codex")).toBe(1);
  });

  it("keeps observations isolated per client when a client is replaced", async () => {
    const settings = hostWith({});
    const { queryClient } = settings;
    queryClient.setDefaultOptions({ queries: { retry: false } });
    const first = installationHost();
    const second = installationHost();
    const sessions = useSessionStore.getState();
    sessions.initializeSession("host", null);
    onTestFinished(() => sessions.clearSession("host"));
    sessions.updateSessionServerInfo("host", {
      serverId: "host",
      hostname: "host",
      version: null,
      features: { providerInstallation: true },
    });
    const claude = saved({}, { provider: "claude-work" });
    queryClient.setQueryData(providersSnapshotQueryKey("host"), {
      requestId: "push",
      entries: [claude],
      generatedAt: "pushed",
    });

    const reads = new Map<string, ProviderInstallationRead>();
    function Consumer({ id }: { id: string }) {
      reads.set(
        id,
        useProviderInstallation({ serverId: "host", provider: "claude-work", entry: claude }),
      );
      return null;
    }
    const storeA = storeFor({ host: first });
    const storeB = storeFor({ host: second });
    const rerender = renderInHost(
      <QueryClientProvider client={queryClient}>
        <HostRuntimeStoreProvider key="a" store={storeA}>
          <Consumer id="a" />
        </HostRuntimeStoreProvider>
      </QueryClientProvider>,
    );
    expect(first.subscribeCounts.get("claude-work")).toBe(1);

    rerender(
      <QueryClientProvider client={queryClient}>
        <HostRuntimeStoreProvider key="a" store={storeA}>
          <Consumer id="a" />
        </HostRuntimeStoreProvider>
        <HostRuntimeStoreProvider key="b" store={storeB}>
          <Consumer id="b" />
        </HostRuntimeStoreProvider>
      </QueryClientProvider>,
    );
    expect(first.subscribeCounts.get("claude-work")).toBe(1);
    expect(second.subscribeCounts.get("claude-work")).toBe(1);

    second.reportUpdate(
      { id: "second-op", startedAt: "2026-01-01T00:00:00.000Z", status: "running" },
      "claude-work",
    );
    await expect.poll(() => reads.get("b")?.action?.current?.operation.id).toBe("second-op");
    expect(reads.get("a")?.action?.current).toBeNull();

    // Unmount client A consumer: releases client A without touching client B.
    rerender(
      <QueryClientProvider client={queryClient}>
        <HostRuntimeStoreProvider key="b" store={storeB}>
          <Consumer id="b" />
        </HostRuntimeStoreProvider>
      </QueryClientProvider>,
    );
    expect(first.releaseCounts.get("claude-work")).toBe(1);
    expect(second.subscribeCounts.get("claude-work")).toBe(1);
    expect(second.releaseCounts.get("claude-work") ?? 0).toBe(0);
  });

  it("refetches on remount after invalidation even with warm cache", async () => {
    const page = openPage();
    await answer(page, 1, "1.0.0", "2.0.0");

    page.unmount();
    askProviderInstallationAgain(page.queryClient, "host", "claude-work");
    const isInvalidated = () => {
      const queries = page.queryClient
        .getQueryCache()
        .findAll({ queryKey: installationQueryKey("host", "claude-work") });
      return queries.every((query) => query.state.isInvalidated);
    };
    await expect.poll(isInvalidated).toBe(true);

    page.show({ serverId: "host", provider: "claude-work" });
    await answer(page, 2, "1.1.0", "2.1.0");
  });

  it("refetches installation and updates after a running update succeeds", async () => {
    const page = openPage();
    await answer(page, 1, "1.0.0", "2.0.0");

    const operation = { id: "update-2", startedAt: "2026-01-01T00:00:00.000Z" };
    page.host.reportUpdate({ ...operation, status: "running" }, "claude-work");
    await expect.poll(page.updateStatus).toBe("running");

    page.host.reportUpdate(
      { ...operation, status: "succeeded", finishedAt: "2026-01-01T00:01:00.000Z" },
      "claude-work",
    );
    await expect.poll(page.updateStatus).toBe("succeeded");
    await answer(page, 2, "2.0.0", "2.1.0");
  });
});
