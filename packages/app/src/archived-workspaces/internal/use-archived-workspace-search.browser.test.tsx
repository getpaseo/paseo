import type { ArchivedWorkspacePayload } from "@getpaseo/protocol/messages";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AggregatedAgent } from "@/hooks/use-aggregated-agents";
import { useSessionStore } from "@/stores/session-store";
import {
  type ArchivedWorkspaceSearch,
  type ArchivedWorkspaceSearchSources,
  useArchivedWorkspaceSearch,
} from "./use-archived-workspace-search";
import type { ArchiveSearchHost } from "./use-archived-workspaces";

interface RecordedArchiveRequest {
  limit: number;
  query?: string;
  workspaceId?: string;
  includeBackground?: boolean;
  signal?: AbortSignal;
  resolve: (value: { workspaces: ArchivedWorkspacePayload[]; hasMore: boolean }) => void;
  reject: (error: Error) => void;
}

function archivedPayload(id: string, name: string): ArchivedWorkspacePayload {
  return {
    workspaceId: id,
    projectId: "prj-1",
    projectName: "paseo",
    name,
    branch: "main",
    archivedAt: "2026-12-01T10:00:00.000Z",
    agents: [{ id: `${id}-agent`, title: null, provider: "mock" }],
  };
}

function historyAgent(input: {
  id: string;
  serverId: string;
  workspaceId: string;
  workspaceName: string;
  title: string;
}): AggregatedAgent {
  const now = new Date("2026-12-01T10:00:00.000Z");
  return {
    id: input.id,
    serverId: input.serverId,
    serverLabel: input.serverId,
    title: input.title,
    status: "closed",
    turn: { phase: "open", turnId: null, startedAt: null, cancellationRequestId: null },
    lastActivityAt: now,
    cwd: "/repos/payments",
    workspaceId: input.workspaceId,
    provider: "claude",
    requiresAttention: false,
    attentionReason: null,
    attentionTimestamp: null,
    archivedAt: now,
    createdAt: now,
    labels: {},
    projectPlacement: {
      projectKey: "prj-payments",
      projectName: "payments",
      workspaceName: input.workspaceName,
      checkout: {
        cwd: "/repos/payments",
        isGit: true,
        currentBranch: "main",
        remoteUrl: null,
        worktreeRoot: "/repos/payments",
        isPaseoOwnedWorktree: false,
        mainRepoRoot: null,
      },
    },
  } as AggregatedAgent;
}

function createFakeArchiveHost(serverId = "host-1") {
  const requests: RecordedArchiveRequest[] = [];
  const client: ArchiveSearchHost["client"] = {
    listArchivedWorkspaces: (options) =>
      new Promise<{ workspaces: ArchivedWorkspacePayload[]; hasMore: boolean }>(
        (resolve, reject) => {
          const entry: RecordedArchiveRequest = {
            limit: options.limit ?? 200,
            query: options.query,
            workspaceId: options.workspaceId,
            includeBackground: options.includeBackground,
            signal: options.signal,
            resolve,
            reject,
          };
          requests.push(entry);
          if (options.signal) {
            if (options.signal.aborted) {
              reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
              return;
            }
            options.signal.addEventListener(
              "abort",
              () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" })),
              { once: true },
            );
          }
        },
      ),
  };
  return { serverId, client, requests };
}

const recorder: {
  latest?: ArchivedWorkspaceSearch;
  history: ArchivedWorkspaceSearch[];
} = { history: [] };

function SearchProbe({
  query,
  enabled,
  sources,
}: {
  query: string;
  enabled: boolean;
  sources: ArchivedWorkspaceSearchSources;
}) {
  const result = useArchivedWorkspaceSearch(query, { enabled, sources });
  recorder.latest = result;
  recorder.history.push(result);
  return (
    <div>
      <span data-testid="warm">{result.warmWorkspaces.map((w) => w.workspaceId).join(",")}</span>
      <span data-testid="workspaces">{result.workspaces.map((w) => w.workspaceId).join(",")}</span>
      <span data-testid="pending">{String(result.pending)}</span>
      <span data-testid="matched">{String(result.matchedByHost)}</span>
    </div>
  );
}

function mountSearch(input: {
  query: string;
  enabled: boolean;
  sources: ArchivedWorkspaceSearchSources;
}) {
  recorder.latest = undefined;
  recorder.history.length = 0;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <SearchProbe query={input.query} enabled={input.enabled} sources={input.sources} />
    </QueryClientProvider>,
  );
  return {
    view,
    latest: () => recorder.latest!,
    history: recorder.history,
    rerender(next: { query: string; enabled?: boolean; sources?: ArchivedWorkspaceSearchSources }) {
      view.rerender(
        <QueryClientProvider client={client}>
          <SearchProbe
            query={next.query}
            enabled={next.enabled ?? input.enabled}
            sources={next.sources ?? input.sources}
          />
        </QueryClientProvider>,
      );
    },
  };
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    vi.advanceTimersByTime(0);
  });
}

const EMPTY_SESSIONS = useSessionStore.getState().sessions;

describe("useArchivedWorkspaceSearch", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useSessionStore.setState({ sessions: EMPTY_SESSIONS });
  });

  afterEach(() => {
    useSessionStore.setState({ sessions: EMPTY_SESSIONS });
    vi.useRealTimers();
    cleanup();
  });

  it("never fires an unqueried limit: 200 search RPC on keystroke #1 before debounce ticks", async () => {
    const host = createFakeArchiveHost();
    const sources: ArchivedWorkspaceSearchSources = {
      connectedHosts: [{ serverId: host.serverId, client: host.client }],
      historyServerIds: [],
    };
    const harness = mountSearch({ query: "", enabled: true, sources });

    // Warm-200 slice warms on open without any search query.
    expect(host.requests).toHaveLength(1);
    expect(host.requests[0]).toMatchObject({ limit: 200, includeBackground: true });
    expect(host.requests[0]?.query).toBeUndefined();
    expect(harness.latest().pending).toBe(false);

    await act(async () => {
      host.requests[0]?.resolve({
        workspaces: [archivedPayload("w-warm", "Warm billing")],
        hasMore: true,
      });
    });
    await flushMicrotasks();
    expect(harness.latest().warmWorkspaces.map((w) => w.workspaceId)).toEqual(["w-warm"]);

    // Keystroke #1 must NOT fire an unqueried limit: 200 burst before debounce ticks.
    harness.rerender({ query: "b" });
    expect(host.requests).toHaveLength(1);
    expect(harness.latest().pending).toBe(true);
    expect(harness.latest().warmWorkspaces.map((w) => w.workspaceId)).toEqual(["w-warm"]);

    // Debounce ticks after 200ms and sends the queried search RPC.
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(host.requests).toHaveLength(2);
    expect(host.requests[1]).toMatchObject({
      limit: 200,
      query: "b",
      includeBackground: true,
    });
  });

  it("retains previous search results without flashing empty when debounced queryKey changes", async () => {
    const host = createFakeArchiveHost();
    const sources: ArchivedWorkspaceSearchSources = {
      connectedHosts: [{ serverId: host.serverId, client: host.client }],
      historyServerIds: [],
    };
    const harness = mountSearch({
      query: "b",
      enabled: true,
      sources,
    });

    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    const reqB = host.requests.find((r) => r.query === "b")!;
    await act(async () => {
      reqB.resolve({
        workspaces: [archivedPayload("w-1", "Billing cleanup")],
        hasMore: false,
      });
    });
    await flushMicrotasks();
    expect(harness.latest().workspaces.map((w) => w.workspaceId)).toEqual(["w-1"]);
    expect(harness.latest().matchedByHost).toBe(true);

    // Typing "bi" and advancing debounce changes queryKey: must NEVER flash to 0 rows.
    harness.history.length = 0;
    harness.rerender({ query: "bi" });
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(harness.latest().workspaces.map((w) => w.workspaceId)).toEqual(["w-1"]);
    expect(harness.latest().matchedByHost).toBe(false);
    expect(harness.latest().pending).toBe(true);
    expect(harness.history.every((entry) => entry.workspaces.length > 0)).toBe(true);
  });

  it("cancels in-flight RPCs on backspace to empty and discards stale replies", async () => {
    const host = createFakeArchiveHost();
    const sources: ArchivedWorkspaceSearchSources = {
      connectedHosts: [{ serverId: host.serverId, client: host.client }],
      historyServerIds: [],
    };
    const harness = mountSearch({ query: "billing", enabled: true, sources });

    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    const reqBilling = host.requests.find((r) => r.query === "billing")!;
    expect(reqBilling.signal?.aborted).toBe(false);

    // Backspace all the way to empty while RPC is still in flight.
    harness.rerender({ query: "" });
    expect(reqBilling.signal?.aborted).toBe(true);
    expect(harness.latest().workspaces).toEqual([]);
    expect(harness.latest().pending).toBe(false);

    // Even if a slow transport ignores abort and resolves late, nothing pops back in.
    await act(async () => {
      reqBilling.resolve({
        workspaces: [archivedPayload("w-late", "Billing late")],
        hasMore: false,
      });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(harness.latest().workspaces).toEqual([]);

    // Typing a fresh query "x" quickly after clearing never fires the old "billing" query.
    harness.rerender({ query: "x" });
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(host.requests.filter((r) => r.query === "billing")).toHaveLength(1);
    expect(host.requests.filter((r) => r.query === "x")).toHaveLength(1);
  });

  it("merges legacy history hosts and excludes active workspaces from real session store", async () => {
    useSessionStore.setState({
      sessions: {
        "legacy-host": {
          workspaces: new Map([["active-ws", {} as never]]),
        } as never,
      },
    });
    const sources: ArchivedWorkspaceSearchSources = {
      connectedHosts: [],
      historyServerIds: ["legacy-host"],
      history: {
        agents: [
          historyAgent({
            id: "a-active",
            serverId: "legacy-host",
            workspaceId: "active-ws",
            workspaceName: "Billing active",
            title: "Active chat",
          }),
          historyAgent({
            id: "a-archived",
            serverId: "legacy-host",
            workspaceId: "archived-ws",
            workspaceName: "Billing legacy",
            title: "Archived chat",
          }),
        ],
        isLoading: false,
        isPreviousResults: false,
      },
    };
    const harness = mountSearch({ query: "billing", enabled: true, sources });

    await act(async () => {
      vi.advanceTimersByTime(200);
    });

    expect(harness.latest().workspaces.map((w) => w.workspaceId)).toEqual(["archived-ws"]);
    expect(harness.latest().pending).toBe(false);
    expect(harness.latest().matchedByHost).toBe(true);
  });

  it("reports pending=false immediately when no searchable host is connected", () => {
    const harness = mountSearch({
      query: "billing",
      enabled: true,
      sources: { connectedHosts: [], historyServerIds: [] },
    });
    expect(harness.latest().pending).toBe(false);
    expect(harness.latest().warmWorkspaces).toEqual([]);
    expect(harness.latest().workspaces).toEqual([]);
  });
});
