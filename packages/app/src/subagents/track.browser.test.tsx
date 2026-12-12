import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AssistantFileLinkResolverProvider } from "@/assistant-file-links";
import {
  ComposerEditingSessionsProvider,
  WorkspaceComposerEditingSessionsProvider,
} from "@/composer/editing-session";
import { PaneProvider, type PaneContextValue } from "@/panels/pane-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { DiffDocumentWorkspaceCacheProvider } from "@/git/diff-document/workspace-cache";
import { SheetPaneHostProvider, type SheetPaneHost } from "@/screens/workspace/sheet-pane";
import { useSessionStore, type Agent, type WorkspaceDescriptor } from "@/stores/session-store";
import type { SheetTab } from "@/stores/workspace-layout-store";
import { SubagentsTrack } from "./track";
import type { SubagentRow } from "./select";

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => vi.stubGlobal("React", React));

const SERVER_ID = "server-1";
const OTHER_SERVER_ID = "server-2";
const WORKSPACE_ID = "workspace-here";
const PROJECT_ID = "project-app";
// Supply an empty pane for the compact navigation test.
const SHEET_PANE_HOST: SheetPaneHost = {
  workspaceKey: `${SERVER_ID}:${WORKSPACE_ID}`,
  serverId: SERVER_ID,
  workspaceId: WORKSPACE_ID,
  isWorkspaceFocused: true,
  buildContent: () => ({ key: "worker", Component: () => null, paneContextValue: PANE }),
};
const noop = () => undefined;
const noSheet = () => null;
const PANE: PaneContextValue = {
  serverId: SERVER_ID,
  workspaceId: WORKSPACE_ID,
  host: "main",
  tabId: "agent_parent",
  target: { kind: "agent", agentId: "parent" },
  openTab: noop,
  openPreferredTarget: noop,
  closeCurrentTab: noop,
  retargetCurrentTab: noop,
  setCurrentTabState: noop,
  openFileInWorkspace: noop,
  openImportSheet: noop,
};
const queryClient = new QueryClient();
const NO_OP_OPEN_FILE = () => undefined;
const CREATED_AT = new Date("2026-03-08T10:00:00.000Z");

function workspace(id: string, overrides: Partial<WorkspaceDescriptor> = {}): WorkspaceDescriptor {
  return {
    createdAt: null,
    lastUserMessageAt: null,
    id,
    projectId: PROJECT_ID,
    projectDisplayName: "app",
    projectCustomName: null,
    projectRootPath: "/work/app",
    workspaceDirectory: `/work/${id}`,
    projectKind: "git",
    workspaceKind: "worktree",
    name: id,
    status: "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
    ...overrides,
  };
}

function pullRequest(
  number: number,
  overrides: Record<string, unknown> = {},
): WorkspaceDescriptor["githubRuntime"] {
  return {
    featuresEnabled: true,
    pullRequest: {
      url: `https://github.com/acme/app/pull/${number}`,
      title: "Phase 2",
      state: "open",
      baseRefName: "main",
      headRefName: "phase-2",
      isMerged: false,
      checksStatus: "success",
      ...overrides,
    },
  } as WorkspaceDescriptor["githubRuntime"];
}

function row(
  id: string,
  workspaceId: string | undefined,
  title: string,
  serverId: string = SERVER_ID,
): SubagentRow {
  return {
    kind: "paseo",
    address: { serverId, agentId: id },
    id,
    provider: "claude",
    title,
    description: null,
    subtitle: null,
    status: "idle",
    workspaceId,
    turn: { phase: "idle", cancellationRequestId: null },
    requiresAttention: false,
    createdAt: CREATED_AT,
  };
}

function agentFor(subagent: SubagentRow): Agent {
  return {
    serverId: SERVER_ID,
    id: subagent.id,
    provider: "claude",
    status: "idle",
    turn: { phase: "idle", cancellationRequestId: null },
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    lastUserMessageAt: null,
    lastActivityAt: CREATED_AT,
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    runtimeInfo: undefined,
    lastUsage: undefined,
    lastError: null,
    title: subagent.title,
    cwd: "/work/app",
    model: null,
    thinkingOptionId: undefined,
    requiresAttention: false,
    attentionReason: null,
    attentionTimestamp: null,
    archivedAt: null,
    parentAgentId: null,
    labels: {},
    projectPlacement: null,
  };
}

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}

const mounted: Mounted[] = [];

function seed(workspaces: WorkspaceDescriptor[], rows: SubagentRow[]): void {
  const store = useSessionStore.getState();
  store.initializeSession(SERVER_ID, null as unknown as DaemonClient);
  store.setWorkspaces(SERVER_ID, new Map(workspaces.map((entry) => [entry.id, entry])));
  store.setAgents(SERVER_ID, new Map(rows.map((entry) => [entry.id, agentFor(entry)])));
}

/** What a workspace screen provides around every pane: editing sessions, caches, file links. */
function WorkspaceEnvironment({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      <ComposerEditingSessionsProvider>
        <WorkspaceComposerEditingSessionsProvider
          workspaceKey={SHEET_PANE_HOST.workspaceKey}
          tabIds={[]}
        >
          <DiffDocumentWorkspaceCacheProvider>
            <AssistantFileLinkResolverProvider
              workspaceRoot="/work/app"
              onOpenWorkspaceFile={NO_OP_OPEN_FILE}
            >
              {children}
            </AssistantFileLinkResolverProvider>
          </DiffDocumentWorkspaceCacheProvider>
        </WorkspaceComposerEditingSessionsProvider>
      </ComposerEditingSessionsProvider>
    </QueryClientProvider>
  );
}

function PaneEnvironment({ children }: { children: ReactNode }) {
  return (
    <SheetPaneHostProvider value={SHEET_PANE_HOST}>
      <PaneProvider value={PANE}>{children}</PaneProvider>
    </SheetPaneHostProvider>
  );
}

function mountTrack(
  rows: SubagentRow[],
  handlers: {
    onOpenSubagent?: () => void;
    sheetTabFor?: (row: SubagentRow) => SheetTab | null;
    observeRender?: (render: (next: SubagentRow[]) => void) => void;
  } = {},
): HTMLDivElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const node = (current: SubagentRow[]): ReactNode => (
    <CoreRegistriesProvider>
      <WorkspaceEnvironment>
        <PaneEnvironment>
          <SubagentsTrack
            serverId={SERVER_ID}
            workspaceId={WORKSPACE_ID}
            rows={current}
            onOpenSubagent={handlers.onOpenSubagent ?? noop}
            onOpenProviderSubagent={noop}
            sheetTabFor={handlers.sheetTabFor ?? noSheet}
            onArchiveSubagent={noop}
          />
        </PaneEnvironment>
      </WorkspaceEnvironment>
    </CoreRegistriesProvider>
  );
  const render = (next: SubagentRow[]) => act(() => root.render(node(next)));
  render(rows);
  handlers.observeRender?.(render);
  mounted.push({ root, container });
  return container;
}

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  useSessionStore.getState().clearSession(SERVER_ID);
  useSessionStore.getState().clearSession(OTHER_SERVER_ID);
  vi.restoreAllMocks();
});

function click(element: Element): void {
  act(() => {
    (element as HTMLElement).click();
  });
}

function byTestId(testId: string): HTMLElement | null {
  return document.querySelector(`[data-testid="${testId}"]`);
}

function openPanel(): void {
  const pill = byTestId("subagents-track-header");
  if (!pill) throw new Error("subagents pill did not render");
  click(pill);
}

function isPanelOpen(): boolean {
  return byTestId("subagents-track-header")?.getAttribute("aria-expanded") === "true";
}

function metaText(id: string): string | null {
  return byTestId(`subagents-track-row-meta-${id}`)?.textContent ?? null;
}

describe("subagent rows in another workspace", () => {
  it("draws the same row as before for a child in this workspace", () => {
    const here = row("same", WORKSPACE_ID, "Same workspace");
    seed([workspace(WORKSPACE_ID)], [here]);
    mountTrack([here]);
    openPanel();

    expect(byTestId("subagents-track-row-same")).not.toBeNull();
    expect(byTestId("subagents-track-row-meta-same")).toBeNull();
  });

  it("leaves a git worktree in this project with no change request and no diff at two lines", () => {
    const elsewhere = row("far", "workspace-far", "Quiet");
    seed(
      [
        workspace(WORKSPACE_ID),
        workspace("workspace-far", { gitRuntime: { currentBranch: "quiet-branch" } }),
      ],
      [elsewhere],
    );
    mountTrack([elsewhere]);
    openPanel();

    expect(byTestId("subagents-track-row-far")).not.toBeNull();
    expect(byTestId("subagents-track-row-meta-far")).toBeNull();
    expect(byTestId("subagents-track-row-far")?.textContent).not.toContain("quiet-branch");
  });

  it("names the change request, checks and diff of an open change request, and not the branch", () => {
    const elsewhere = row("far", "workspace-far", "Phase 2");
    seed(
      [
        workspace(WORKSPACE_ID),
        workspace("workspace-far", {
          gitRuntime: { currentBranch: "shell-layout-phase-2" },
          githubRuntime: pullRequest(12514),
          forge: "github",
          diffStat: { additions: 214, deletions: 38 },
        }),
      ],
      [elsewhere],
    );
    mountTrack([elsewhere]);
    openPanel();

    expect(metaText("far")).toBe("12514passed+214-38");
  });

  it("says Merged for a merged change request and keeps its checks", () => {
    const elsewhere = row("far", "workspace-far", "Phase 2");
    seed(
      [
        workspace(WORKSPACE_ID),
        workspace("workspace-far", {
          gitRuntime: { currentBranch: "phase-2" },
          githubRuntime: pullRequest(12481, { state: "merged", isMerged: true }),
        }),
      ],
      [elsewhere],
    );
    mountTrack([elsewhere]);
    openPanel();

    expect(metaText("far")).toBe("12481 Mergedpassed");
  });

  it("shows the diff alone when there is no change request", () => {
    const elsewhere = row("far", "workspace-far", "Density");
    seed(
      [
        workspace(WORKSPACE_ID),
        workspace("workspace-far", {
          gitRuntime: { currentBranch: "density-tokens" },
          diffStat: { additions: 86, deletions: 12 },
        }),
      ],
      [elsewhere],
    );
    mountTrack([elsewhere]);
    openPanel();

    expect(metaText("far")).toBe("+86-12");
    expect(document.querySelector('[role="link"]')).toBeNull();
  });

  it("names a folder that is not a git repository", () => {
    const elsewhere = row("far", "workspace-far", "Notes");
    seed(
      [
        workspace(WORKSPACE_ID),
        workspace("workspace-far", { name: "research-notes", workspaceKind: "directory" }),
      ],
      [elsewhere],
    );
    mountTrack([elsewhere]);
    openPanel();

    expect(metaText("far")).toBe("research-notes");
  });

  it("leads with the project when the child belongs to another project", () => {
    const elsewhere = row("far", "workspace-far", "Plugins");
    seed(
      [
        workspace(WORKSPACE_ID),
        workspace("workspace-far", {
          projectId: "project-plugins",
          projectDisplayName: "plugins",
          gitRuntime: { currentBranch: "sdk-peer-range" },
        }),
      ],
      [elsewhere],
    );
    mountTrack([elsewhere]);
    openPanel();

    expect(metaText("far")).toBe("plugins");
  });

  it("names the host of a child on another host even when no host badge is configured", () => {
    const remote = row("remote", "workspace-remote", "Phase 2", OTHER_SERVER_ID);
    seed([workspace(WORKSPACE_ID)], [remote]);
    const store = useSessionStore.getState();
    store.initializeSession(OTHER_SERVER_ID, null as unknown as DaemonClient);
    store.setWorkspaces(
      OTHER_SERVER_ID,
      new Map([
        [
          "workspace-remote",
          workspace("workspace-remote", { gitRuntime: { currentBranch: "phase-2" } }),
        ],
      ]),
    );
    mountTrack([remote]);
    openPanel();

    expect(metaText("remote")).toBe(`${OTHER_SERVER_ID}app`);
  });

  it("keeps the change request on the line when the host name is very long", () => {
    const longHost = `host-${"x".repeat(120)}`;
    const remote = row("remote", "workspace-remote", "Phase 2", longHost);
    seed([workspace(WORKSPACE_ID)], [remote]);
    const store = useSessionStore.getState();
    store.initializeSession(longHost, null as unknown as DaemonClient);
    store.setWorkspaces(
      longHost,
      new Map([
        [
          "workspace-remote",
          workspace("workspace-remote", {
            gitRuntime: { currentBranch: "phase-2" },
            githubRuntime: pullRequest(12514),
            forge: "github",
          }),
        ],
      ]),
    );
    mountTrack([remote]);
    openPanel();

    const meta = byTestId("subagents-track-row-meta-remote");
    const link = meta?.querySelector('[role="link"]');
    expect(link).not.toBeNull();
    expect(link!.getBoundingClientRect().right).toBeLessThanOrEqual(
      meta!.getBoundingClientRect().right,
    );
    useSessionStore.getState().clearSession(longHost);
  });

  it("keeps today's row when the client does not know the workspace", () => {
    const elsewhere = row("far", "workspace-archived", "Gone");
    seed([workspace(WORKSPACE_ID)], [elsewhere]);
    mountTrack([elsewhere]);
    openPanel();

    expect(byTestId("subagents-track-row-far")).not.toBeNull();
    expect(byTestId("subagents-track-row-meta-far")).toBeNull();
  });

  it("keeps today's row when the daemon sends no workspace id", () => {
    const old = row("old", undefined, "From an old daemon");
    seed([workspace(WORKSPACE_ID)], [old]);
    mountTrack([old]);
    openPanel();

    expect(byTestId("subagents-track-row-old")).not.toBeNull();
    expect(byTestId("subagents-track-row-meta-old")).toBeNull();
  });
});

describe("the change request link on a subagent row", () => {
  function seedOpenChangeRequest(): SubagentRow {
    const elsewhere = row("far", "workspace-far", "Phase 2");
    seed(
      [
        workspace(WORKSPACE_ID),
        workspace("workspace-far", {
          gitRuntime: { currentBranch: "phase-2" },
          githubRuntime: pullRequest(12514),
          forge: "github",
        }),
      ],
      [elsewhere],
    );
    return elsewhere;
  }

  it("opens the change request and leaves the panel and the subagent alone", () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const onOpenSubagent = vi.fn();
    mountTrack([seedOpenChangeRequest()], { onOpenSubagent });
    openPanel();

    const link = document.querySelector('[role="link"]');
    expect(link).not.toBeNull();
    click(link as Element);

    expect(open).toHaveBeenCalledWith(
      "https://github.com/acme/app/pull/12514",
      "_blank",
      "noopener,noreferrer",
    );
    expect(onOpenSubagent).not.toHaveBeenCalled();
    expect(isPanelOpen()).toBe(true);
  });

  it("still opens the subagent when the rest of the row is chosen", () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const onOpenSubagent = vi.fn();
    mountTrack([seedOpenChangeRequest()], { onOpenSubagent });
    openPanel();

    click(byTestId("subagents-track-row-far") as Element);

    expect(onOpenSubagent).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
  });
});

it("reaches the last of 10,000 workers without building 10,000 sheets or mounting all rows", () => {
  const rows = Array.from({ length: 10_000 }, (_, i) =>
    row(String(i), WORKSPACE_ID, "Worker " + i),
  );
  seed([workspace(WORKSPACE_ID)], rows);
  const sheetTabFor = vi.fn(noSheet);
  const onOpenSubagent = vi.fn();
  mountTrack(rows, { sheetTabFor, onOpenSubagent });
  openPanel();
  expect(sheetTabFor).not.toHaveBeenCalled();
  expect(byTestId("subagents-track-row-0")).toBeNull();
  click(byTestId("subagents-range-9900")!);
  expect(sheetTabFor).toHaveBeenCalledTimes(100);
  expect(byTestId("subagents-track-row-9899")).toBeNull();
  expect(byTestId("subagents-track-row-9999")).not.toBeNull();
  click(byTestId("subagents-ranges-back")!);
  expect(byTestId("subagents-track-row-9999")).toBeNull();
  click(byTestId("subagents-range-0")!);
  click(byTestId("subagents-track-row-0")!);
  expect(onOpenSubagent).toHaveBeenCalledWith({ serverId: SERVER_ID, agentId: "0" });
});

it("keeps the selected sheet registered when a list crosses 100 children", () => {
  const rows = Array.from({ length: 101 }, (_, i) => row(String(i), WORKSPACE_ID, "Worker " + i));
  seed([workspace(WORKSPACE_ID)], rows);
  let render!: (next: SubagentRow[]) => void;
  const sheetTabFor = vi.fn((child: SubagentRow): SheetTab | null =>
    child.id === "0"
      ? {
          parentTabId: "agent_parent",
          policy: { openAsTab: true },
          tab: { tabId: "worker-0", createdAt: 0, target: { kind: "agent", agentId: child.id } },
        }
      : null,
  );
  mountTrack(rows.slice(0, 100), {
    sheetTabFor,
    observeRender: (callback) => {
      render = callback;
    },
  });
  openPanel();
  click(byTestId("subagents-track-row-0")!);
  sheetTabFor.mockClear();
  render(rows);
  expect(sheetTabFor).toHaveBeenCalledWith(rows[0]);
  sheetTabFor.mockClear();
  render([...rows.slice(1), row("101", WORKSPACE_ID, "Worker 101")]);
  expect(sheetTabFor).not.toHaveBeenCalled();
});
