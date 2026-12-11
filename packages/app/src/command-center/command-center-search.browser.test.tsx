import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ArchivedWorkspacePayload } from "@getpaseo/protocol/messages";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { i18n } from "@/i18n/i18next";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { CommandCenter } from "./command-center";
import { CommandCenterProvider } from "./provider";

interface PendingRequest {
  query?: string;
  signal?: AbortSignal;
  resolve(value: { workspaces: ArchivedWorkspacePayload[]; hasMore: boolean }): void;
}

const state = vi.hoisted(() => ({
  activeWorkspaces: [] as Array<{
    id: string;
    title: string;
    branch: string;
    statusEnteredAt: Date;
  }>,
  requests: [] as PendingRequest[],
  navigated: [] as string[],
}));

vi.mock("@/archived-workspaces/internal/live-hosts", () => ({
  archivedWorkspacesQueryKey: (serverId: string) => ["archivedWorkspaces", serverId] as const,
  refreshArchivedWorkspaces: vi.fn(),
  useArchiveListingServerIds: () => ["srv-1"],
  useArchiveHosts: () => [
    {
      serverId: "srv-1",
      client: {
        listArchivedWorkspaces: (options: { query?: string; signal?: AbortSignal }) =>
          new Promise<{ workspaces: ArchivedWorkspacePayload[]; hasMore: boolean }>(
            (resolve, reject) => {
              state.requests.push({ query: options.query, signal: options.signal, resolve });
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
      },
    },
  ],
}));

vi.mock("@/hooks/use-projects", () => ({
  useProjects: () => ({
    isLoading: false,
    projects: [
      {
        viewKey: "prj-1",
        projectName: "paseo",
        hosts: [
          {
            serverId: "srv-1",
            serverName: "Local",
            projectKey: "prj-1",
            repoRoot: "/tmp/paseo",
            workspaces: state.activeWorkspaces.map((w) => ({
              id: w.id,
              name: w.title,
              title: w.title,
              currentBranch: w.branch,
              changeRequestNumber: null,
              statusEnteredAt: w.statusEnteredAt,
              archivingAt: null,
              background: false,
            })),
          },
        ],
      },
    ],
  }),
}));

vi.mock("@/hooks/use-aggregated-agents", () => ({
  useAggregatedAgents: () => ({ agents: [], isInitialLoad: false }),
}));

vi.mock("@/hooks/use-agent-history", () => ({
  useAgentHistory: () => ({ agents: [], isLoading: false, isPreviousResults: false }),
}));

vi.mock("@/projects/icons", () => ({
  useProjectIcons: () => new Map(),
}));

vi.mock("@/runtime/host-runtime", () => ({
  isHostRuntimeConnected: () => true,
  useHosts: () => [{ serverId: "srv-1", label: "Local" }],
  useHostRuntimeConnectionStatuses: () => new Map([["srv-1", "online"]]),
  useHostRuntimeConnectionStatus: () => "online",
  useHostRuntimeClient: () => null,
  useHostRuntimeIsConnected: () => true,
  getHostRuntimeStore: () => ({ getClient: () => null }),
}));

vi.mock("@/stores/session-store-hooks", () => ({
  useHydratedWorkspaceServerIds: () => ["srv-1"],
  useWorkspaceDirectory: () => null,
}));

vi.mock("@/stores/navigation-active-workspace-store", () => ({
  useActiveWorkspaceSelection: () => null,
  navigateToWorkspace: (target: { serverId: string; workspaceId: string }) => {
    state.navigated.push(`${target.serverId}:${target.workspaceId}`);
  },
}));

function archivedPayload(id: string, name: string, archivedAt: string): ArchivedWorkspacePayload {
  return {
    workspaceId: id,
    projectId: "prj-1",
    projectName: "paseo",
    name,
    branch: "main",
    archivedAt,
    agents: [{ id: `${id}-agent`, title: null, provider: "mock" }],
  };
}

function mountCommandCenter() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        <CoreRegistriesProvider>
          <CommandCenterProvider>
            <CommandCenter />
          </CommandCenterProvider>
        </CoreRegistriesProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  );
}

function findRequest(query: string | undefined): PendingRequest | undefined {
  return state.requests.find((request) => request.query === query);
}

async function resolveArchiveRequest(
  query: string | undefined,
  payload: { workspaces: ArchivedWorkspacePayload[]; hasMore: boolean },
) {
  await waitFor(() => expect(findRequest(query)).toBeDefined());
  const request = findRequest(query)!;
  await act(async () => {
    request.resolve(payload);
  });
}

describe("CommandCenter jank-free search", () => {
  beforeEach(() => {
    state.activeWorkspaces = [
      {
        id: "active-1",
        title: "Billing dashboard",
        branch: "feat/billing",
        statusEnteredAt: new Date("2026-12-02T10:00:00.000Z"),
      },
    ];
    state.requests = [];
    state.navigated = [];
    useKeyboardShortcutsStore.setState({
      commandCenterOpen: true,
      commandCenterTab: "workspaces",
      commandCenterSublist: null,
    });
  });

  afterEach(() => {
    useKeyboardShortcutsStore.setState({
      commandCenterOpen: false,
      commandCenterTab: "all",
      commandCenterSublist: null,
    });
    cleanup();
  });

  it("never shows No matches while remote archived search is pending and keeps Enter safe", async () => {
    const view = mountCommandCenter();
    await resolveArchiveRequest(undefined, { workspaces: [], hasMore: true });

    const input = await view.findByTestId("command-center-input");
    await userEvent.fill(input, "nonexistent-archive-xyz");

    // Spinner and calm muted footer appear; "No matches" MUST NOT show while pending.
    await waitFor(() => {
      expect(view.getByTestId("command-center-file-search-loading")).toBeTruthy();
      expect(view.getByTestId("command-center-searching-footer").textContent).toBe(
        "Searching archived…",
      );
      expect(view.queryByTestId("command-center-empty")).toBeNull();
    });

    // Enter while 0 near-band matches exist and remote search is pending stays safe and keeps panel open.
    await userEvent.keyboard("{Enter}");
    expect(state.navigated).toEqual([]);
    expect(view.getByTestId("command-center-panel")).toBeTruthy();

    await resolveArchiveRequest("nonexistent-archive-xyz", { workspaces: [], hasMore: false });

    // Only once remote search settles with 0 hits does "No matches" render truthfully.
    await waitFor(() => {
      expect(view.queryByTestId("command-center-file-search-loading")).toBeNull();
      expect(view.queryByTestId("command-center-searching-footer")).toBeNull();
      expect(view.getByTestId("command-center-empty").textContent).toBe("No matches");
    });
  });

  it("renders warm-200 archived hits at 0ms, appends #201+ tail with 0px shift, and locks activeId", async () => {
    const view = mountCommandCenter();
    await resolveArchiveRequest(undefined, {
      workspaces: [archivedPayload("warm-1", "Billing cleanup", "2026-12-01T10:00:00.000Z")],
      hasMore: true,
    });

    const input = await view.findByTestId("command-center-input");
    await userEvent.fill(input, "billing");

    // Both active Workspaces row and warm Archived row appear immediately while deep search runs.
    const activeRow = await view.findByTestId("command-center-workspace-srv-1:active-1");
    const warmRow = await view.findByTestId("command-center-workspace-srv-1:warm-1");
    await waitFor(() => {
      expect(view.getByTestId("command-center-searching-footer").textContent).toBe(
        "Searching archived…",
      );
    });

    const activeTopBefore = activeRow.getBoundingClientRect().top;
    const warmTopBefore = warmRow.getBoundingClientRect().top;

    // Wait for debounced remote query to fire, then resolve with warm overlap + #201+ deep hit.
    await resolveArchiveRequest("billing", {
      workspaces: [
        archivedPayload("warm-1", "Billing cleanup", "2026-12-01T10:00:00.000Z"),
        archivedPayload("deep-205", "Billing legacy 205", "2026-10-01T10:00:00.000Z"),
      ],
      hasMore: false,
    });

    const deepRow = await view.findByTestId("command-center-workspace-srv-1:deep-205");
    await waitFor(() => expect(view.queryByTestId("command-center-searching-footer")).toBeNull());

    // 0px layout shift on already-visible active and warm archived rows.
    expect(activeRow.getBoundingClientRect().top).toBe(activeTopBefore);
    expect(warmRow.getBoundingClientRect().top).toBe(warmTopBefore);
    expect(deepRow.getBoundingClientRect().top).toBeGreaterThan(warmTopBefore);

    // Desktop activeId stayed locked on row 0 ("active-1"), so Enter opens "active-1".
    await userEvent.keyboard("{Enter}");
    expect(state.navigated).toEqual(["srv-1:active-1"]);
  });
});
