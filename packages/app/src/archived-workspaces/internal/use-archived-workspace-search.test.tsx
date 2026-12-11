/** @vitest-environment jsdom */
import React, { type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ArchivedWorkspacePayload } from "@getpaseo/protocol/messages";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useArchivedWorkspaceSearch } from "./use-archived-workspace-search";

interface RecordedArchiveRequest {
  limit: number;
  query?: string;
  workspaceId?: string;
  includeBackground?: boolean;
  signal?: AbortSignal;
  resolve: (value: { workspaces: ArchivedWorkspacePayload[]; hasMore: boolean }) => void;
  reject: (error: Error) => void;
}

const runtime = vi.hoisted(() => ({
  hosts: [] as Array<{
    serverId: string;
    client: {
      listArchivedWorkspaces: (options: {
        limit: number;
        query?: string;
        workspaceId?: string;
        includeBackground?: boolean;
        signal?: AbortSignal;
      }) => Promise<{ workspaces: ArchivedWorkspacePayload[]; hasMore: boolean }>;
    };
  }>,
  listingIds: [] as string[],
}));

vi.mock("./live-hosts", () => ({
  archivedWorkspacesQueryKey: (serverId: string) => ["archivedWorkspaces", serverId] as const,
  refreshArchivedWorkspaces: vi.fn(),
  useArchiveHosts: () => runtime.hosts,
  useArchiveListingServerIds: () => runtime.listingIds,
}));

vi.mock("@/runtime/host-runtime", () => ({
  useHosts: () => runtime.hosts.map((host) => ({ serverId: host.serverId, label: host.serverId })),
}));

vi.mock("@/hooks/use-agent-history", () => ({
  useAgentHistory: () => ({
    agents: [],
    isLoading: false,
    isPreviousResults: false,
  }),
}));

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

function createFakeArchiveHost(serverId = "host-1") {
  const requests: RecordedArchiveRequest[] = [];
  const client = {
    listArchivedWorkspaces: (options: {
      limit: number;
      query?: string;
      workspaceId?: string;
      includeBackground?: boolean;
      signal?: AbortSignal;
    }) =>
      new Promise<{ workspaces: ArchivedWorkspacePayload[]; hasMore: boolean }>(
        (resolve, reject) => {
          const entry: RecordedArchiveRequest = {
            ...options,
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

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  };
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    vi.advanceTimersByTime(0);
  });
}

describe("useArchivedWorkspaceSearch", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    runtime.hosts = [];
    runtime.listingIds = [];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("never fires an unqueried limit: 200 search RPC on keystroke #1 before debounce ticks", async () => {
    const host = createFakeArchiveHost();
    runtime.hosts = [{ serverId: host.serverId, client: host.client }];
    runtime.listingIds = [host.serverId];
    const wrapper = createWrapper();

    const { result, rerender } = renderHook(
      ({ query, enabled }: { query: string; enabled: boolean }) =>
        useArchivedWorkspaceSearch(query, { enabled }),
      { wrapper, initialProps: { query: "", enabled: true } },
    );

    // Warm-200 slice warms on open without any search query.
    expect(host.requests).toHaveLength(1);
    expect(host.requests[0]).toMatchObject({ limit: 200, includeBackground: true });
    expect(host.requests[0]?.query).toBeUndefined();
    expect(result.current.pending).toBe(false);

    await act(async () => {
      host.requests[0]?.resolve({
        workspaces: [archivedPayload("w-warm", "Warm billing")],
        hasMore: true,
      });
    });
    await flushMicrotasks();
    expect(result.current.warmWorkspaces.map((w) => w.workspaceId)).toEqual(["w-warm"]);

    // Keystroke #1 must NOT fire an unqueried limit: 200 burst before debounce ticks.
    rerender({ query: "b", enabled: true });
    expect(host.requests).toHaveLength(1);
    expect(result.current.pending).toBe(true);
    expect(result.current.warmWorkspaces.map((w) => w.workspaceId)).toEqual(["w-warm"]);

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
    runtime.hosts = [{ serverId: host.serverId, client: host.client }];
    runtime.listingIds = [host.serverId];
    const wrapper = createWrapper();
    const observedWorkspaceCounts: number[] = [];

    const { result, rerender } = renderHook(
      ({ query }: { query: string }) => {
        const search = useArchivedWorkspaceSearch(query, { enabled: true });
        if (query.trim().length > 0) observedWorkspaceCounts.push(search.workspaces.length);
        return search;
      },
      { wrapper, initialProps: { query: "b" } },
    );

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
    expect(result.current.workspaces.map((w) => w.workspaceId)).toEqual(["w-1"]);
    expect(result.current.matchedByHost).toBe(true);

    // Typing "bi" and advancing debounce changes queryKey: must NEVER flash to 0 rows.
    observedWorkspaceCounts.length = 0;
    rerender({ query: "bi" });
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(result.current.workspaces.map((w) => w.workspaceId)).toEqual(["w-1"]);
    expect(result.current.matchedByHost).toBe(false);
    expect(result.current.pending).toBe(true);
    expect(observedWorkspaceCounts.every((count) => count > 0)).toBe(true);
  });

  it("cancels in-flight RPCs on backspace to empty and discards stale replies", async () => {
    const host = createFakeArchiveHost();
    runtime.hosts = [{ serverId: host.serverId, client: host.client }];
    runtime.listingIds = [host.serverId];
    const wrapper = createWrapper();

    const { result, rerender } = renderHook(
      ({ query }: { query: string }) => useArchivedWorkspaceSearch(query, { enabled: true }),
      { wrapper, initialProps: { query: "billing" } },
    );

    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    const reqBilling = host.requests.find((r) => r.query === "billing")!;
    expect(reqBilling.signal?.aborted).toBe(false);

    // Backspace all the way to empty while RPC is still in flight.
    rerender({ query: "" });
    expect(reqBilling.signal?.aborted).toBe(true);
    expect(result.current.workspaces).toEqual([]);
    expect(result.current.pending).toBe(false);

    // Even if a slow transport ignores abort and resolves late, nothing pops back in.
    await act(async () => {
      reqBilling.resolve({
        workspaces: [archivedPayload("w-late", "Billing late")],
        hasMore: false,
      });
    });
    await flushMicrotasks();
    expect(result.current.workspaces).toEqual([]);

    // Typing a fresh query "x" quickly after clearing never fires the old "billing" query.
    rerender({ query: "x" });
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(host.requests.filter((r) => r.query === "billing")).toHaveLength(1);
    expect(host.requests.filter((r) => r.query === "x")).toHaveLength(1);
  });

  it("reports pending=false immediately when no searchable host is connected", () => {
    const wrapper = createWrapper();
    const { result } = renderHook(
      ({ query }: { query: string }) => useArchivedWorkspaceSearch(query, { enabled: true }),
      { wrapper, initialProps: { query: "billing" } },
    );
    expect(result.current.pending).toBe(false);
    expect(result.current.warmWorkspaces).toEqual([]);
    expect(result.current.workspaces).toEqual([]);
  });
});
