import { resolve } from "node:path";
import { describe, expect, test } from "vitest";
import {
  ACTIVE_WORKSPACE_POLICY_DEFAULTS,
  nextAmbientRecencyExpiryMs,
  selectObservedWorkspaces,
  type ActiveWorkspaceCandidate,
} from "./active-workspace-policy.js";

const NOW_MS = Date.parse("2026-12-07T12:00:00.000Z");
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

function isoAt(ms: number): string {
  return new Date(ms).toISOString();
}

function makeCandidate(
  id: string,
  overrides: Partial<ActiveWorkspaceCandidate> = {},
): ActiveWorkspaceCandidate {
  return {
    id,
    workspaceDirectory: resolve(`/repo/worktrees/${id}`),
    workspaceKind: "worktree",
    background: false,
    pinnedAt: null,
    status: "done",
    createdAt: isoAt(NOW_MS - 30 * DAY_MS),
    updatedAt: isoAt(NOW_MS - 30 * DAY_MS),
    activityAt: null,
    statusEnteredAt: null,
    lastUserMessageAt: null,
    ...overrides,
  };
}

describe("selectObservedWorkspaces", () => {
  test("selects only the single demanded workspace out of 500 unarchived idle workspaces", () => {
    const candidates: ActiveWorkspaceCandidate[] = [];
    for (let index = 0; index < 500; index += 1) {
      candidates.push(
        makeCandidate(`idle-${index}`, {
          createdAt: isoAt(NOW_MS - (10 + index) * DAY_MS),
          updatedAt: isoAt(NOW_MS - (10 + index) * DAY_MS),
        }),
      );
    }
    const active = makeCandidate("active-demanded", {
      createdAt: isoAt(NOW_MS - 60 * DAY_MS),
      updatedAt: isoAt(NOW_MS - 60 * DAY_MS),
    });
    candidates.push(active);

    const selected = selectObservedWorkspaces({
      candidates,
      demandedWorkspaceIds: new Set(["active-demanded"]),
      nowMs: NOW_MS,
    });

    expect(selected.map((candidate) => candidate.id)).toEqual(["active-demanded"]);
  });

  test("caps 127 worktrees with 40 running agents to Tier 1 demanded plus top 20 prioritized non-background ambient workspaces", () => {
    const candidates: ActiveWorkspaceCandidate[] = [];

    // 2 directly demanded workspaces (including 1 background workspace explicitly opened)
    candidates.push(makeCandidate("demanded-fg"));
    candidates.push(makeCandidate("demanded-bg", { background: true }));

    // 10 background running worktrees (must be excluded from Tier 2)
    for (let index = 0; index < 10; index += 1) {
      candidates.push(
        makeCandidate(`bg-running-${index}`, {
          background: true,
          status: "running",
          pinnedAt: isoAt(NOW_MS - HOUR_MS),
          updatedAt: isoAt(NOW_MS - index * 1000),
        }),
      );
    }

    // 30 foreground running/needs_input/failed agents
    candidates.push(
      makeCandidate("fg-pinned-done", {
        pinnedAt: isoAt(NOW_MS - 20 * DAY_MS),
        status: "done",
      }),
    );
    candidates.push(
      makeCandidate("fg-needs-input-1", {
        status: "needs_input",
        updatedAt: isoAt(NOW_MS - 10 * DAY_MS),
      }),
    );
    candidates.push(
      makeCandidate("fg-failed-1", {
        status: "failed",
        updatedAt: isoAt(NOW_MS - 10 * DAY_MS),
      }),
    );
    for (let index = 0; index < 27; index += 1) {
      candidates.push(
        makeCandidate(`fg-running-${index}`, {
          status: "running",
          // Higher index = more recent
          updatedAt: isoAt(NOW_MS - (30 - index) * 60_000),
        }),
      );
    }

    // 85 old idle worktrees
    for (let index = 0; index < 85; index += 1) {
      candidates.push(
        makeCandidate(`idle-${index}`, {
          status: "done",
          updatedAt: isoAt(NOW_MS - (3 + index) * DAY_MS),
        }),
      );
    }

    expect(candidates).toHaveLength(127);

    const selected = selectObservedWorkspaces({
      candidates,
      demandedWorkspaceIds: new Set(["demanded-fg", "demanded-bg"]),
      nowMs: NOW_MS,
    });

    // 2 Tier 1 demanded + 20 Tier 2 ambient = 22 total (Tier 1 does not consume ambient cap)
    expect(selected).toHaveLength(2 + ACTIVE_WORKSPACE_POLICY_DEFAULTS.maxAmbientObserved);
    expect(selected.slice(0, 2).map((candidate) => candidate.id)).toEqual([
      "demanded-fg",
      "demanded-bg",
    ]);

    const ambientIds = selected.slice(2).map((candidate) => candidate.id);
    expect(ambientIds).toHaveLength(20);
    // Pinned > needs_input > failed > most recent running (fg-running-26 down to fg-running-10)
    expect(ambientIds.slice(0, 3)).toEqual(["fg-pinned-done", "fg-needs-input-1", "fg-failed-1"]);
    expect(ambientIds.slice(3)).toEqual(
      Array.from({ length: 17 }, (_, offset) => `fg-running-${26 - offset}`),
    );
    expect(ambientIds.some((id) => id.startsWith("bg-running-"))).toBe(false);
    expect(ambientIds.some((id) => id.startsWith("idle-"))).toBe(false);
  });

  test("keeps pinned workspaces past 24h and never evicts Tier 1 demanded workspaces even when ambient cap is 0", () => {
    const candidates = [
      makeCandidate("old-pinned", {
        pinnedAt: isoAt(NOW_MS - 60 * DAY_MS),
        updatedAt: isoAt(NOW_MS - 60 * DAY_MS),
      }),
      makeCandidate("demanded-1"),
      makeCandidate("demanded-2"),
    ];

    const withZeroCap = selectObservedWorkspaces({
      candidates,
      demandedWorkspaceIds: new Set(["demanded-1", "demanded-2"]),
      nowMs: NOW_MS,
      config: { recencyWindowMs: DAY_MS, maxAmbientObserved: 0 },
    });
    expect(withZeroCap.map((candidate) => candidate.id)).toEqual(["demanded-1", "demanded-2"]);

    const withDefaultCap = selectObservedWorkspaces({
      candidates,
      demandedWorkspaceIds: new Set(["demanded-1"]),
      nowMs: NOW_MS,
    });
    expect(withDefaultCap.map((candidate) => candidate.id)).toEqual(["demanded-1", "old-pinned"]);
  });

  test("treats all live non-idle statuses and exact 24h recency boundary deterministically", () => {
    const candidates = [
      makeCandidate("status-needs-input", { status: "needs_input" }),
      makeCandidate("status-failed", { status: "failed" }),
      makeCandidate("status-running", { status: "running" }),
      makeCandidate("status-waiting", { status: "waiting" }),
      makeCandidate("status-attention", { status: "attention" }),
      makeCandidate("recent-exact-boundary", {
        status: "done",
        lastUserMessageAt: isoAt(NOW_MS - DAY_MS),
      }),
      makeCandidate("expired-by-1ms", {
        status: "done",
        lastUserMessageAt: isoAt(NOW_MS - DAY_MS - 1),
      }),
    ];

    const selected = selectObservedWorkspaces({
      candidates,
      demandedWorkspaceIds: new Set(),
      nowMs: NOW_MS,
    });

    expect(selected.map((candidate) => candidate.id)).toEqual([
      "status-needs-input",
      "status-failed",
      "status-running",
      "status-waiting",
      "status-attention",
      "recent-exact-boundary",
    ]);
  });

  test("matches Tier 1 demand by resolved cwd and deduplicates candidates by id", () => {
    const sharedDir = resolve("/repo/worktrees/ws-cwd");
    const candidates = [
      makeCandidate("ws-cwd", {
        workspaceDirectory: sharedDir,
        status: "done",
        background: true,
      }),
      makeCandidate("ws-cwd", {
        workspaceDirectory: sharedDir,
        status: "running",
      }),
    ];

    const selected = selectObservedWorkspaces({
      candidates,
      demandedWorkspaceIds: new Set(),
      demandedCwds: new Set([sharedDir]),
      nowMs: NOW_MS,
    });

    expect(selected).toHaveLength(1);
    expect(selected[0]?.id).toBe("ws-cwd");
  });

  test("computes earliest ambient recency expiry ignoring demanded, pinned, and live-status workspaces", () => {
    const recentA = makeCandidate("recent-a", { updatedAt: isoAt(NOW_MS - 23 * HOUR_MS) });
    const recentB = makeCandidate("recent-b", { updatedAt: isoAt(NOW_MS - 10 * HOUR_MS) });
    const pinned = makeCandidate("pinned", {
      pinnedAt: isoAt(NOW_MS - 20 * HOUR_MS),
      updatedAt: isoAt(NOW_MS - 23.5 * HOUR_MS),
    });
    const running = makeCandidate("running", {
      status: "running",
      updatedAt: isoAt(NOW_MS - 23.5 * HOUR_MS),
    });
    const demanded = makeCandidate("demanded", { updatedAt: isoAt(NOW_MS - 23.9 * HOUR_MS) });

    expect(
      nextAmbientRecencyExpiryMs({
        selected: [demanded, pinned, running, recentB, recentA],
        demandedWorkspaceIds: new Set(["demanded"]),
      }),
    ).toBe(NOW_MS + HOUR_MS);

    expect(
      nextAmbientRecencyExpiryMs({
        selected: [demanded, pinned, running],
        demandedWorkspaceIds: new Set(["demanded"]),
      }),
    ).toBeNull();
  });
});
