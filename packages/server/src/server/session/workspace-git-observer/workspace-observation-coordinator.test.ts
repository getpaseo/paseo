import { resolve } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { WorkspaceDescriptorPayload } from "../../messages.js";
import type {
  WorkspaceObservationStatusSnapshot,
  WorkspaceObservationTarget,
} from "../../workspace-directory.js";
import { createWorkspaceGitObserverService } from "./workspace-git-observer-service.js";
import {
  createWorkspaceObservationCoordinator,
  type WorkspaceTargetRef,
} from "./workspace-observation-coordinator.js";

const NOW_MS = Date.parse("2026-12-07T12:00:00.000Z");
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

function isoAt(ms: number): string {
  return new Date(ms).toISOString();
}

function makeDescriptor(
  id: string,
  cwd: string,
  overrides: Partial<WorkspaceDescriptorPayload> = {},
): WorkspaceDescriptorPayload {
  return {
    id,
    projectId: "proj-1",
    projectDisplayName: "repo",
    projectRootPath: cwd,
    workspaceDirectory: cwd,
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: id,
    status: "done",
    statusEnteredAt: null,
    activityAt: null,
    createdAt: isoAt(NOW_MS - 30 * DAY_MS),
    updatedAt: isoAt(NOW_MS - 30 * DAY_MS),
    lastUserMessageAt: null,
    pinnedAt: null,
    background: false,
    archivingAt: null,
    diffStat: null,
    scripts: [],
    ...overrides,
  } as WorkspaceDescriptorPayload;
}

function createHarness(options?: {
  descriptors?: WorkspaceDescriptorPayload[];
  targets?: WorkspaceObservationTarget[];
  statusByWorkspaceId?: Map<string, WorkspaceObservationStatusSnapshot>;
  focusedAgentIds?: string[];
  resolveStoredAgentTarget?: (agentId: string) => Promise<WorkspaceTargetRef | null>;
  hasWorkspaceSubscriptions?: boolean;
  wantsCheckoutStatusUpdates?: boolean;
}) {
  const registered: string[] = [];
  const unsubscribed: string[] = [];
  const warnings: unknown[][] = [];
  let statusCalls = 0;

  const observer = createWorkspaceGitObserverService({
    workspaceGitService: {
      registerWorkspace: ({ cwd }) => {
        registered.push(cwd);
        return {
          unsubscribe: () => {
            unsubscribed.push(cwd);
          },
        };
      },
    },
    projectConfigStore: {
      observe: () => () => {},
    },
    emitWorkspaceUpdateForCwd: async () => {},
    emitStatusUpdate: () => {},
    logger: { warn: (...args: unknown[]) => warnings.push(args) } as never,
  });

  let descriptors = options?.descriptors ?? [];
  let focusedAgentIds = options?.focusedAgentIds ?? [];
  const statusByWorkspaceId = options?.statusByWorkspaceId ?? new Map();

  const coordinator = createWorkspaceObservationCoordinator({
    observer,
    logger: { warn: (...args: unknown[]) => warnings.push(args) },
    hasWorkspaceSubscriptions: () => options?.hasWorkspaceSubscriptions ?? true,
    wantsCheckoutStatusUpdates: () => options?.wantsCheckoutStatusUpdates ?? false,
    listSubscriptionDescriptors: () => descriptors,
    listObservationTargets: async () => options?.targets ?? [],
    listObservationStatusByWorkspaceId: async () => {
      statusCalls += 1;
      return statusByWorkspaceId;
    },
    listFocusedAgentIds: () => focusedAgentIds,
    listFocusedTerminals: () => [],
    listSubscribedTimelineAgentIds: () => [],
    resolveLiveAgentTarget: () => null,
    resolveStoredAgentTarget: options?.resolveStoredAgentTarget ?? (async () => null),
  });

  return {
    coordinator,
    registered,
    unsubscribed,
    warnings,
    getStatusCalls: () => statusCalls,
    setDescriptors: (next: WorkspaceDescriptorPayload[]) => {
      descriptors = next;
    },
    setFocusedAgentIds: (next: string[]) => {
      focusedAgentIds = next;
    },
  };
}

describe("createWorkspaceObservationCoordinator", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("skips redundant reconciles on steady-state streaming agent_state events and reconciles on status bucket change", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);

    const cwd = resolve("/repo/stream-ws");
    const h = createHarness({
      descriptors: [makeDescriptor("ws-1", cwd)],
    });

    try {
      h.coordinator.onAgentState({
        id: "agent-1",
        workspaceId: "ws-1",
        lifecycle: "running",
        pendingPermissionCount: 0,
        requiresAttention: false,
        attentionReason: null,
      });
      await vi.advanceTimersByTimeAsync(200);
      expect(h.getStatusCalls()).toBe(1);

      // Repeated streaming state updates with the same (workspaceId, bucket) trigger zero reconciles.
      for (let i = 0; i < 10; i += 1) {
        h.coordinator.onAgentState({
          id: "agent-1",
          workspaceId: "ws-1",
          lifecycle: "running",
          pendingPermissionCount: 0,
          requiresAttention: false,
          attentionReason: null,
        });
      }
      await vi.advanceTimersByTimeAsync(200);
      expect(h.getStatusCalls()).toBe(1);

      // Transitioning to needs_input schedules a fresh reconcile.
      h.coordinator.onAgentState({
        id: "agent-1",
        workspaceId: "ws-1",
        lifecycle: "running",
        pendingPermissionCount: 1,
        requiresAttention: true,
        attentionReason: "permission",
      });
      await vi.advanceTimersByTimeAsync(200);
      expect(h.getStatusCalls()).toBe(2);
    } finally {
      h.coordinator.dispose();
    }
  });

  test("logs stored-agent resolution failures instead of swallowing them silently", async () => {
    const cwd = resolve("/repo/error-ws");
    const h = createHarness({
      descriptors: [makeDescriptor("ws-1", cwd)],
      focusedAgentIds: ["agent-missing"],
      resolveStoredAgentTarget: async () => {
        throw new Error("disk read failed");
      },
    });

    try {
      await h.coordinator.reconcileNow();
      expect(h.warnings).toHaveLength(1);
    } finally {
      h.coordinator.dispose();
    }
  });

  test("forgetWorkspace clears both demand lease and active observer in one call", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);

    const cwd = resolve("/repo/forget-ws");
    const h = createHarness({
      descriptors: [makeDescriptor("ws-forget", cwd)],
    });

    try {
      h.coordinator.touchWorkspace("ws-forget");
      await h.coordinator.reconcileNow();
      expect(h.registered).toEqual([cwd]);
      expect(h.coordinator.isObservingGitCwd(cwd)).toBe(true);

      h.coordinator.forgetWorkspace("ws-forget");
      expect(h.unsubscribed).toEqual([cwd]);
      expect(h.coordinator.isObservingGitCwd(cwd)).toBe(false);

      // Even if descriptor is still listed, the cleared lease does not re-watch the idle workspace.
      await vi.advanceTimersByTimeAsync(200);
      expect(h.registered).toEqual([cwd]);
    } finally {
      h.coordinator.dispose();
    }
  });

  test("reports directory-kind observed workspaces as observed via isObservingCwd without registering git watchers", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);

    const dirCwd = resolve("/repo/plain-dir");
    const h = createHarness({
      descriptors: [
        makeDescriptor("ws-dir", dirCwd, {
          projectKind: "directory",
          workspaceKind: "directory",
          updatedAt: isoAt(NOW_MS - HOUR_MS),
        }),
      ],
    });

    try {
      await h.coordinator.reconcileNow();
      expect(h.registered).toEqual([]);
      expect(h.coordinator.isObservingGitCwd(dirCwd)).toBe(false);
      expect(h.coordinator.isObservingCwd(dirCwd)).toBe(true);
    } finally {
      h.coordinator.dispose();
    }
  });

  test("automatically ages out ambient workspaces when their 24h recency window expires", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);

    const cwd = resolve("/repo/aging-ws");
    const h = createHarness({
      descriptors: [
        makeDescriptor("ws-aging", cwd, {
          updatedAt: isoAt(NOW_MS - (DAY_MS - 5_000)),
        }),
      ],
    });

    try {
      await h.coordinator.reconcileNow();
      expect(h.registered).toEqual([cwd]);
      expect(h.unsubscribed).toEqual([]);

      await vi.advanceTimersByTimeAsync(5_010);
      expect(h.unsubscribed).toEqual([cwd]);
    } finally {
      h.coordinator.dispose();
    }
  });

  test("lets authoritative persisted pin and background flags override stale subscription descriptors", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);

    const pinnedCwd = resolve("/repo/pinned-stale-sub");
    const bgCwd = resolve("/repo/bg-stale-sub");
    const h = createHarness({
      wantsCheckoutStatusUpdates: true,
      descriptors: [
        makeDescriptor("ws-pinned", pinnedCwd, {
          pinnedAt: null,
          background: false,
          updatedAt: isoAt(NOW_MS - 3 * DAY_MS),
        }),
        makeDescriptor("ws-bg", bgCwd, {
          pinnedAt: null,
          background: false,
          updatedAt: isoAt(NOW_MS - HOUR_MS),
        }),
      ],
      targets: [
        {
          id: "ws-pinned",
          workspaceDirectory: pinnedCwd,
          workspaceKind: "local_checkout",
          background: false,
          pinnedAt: isoAt(NOW_MS - HOUR_MS),
          createdAt: isoAt(NOW_MS - 3 * DAY_MS),
          updatedAt: isoAt(NOW_MS - 3 * DAY_MS),
        },
        {
          id: "ws-bg",
          workspaceDirectory: bgCwd,
          workspaceKind: "local_checkout",
          background: true,
          pinnedAt: null,
          createdAt: isoAt(NOW_MS - HOUR_MS),
          updatedAt: isoAt(NOW_MS - HOUR_MS),
        },
      ],
    });

    try {
      await h.coordinator.reconcileNow();
      expect(h.registered).toEqual([pinnedCwd]);
    } finally {
      h.coordinator.dispose();
    }
  });
});
