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
import { WorkspaceProvider, WorkspaceScreenModelProvider } from "@/workspace/context";
import { workspaceRef } from "@/workspace/ref";
import { createWorkspaceHostPort, createWorkspaceScreenModel } from "@/workspace/screen-model";
import { useSessionStore, type Agent, type WorkspaceDescriptor } from "@/stores/session-store";
import { SubagentsTrack } from "./track";
import type { SubagentRow } from "./select";

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => vi.stubGlobal("React", React));

const SERVER_ID = "server-1";
const OTHER_SERVER_ID = "server-2";
const WORKSPACE_ID = "workspace-here";
const PROJECT_ID = "project-app";
const WORKSPACE_REF = workspaceRef(SERVER_ID, WORKSPACE_ID);
const WORKSPACE_MODEL = createWorkspaceScreenModel(
  WORKSPACE_REF,
  createWorkspaceHostPort({
    workspace: WORKSPACE_REF,
    onUserAction: () => {},
    notify: { copied: () => {}, error: () => {} },
    translate: (key) => key,
  }),
);
// The track builds sheet pages for rows that open in a sheet. These rows open as tabs, so no pane
// content is ever built.
const SHEET_PANE_HOST: SheetPaneHost = {
  isWorkspaceFocused: true,
  buildContent: () => {
    throw new Error("These rows open as tabs");
  },
};
const noop = () => undefined;
const noSheet = () => null;
const PANE: PaneContextValue = {
  workspace: WORKSPACE_REF,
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
        <WorkspaceComposerEditingSessionsProvider workspaceKey={WORKSPACE_REF.key} tabIds={[]}>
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
    <WorkspaceProvider workspace={WORKSPACE_REF}>
      <WorkspaceScreenModelProvider model={WORKSPACE_MODEL}>
        <SheetPaneHostProvider value={SHEET_PANE_HOST}>
          <PaneProvider value={PANE}>{children}</PaneProvider>
        </SheetPaneHostProvider>
      </WorkspaceScreenModelProvider>
    </WorkspaceProvider>
  );
}

function providerRow(
  id: string,
  status: Extract<SubagentRow, { kind: "provider" }>["status"] = "completed",
  title = "Explore",
): Extract<SubagentRow, { kind: "provider" }> {
  return {
    kind: "provider",
    id,
    parentAgentId: "parent",
    provider: "claude",
    title,
    description: `Task ${id}`,
    subtitle: null,
    status,
    requiresAttention: status === "failed",
    createdAt: CREATED_AT,
  };
}

function mountTrack(
  rows: SubagentRow[],
  handlers: {
    onOpenSubagent?: () => void;
    onArchiveProviderSubagent?: (parentAgentId: string, subagentId: string) => void;
    onArchiveFinished?: () => void;
  } = {},
): HTMLDivElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const node: ReactNode = (
    <CoreRegistriesProvider>
      <WorkspaceEnvironment>
        <PaneEnvironment>
          <SubagentsTrack
            serverId={SERVER_ID}
            workspaceId={WORKSPACE_ID}
            rows={rows}
            onOpenSubagent={handlers.onOpenSubagent ?? noop}
            onOpenProviderSubagent={noop}
            sheetTabFor={noSheet}
            onArchiveSubagent={noop}
            onArchiveProviderSubagent={handlers.onArchiveProviderSubagent}
            onArchiveFinished={handlers.onArchiveFinished}
          />
        </PaneEnvironment>
      </WorkspaceEnvironment>
    </CoreRegistriesProvider>
  );
  act(() => root.render(node));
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

describe("provider subagent row hover archive and archive finished popover close", () => {
  it("renders per-row hover Archive on finished provider rows without confirm or detach, and hides it on running provider rows", () => {
    const confirmSpy = vi.spyOn(window, "confirm");
    const onArchiveProviderSubagent = vi.fn();
    const finished = providerRow("prov-done", "completed");
    const running = providerRow("prov-run", "running");
    seed([workspace(WORKSPACE_ID)], []);
    mountTrack([finished, running], { onArchiveProviderSubagent });
    openPanel();

    const finishedArchive = byTestId("subagents-track-archive-prov-done");
    expect(finishedArchive).not.toBeNull();
    expect(byTestId("subagents-track-detach-prov-done")).toBeNull();
    expect(byTestId("subagents-track-archive-prov-run")).toBeNull();

    click(finishedArchive as Element);

    expect(onArchiveProviderSubagent).toHaveBeenCalledWith("parent", "prov-done");
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it("closes the popover immediately on Archive finished when zero rows remain, and keeps it open when running rows remain", () => {
    const onArchiveFinished = vi.fn();
    const finishedOnly = [providerRow("prov-done", "completed")];
    seed([workspace(WORKSPACE_ID)], []);
    mountTrack(finishedOnly, { onArchiveFinished });
    openPanel();
    expect(isPanelOpen()).toBe(true);

    click(byTestId("subagents-track-archive-finished") as Element);

    expect(onArchiveFinished).toHaveBeenCalledTimes(1);
    expect(isPanelOpen()).toBe(false);
    expect(byTestId("subagents-track-archive-progress")).toBeNull();
  });

  it("keeps the popover open on Archive finished when running rows remain", () => {
    const onArchiveFinished = vi.fn();
    const mixed = [providerRow("prov-done", "completed"), providerRow("prov-run", "running")];
    seed([workspace(WORKSPACE_ID)], []);
    mountTrack(mixed, { onArchiveFinished });
    openPanel();
    expect(isPanelOpen()).toBe(true);

    click(byTestId("subagents-track-archive-finished") as Element);

    expect(onArchiveFinished).toHaveBeenCalledTimes(1);
    expect(isPanelOpen()).toBe(true);
  });
});
