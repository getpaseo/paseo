import { describe, expect, it } from "vitest";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import type { WorkspaceRecoveryModel } from "@/workspace-recovery/model";
import { resolveWorkspaceRouteState, type WorkspaceRouteState } from "./workspace-route-state";
import {
  areAutoOpenAgentTabsReconciled,
  canSyncVisibleAgents,
  nextPostUnarchiveHandoff,
  resolvePostUnarchiveDisplayedRouteState,
} from "./use-post-unarchive-handoff";

function createWorkspaceDescriptor(): WorkspaceDescriptor {
  return {
    createdAt: null,
    lastUserMessageAt: null,
    id: "workspace-1",
    projectId: "project-1",
    projectDisplayName: "Project",
    projectRootPath: "/repo/project",
    workspaceDirectory: "/repo/project",
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: "main",
    status: "running",
    diffStat: null,
    scripts: [],
    archivingAt: null,
    statusEnteredAt: null,
  };
}

function resolve(input: {
  workspace?: WorkspaceDescriptor | null;
  connectionStatus?: "online" | "offline" | "connecting" | "idle" | "error";
  helloRejection?: { reason: string; accepts: readonly string[]; message?: string } | null;
  hasHydratedWorkspaces?: boolean;
  hasRestoredCachedDirectory?: boolean;
  isLookingUpArchive?: boolean;
  recovery?: WorkspaceRecoveryModel;
}) {
  return resolveWorkspaceRouteState({
    hostName: "Laptop",
    connectionStatus: input.connectionStatus ?? "online",
    lastError:
      input.connectionStatus === "offline" || input.connectionStatus === "error"
        ? "transport closed"
        : null,
    helloRejection: input.helloRejection ?? null,
    workspace: input.workspace ?? null,
    hasHydratedWorkspaces: input.hasHydratedWorkspaces ?? true,
    hasRestoredCachedDirectory: input.hasRestoredCachedDirectory ?? true,
    recovery: input.recovery ?? { kind: "checking" },
    isLookingUpArchive: input.isLookingUpArchive ?? false,
  });
}

const recoverable = {
  kind: "recoverable",
  recovery: {
    kind: "recoverable",
    workspaceId: "workspace-1",
    workspaceName: "Feature branch",
    action: "restore",
    branch: "feature",
  },
  phase: "ready",
  error: null,
} as const satisfies WorkspaceRecoveryModel;

describe("resolveWorkspaceRouteState", () => {
  it("keeps a missing route unreachable while its host is offline", () => {
    expect(resolve({ connectionStatus: "offline" })).toEqual({
      kind: "unreachable",
      hostName: "Laptop",
      connectionStatus: "offline",
      lastError: "transport closed",
      helloRejection: null,
    });
  });

  it("carries helloRejection on reconnecting cached workspaces and unreachable routes", () => {
    const rejection = { reason: "incorrect_password", accepts: ["password"] };
    expect(
      resolve({
        workspace: createWorkspaceDescriptor(),
        connectionStatus: "error",
        helloRejection: rejection,
      }),
    ).toEqual({
      kind: "reconnecting",
      hostName: "Laptop",
      connectionStatus: "error",
      lastError: "transport closed",
      helloRejection: rejection,
    });
    expect(resolve({ connectionStatus: "error", helloRejection: rejection })).toEqual({
      kind: "unreachable",
      hostName: "Laptop",
      connectionStatus: "error",
      lastError: "transport closed",
      helloRejection: rejection,
    });
  });

  // The launch splash covers a wait on the cache, which ends without the host. Once only the
  // host can deliver the workspace, the route shows what it is waiting for.
  it.each(["online", "connecting", "idle", "offline"] as const)(
    "waits on the cache while it can still restore the workspace and the host is %s",
    (connectionStatus) => {
      expect(
        resolve({
          connectionStatus,
          hasHydratedWorkspaces: false,
          hasRestoredCachedDirectory: false,
        }),
      ).toEqual({ kind: "loading", hostName: "Laptop", waitingFor: "cache" });
    },
  );

  it.each(["connecting", "idle"] as const)(
    "waits on the connection once the cache has no workspace and the host is %s",
    (connectionStatus) => {
      expect(resolve({ connectionStatus, hasHydratedWorkspaces: false })).toEqual({
        kind: "loading",
        hostName: "Laptop",
        waitingFor: "connection",
      });
    },
  );

  it("keeps a cached workspace visible while its host reconnects", () => {
    expect(
      resolve({ workspace: createWorkspaceDescriptor(), connectionStatus: "offline" }),
    ).toEqual({
      kind: "reconnecting",
      hostName: "Laptop",
      connectionStatus: "offline",
      lastError: "transport closed",
      helloRejection: null,
    });
  });

  it("waits on the host for workspace hydration and authoritative recovery inspection", () => {
    expect(resolve({ hasHydratedWorkspaces: false })).toEqual({
      kind: "loading",
      hostName: "Laptop",
      waitingFor: "workspace",
    });
    expect(resolve({ recovery: { kind: "checking" } })).toEqual({
      kind: "loading",
      hostName: "Laptop",
      waitingFor: "workspace",
    });
  });

  it("does not call a workspace missing while its host is asked whether it is archived", () => {
    expect(resolve({ recovery: { kind: "idle" }, isLookingUpArchive: true })).toEqual({
      kind: "loading",
      hostName: "Laptop",
      waitingFor: "workspace",
    });
  });

  it("keeps an ordinary missing route distinct from an explicit recovery request", () => {
    expect(resolve({ recovery: { kind: "idle" } })).toEqual({
      kind: "missing",
      hostName: "Laptop",
    });
    expect(resolve({ recovery: { kind: "needsHostUpgrade" } })).toEqual({
      kind: "needsHostUpgrade",
      hostName: "Laptop",
    });
  });

  it("renders the authoritative archived-workspace state through ready, unarchiving, and failed phases", () => {
    expect(resolve({ recovery: recoverable })).toEqual({
      kind: "archived",
      hostName: "Laptop",
      recovery: recoverable,
    });

    const unarchiving = { ...recoverable, phase: "unarchiving" as const };
    expect(resolve({ recovery: unarchiving })).toMatchObject({
      kind: "archived",
      recovery: { phase: "unarchiving" },
    });

    const failed = {
      ...recoverable,
      phase: "failed" as const,
      error: "Project root is missing",
    };
    expect(resolve({ recovery: failed })).toMatchObject({
      kind: "archived",
      recovery: { phase: "failed", error: "Project root is missing" },
    });
  });

  it("distinguishes unsupported and authoritatively unavailable workspaces", () => {
    expect(resolve({ recovery: { kind: "needsHostUpgrade" } })).toEqual({
      kind: "needsHostUpgrade",
      hostName: "Laptop",
    });
    expect(
      resolve({
        recovery: {
          kind: "unavailable",
          recovery: {
            kind: "unavailable",
            workspaceId: "workspace-1",
            reason: "workspace_directory_missing",
            message: "The workspace directory cannot be recreated.",
          },
        },
      }),
    ).toEqual({
      kind: "recoveryUnavailable",
      hostName: "Laptop",
      message: "The workspace directory cannot be recreated.",
    });

    expect(
      resolve({
        recovery: {
          kind: "unsupportedAction",
          action: "repair_from_snapshot",
        },
      }),
    ).toEqual({
      kind: "recoveryUnavailable",
      hostName: "Laptop",
      message: "Update Paseo to unarchive this workspace.",
    });
  });

  it("keeps loading visible when the descriptor arrives, then uses it as the success transition", () => {
    const unarchiving = { ...recoverable, phase: "unarchiving" as const };
    expect(
      resolve({
        workspace: createWorkspaceDescriptor(),
        recovery: unarchiving,
      }),
    ).toEqual({ kind: "archived", hostName: "Laptop", recovery: unarchiving });

    expect(
      resolve({
        workspace: createWorkspaceDescriptor(),
        recovery: recoverable,
      }),
    ).toEqual({ kind: "ready" });
  });

  it("allows visible agent sync during loading and once a recovering workspace becomes active", () => {
    const cases: Array<[WorkspaceRouteState["kind"], boolean, boolean]> = [
      ["ready", true, true],
      ["reconnecting", true, true],
      ["loading", false, true],
      ["archived", false, false],
      ["archived", true, true],
      ["missing", false, false],
      ["unreachable", false, false],
      ["needsHostUpgrade", false, false],
      ["recoveryUnavailable", false, false],
      ["recoveryInspectionFailed", false, false],
    ];
    for (const [kind, hasActiveWorkspace, expected] of cases) {
      expect(canSyncVisibleAgents(true, kind, hasActiveWorkspace)).toBe(expected);
      expect(canSyncVisibleAgents(false, kind, hasActiveWorkspace)).toBe(false);
    }
  });
});

describe("post-unarchive handoff state machine", () => {
  const scopeKey = "srv_1:workspace-1";
  const unarchivingState: Extract<WorkspaceRouteState, { kind: "archived" }> = {
    kind: "archived",
    hostName: "Laptop",
    recovery: { ...recoverable, phase: "unarchiving" },
  };

  it("holds Unarchiving across archived->ready until tabs reconcile and focused timeline syncs", () => {
    const captured = nextPostUnarchiveHandoff({
      current: null,
      scopeKey,
      routeState: unarchivingState,
    });
    expect(captured).toEqual({ scopeKey, archivedState: unarchivingState });

    const duringReady = nextPostUnarchiveHandoff({
      current: captured,
      scopeKey,
      routeState: { kind: "ready" },
    });
    expect(duringReady).toBe(captured);

    // Waiting on tabs to reconcile.
    const waitingTabs = resolvePostUnarchiveDisplayedRouteState({
      handoff: duringReady,
      scopeKey,
      hasActiveWorkspace: true,
      hasHydratedWorkspaceLayoutStore: true,
      hasHydratedAgents: true,
      hasReconciledAutoOpenAgentTabs: false,
      visibleAgentCount: 0,
      visibleAgentsTimelineSynced: true,
      visibleAgentsVisibilityStatus: "ready",
      visibleAgentsLoadingOlder: false,
      isRevealHeld: false,
      routeState: { kind: "ready" },
    });
    expect(waitingTabs.displayedRouteState).toBe(unarchivingState);
    expect(waitingTabs.isWaitingForHandoffReveal).toBe(true);
    expect(waitingTabs.isHandoffReadyToMount).toBe(false);
    expect(waitingTabs.isHandoffReadyToRelease).toBe(false);

    // Tabs reconciled, waiting on visible agent panes (including split panes) to sync.
    const waitingTimeline = resolvePostUnarchiveDisplayedRouteState({
      handoff: duringReady,
      scopeKey,
      hasActiveWorkspace: true,
      hasHydratedWorkspaceLayoutStore: true,
      hasHydratedAgents: true,
      hasReconciledAutoOpenAgentTabs: true,
      visibleAgentCount: 2,
      visibleAgentsTimelineSynced: false,
      visibleAgentsVisibilityStatus: "checking",
      visibleAgentsLoadingOlder: false,
      isRevealHeld: false,
      routeState: { kind: "ready" },
    });
    expect(waitingTimeline.displayedRouteState).toBe(unarchivingState);
    expect(waitingTimeline.isHandoffReadyToMount).toBe(false);
    expect(waitingTimeline.isHandoffReadyToRelease).toBe(false);

    // Tail synced, but follow-up catch-up still checking -> keep holding so "Updating..." never flashes.
    const waitingCatchUp = resolvePostUnarchiveDisplayedRouteState({
      handoff: duringReady,
      scopeKey,
      hasActiveWorkspace: true,
      hasHydratedWorkspaceLayoutStore: true,
      hasHydratedAgents: true,
      hasReconciledAutoOpenAgentTabs: true,
      visibleAgentCount: 2,
      visibleAgentsTimelineSynced: true,
      visibleAgentsVisibilityStatus: "checking",
      visibleAgentsLoadingOlder: false,
      isRevealHeld: false,
      routeState: { kind: "ready" },
    });
    expect(waitingCatchUp.displayedRouteState).toBe(unarchivingState);
    expect(waitingCatchUp.isHandoffReadyToMount).toBe(false);
    expect(waitingCatchUp.isHandoffReadyToRelease).toBe(false);

    // Underfilled multi-page history loading older rows -> stay mounted behind overlay without releasing.
    const waitingOlderFill = resolvePostUnarchiveDisplayedRouteState({
      handoff: duringReady,
      scopeKey,
      hasActiveWorkspace: true,
      hasHydratedWorkspaceLayoutStore: true,
      hasHydratedAgents: true,
      hasReconciledAutoOpenAgentTabs: true,
      visibleAgentCount: 1,
      visibleAgentsTimelineSynced: true,
      visibleAgentsVisibilityStatus: "ready",
      visibleAgentsLoadingOlder: true,
      isRevealHeld: false,
      routeState: { kind: "ready" },
    });
    expect(waitingOlderFill.isHandoffReadyToMount).toBe(true);
    expect(waitingOlderFill.isHandoffReadyToRelease).toBe(false);

    // Timeline synced, catch-up ready, and not loading older -> ready to release after settle rAFs.
    const revealed = resolvePostUnarchiveDisplayedRouteState({
      handoff: duringReady,
      scopeKey,
      hasActiveWorkspace: true,
      hasHydratedWorkspaceLayoutStore: true,
      hasHydratedAgents: true,
      hasReconciledAutoOpenAgentTabs: true,
      visibleAgentCount: 2,
      visibleAgentsTimelineSynced: true,
      visibleAgentsVisibilityStatus: "ready",
      visibleAgentsLoadingOlder: false,
      isRevealHeld: false,
      routeState: { kind: "ready" },
    });
    expect(revealed.displayedRouteState).toBe(unarchivingState);
    expect(revealed.isWaitingForHandoffReveal).toBe(true);
    expect(revealed.isHandoffReadyToMount).toBe(true);
    expect(revealed.isHandoffReadyToRelease).toBe(true);

    // Once handoff is cleared, routeState is returned directly.
    const cleared = resolvePostUnarchiveDisplayedRouteState({
      handoff: null,
      scopeKey,
      hasActiveWorkspace: true,
      hasHydratedWorkspaceLayoutStore: true,
      hasHydratedAgents: true,
      hasReconciledAutoOpenAgentTabs: true,
      visibleAgentCount: 2,
      visibleAgentsTimelineSynced: true,
      visibleAgentsVisibilityStatus: "ready",
      visibleAgentsLoadingOlder: false,
      isRevealHeld: false,
      routeState: { kind: "ready" },
    });
    expect(cleared.displayedRouteState).toEqual({ kind: "ready" });
    expect(cleared.isWaitingForHandoffReveal).toBe(false);

    // Catch-up error also marks handoff ready to release immediately so the error callout is shown.
    const errored = resolvePostUnarchiveDisplayedRouteState({
      handoff: duringReady,
      scopeKey,
      hasActiveWorkspace: true,
      hasHydratedWorkspaceLayoutStore: true,
      hasHydratedAgents: true,
      hasReconciledAutoOpenAgentTabs: true,
      visibleAgentCount: 1,
      visibleAgentsTimelineSynced: false,
      visibleAgentsVisibilityStatus: "error",
      visibleAgentsLoadingOlder: false,
      isRevealHeld: false,
      routeState: { kind: "ready" },
    });
    expect(errored.isHandoffReadyToRelease).toBe(true);
  });

  it("keeps Unarchiving up while on-screen workspace chrome holds the reveal", () => {
    const handoff = nextPostUnarchiveHandoff({
      current: null,
      scopeKey,
      routeState: unarchivingState,
    });
    const settled = {
      handoff,
      scopeKey,
      hasActiveWorkspace: true,
      hasHydratedWorkspaceLayoutStore: true,
      hasHydratedAgents: true,
      hasReconciledAutoOpenAgentTabs: true,
      visibleAgentCount: 1,
      visibleAgentsTimelineSynced: true,
      visibleAgentsVisibilityStatus: "ready" as const,
      visibleAgentsLoadingOlder: false,
      routeState: { kind: "ready" as const },
    };

    // A tab row mounted behind the gate has not measured its tabs yet.
    const held = resolvePostUnarchiveDisplayedRouteState({ ...settled, isRevealHeld: true });
    expect(held.displayedRouteState).toBe(unarchivingState);
    expect(held.isHandoffReadyToMount).toBe(true);
    expect(held.isHandoffReadyToRelease).toBe(false);

    const released = resolvePostUnarchiveDisplayedRouteState({ ...settled, isRevealHeld: false });
    expect(released.isHandoffReadyToRelease).toBe(true);
  });

  it("marks handoff ready to release immediately when the workspace only has non-auto-open agents", () => {
    const captured = nextPostUnarchiveHandoff({
      current: null,
      scopeKey,
      routeState: unarchivingState,
    });
    const resolved = resolvePostUnarchiveDisplayedRouteState({
      handoff: captured,
      scopeKey,
      hasActiveWorkspace: true,
      hasHydratedWorkspaceLayoutStore: true,
      hasHydratedAgents: true,
      hasReconciledAutoOpenAgentTabs: true,
      visibleAgentCount: 0,
      visibleAgentsTimelineSynced: false,
      visibleAgentsVisibilityStatus: "ready",
      visibleAgentsLoadingOlder: false,
      isRevealHeld: false,
      routeState: { kind: "ready" },
    });
    expect(resolved.isHandoffReadyToRelease).toBe(true);
  });

  it("requires every non-hidden auto-open agent tab to be reconciled, not just any existing tab", () => {
    const autoOpenAgentIds = new Set(["agent-1", "agent-2"]);
    // Existing terminal or partial agent tab is not enough until agent-2 is reconciled too.
    expect(
      areAutoOpenAgentTabsReconciled({
        autoOpenAgentIds,
        hiddenAgentIds: new Set(),
        openAgentIds: new Set(["agent-1"]),
      }),
    ).toBe(false);
    // Explicitly hidden agents do not block reconciliation.
    expect(
      areAutoOpenAgentTabsReconciled({
        autoOpenAgentIds,
        hiddenAgentIds: new Set(["agent-2"]),
        openAgentIds: new Set(["agent-1"]),
      }),
    ).toBe(true);
    // Once all non-hidden auto-open agents are open, reconciliation is complete.
    expect(
      areAutoOpenAgentTabsReconciled({
        autoOpenAgentIds,
        hiddenAgentIds: new Set(),
        openAgentIds: new Set(["agent-1", "agent-2"]),
      }),
    ).toBe(true);
  });

  it("resets handoff on disconnect, failure, non-unarchiving archived states, or workspace switch", () => {
    const captured = nextPostUnarchiveHandoff({
      current: null,
      scopeKey,
      routeState: unarchivingState,
    });

    const resetCases: WorkspaceRouteState[] = [
      {
        kind: "reconnecting",
        hostName: "Laptop",
        connectionStatus: "offline",
        lastError: "closed",
        helloRejection: null,
      },
      {
        kind: "unreachable",
        hostName: "Laptop",
        connectionStatus: "offline",
        lastError: "closed",
        helloRejection: null,
      },
      { kind: "loading", hostName: "Laptop", waitingFor: "workspace" },
      { kind: "missing", hostName: "Laptop" },
      { kind: "recoveryUnavailable", hostName: "Laptop", message: "missing" },
      { kind: "recoveryInspectionFailed", hostName: "Laptop", error: "boom" },
      {
        kind: "archived",
        hostName: "Laptop",
        recovery: { ...recoverable, phase: "failed", error: "err" },
      },
      { kind: "archived", hostName: "Laptop", recovery: { ...recoverable, phase: "ready" } },
    ];
    for (const nextState of resetCases) {
      expect(
        nextPostUnarchiveHandoff({ current: captured, scopeKey, routeState: nextState }),
      ).toBeNull();
    }

    // Switching workspaces also resets.
    expect(
      nextPostUnarchiveHandoff({
        current: captured,
        scopeKey: "srv_1:workspace-2",
        routeState: { kind: "ready" },
      }),
    ).toBeNull();
  });
});
