import { resolve } from "node:path";
import { describe, expect, test } from "vitest";
import type { WorkspaceGitRuntimeSnapshot } from "../../workspace-git-service.js";
import {
  hasOpenPullRequest,
  isSnapshotHydrated,
  planWorkspaceObservation,
  type ActiveWorkspaceCandidate,
} from "./active-workspace-policy.js";

const NOW_MS = Date.parse("2026-12-07T12:00:00.000Z");
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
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
    projectRootPath: resolve("/repo"),
    background: false,
    pinnedAt: null,
    status: "done",
    hasRunningActivity: false,
    hasOpenPullRequest: false,
    hasHydratedSnapshot: false,
    needsForcedRefresh: false,
    createdAt: isoAt(NOW_MS - 30 * DAY_MS),
    updatedAt: isoAt(NOW_MS - 30 * DAY_MS),
    activityAt: null,
    statusEnteredAt: null,
    lastUserMessageAt: null,
    ...overrides,
  };
}

interface TestSnapshotOverrides {
  isGit?: boolean;
  currentBranch?: string | null;
  remoteUrl?: string | null;
  forge?: Partial<WorkspaceGitRuntimeSnapshot["forge"]>;
}

function makeSnapshot(overrides?: TestSnapshotOverrides): WorkspaceGitRuntimeSnapshot {
  const currentBranch =
    overrides && "currentBranch" in overrides ? (overrides.currentBranch ?? null) : "feature";
  const remoteUrl =
    overrides && "remoteUrl" in overrides
      ? (overrides.remoteUrl ?? null)
      : "https://github.com/acme/repo.git";

  return {
    cwd: resolve("/repo/worktrees/ws"),
    git: {
      isGit: overrides?.isGit ?? true,
      repoRoot: resolve("/repo/worktrees/ws"),
      mainRepoRoot: null,
      worktreeRelativeCwd: null,
      currentBranch,
      remoteUrl,
      isPaseoOwnedWorktree: true,
      isDirty: false,
      baseRef: "main",
      defaultBaseRef: "main",
      baseRefBranch: null,
      aheadBehind: { ahead: 1, behind: 0 },
      upstreamRef: null,
      aheadOfOrigin: 0,
      behindOfOrigin: 0,
      upstreamState: "none",
      hasRemote: true,
      pullRemote: "origin",
      pushRemote: "origin",
      firstPushRemote: "origin",
      diffStat: null,
    },
    forge: {
      featuresEnabled: true,
      authState: "authenticated",
      forge: "github",
      pullRequest: null,
      error: null,
      ...overrides?.forge,
    },
  };
}

describe("planWorkspaceObservation", () => {
  test("never lets pinned workspaces starve running workspaces and orders one-shot refresh as attention -> pinned -> recent -> rest", () => {
    const candidates: ActiveWorkspaceCandidate[] = [];

    // 18 pinned idle workspaces (older and newer)
    for (let index = 0; index < 18; index += 1) {
      candidates.push(
        makeCandidate(`pinned-${index}`, {
          pinnedAt: isoAt(NOW_MS - (20 - index) * DAY_MS),
          status: "done",
          updatedAt: isoAt(NOW_MS - (20 - index) * HOUR_MS),
        }),
      );
    }

    // 5 live running workspaces (must ALL receive live watch despite 18 pinned workspaces)
    for (let index = 0; index < 5; index += 1) {
      candidates.push(
        makeCandidate(`running-${index}`, {
          status: "running",
          updatedAt: isoAt(NOW_MS - (10 - index) * MINUTE_MS),
        }),
      );
    }

    // 5 attention/paused workspaces across all non-running live buckets
    candidates.push(
      makeCandidate("attn-attention", {
        status: "attention",
        updatedAt: isoAt(NOW_MS - 5 * MINUTE_MS),
      }),
      makeCandidate("attn-waiting", {
        status: "waiting",
        updatedAt: isoAt(NOW_MS - 4 * MINUTE_MS),
      }),
      makeCandidate("attn-failed", {
        status: "failed",
        updatedAt: isoAt(NOW_MS - 3 * MINUTE_MS),
      }),
      makeCandidate("attn-needs-input-unpinned", {
        status: "needs_input",
        updatedAt: isoAt(NOW_MS - 2 * MINUTE_MS),
      }),
      makeCandidate("attn-needs-input-pinned", {
        status: "needs_input",
        pinnedAt: isoAt(NOW_MS - DAY_MS),
        updatedAt: isoAt(NOW_MS - 6 * MINUTE_MS),
      }),
    );

    // 30 idle foreground workspaces (mix of recent and older)
    for (let index = 0; index < 30; index += 1) {
      const idleTimestamp = isoAt(NOW_MS - (40 - index) * DAY_MS);
      candidates.push(
        makeCandidate(`idle-${index}`, {
          status: "done",
          // Higher index = more recent
          createdAt: idleTimestamp,
          updatedAt: idleTimestamp,
        }),
      );
    }

    const plan = planWorkspaceObservation({
      candidates,
      demandedWorkspaceIds: new Set(),
    });

    // All 5 running workspaces get live watch; 0 file watchers on pinned, attention, or idle.
    expect(plan.liveWatch.map((candidate) => candidate.id)).toEqual([
      "running-4",
      "running-3",
      "running-2",
      "running-1",
      "running-0",
    ]);

    // All 53 remaining foreground workspaces (5 attention + 18 pinned + 30 idle) enter one-shot queue.
    const queueIds = plan.oneShotRefresh.map((candidate) => candidate.id);
    expect(queueIds).toHaveLength(53);

    // Priority 1: attention/paused (needs_input [pinned first] -> failed -> waiting -> attention)
    expect(queueIds.slice(0, 5)).toEqual([
      "attn-needs-input-pinned",
      "attn-needs-input-unpinned",
      "attn-failed",
      "attn-waiting",
      "attn-attention",
    ]);

    // Priority 2: all 18 pinned workspaces, most recently active first (pinned-17 down to pinned-0)
    expect(queueIds.slice(5, 23)).toEqual(
      Array.from({ length: 18 }, (_, offset) => `pinned-${17 - offset}`),
    );

    // Priority 3: all 30 idle foreground workspaces, descending by latestWorkspaceActivityMs
    expect(queueIds.slice(23)).toEqual(
      Array.from({ length: 30 }, (_, offset) => `idle-${29 - offset}`),
    );
  });

  test("keeps all 50 running worktrees live-watched (uncapped) and queues all 77 idle worktrees for one-shot hydration", () => {
    const candidates: ActiveWorkspaceCandidate[] = [];

    for (let index = 0; index < 50; index += 1) {
      candidates.push(
        makeCandidate(`running-${index}`, {
          status: "running",
          updatedAt: isoAt(NOW_MS - (60 - index) * MINUTE_MS),
        }),
      );
    }
    for (let index = 0; index < 77; index += 1) {
      candidates.push(
        makeCandidate(`idle-${index}`, {
          status: "done",
          updatedAt: isoAt(NOW_MS - (80 - index) * HOUR_MS),
        }),
      );
    }

    const plan = planWorkspaceObservation({
      candidates,
      demandedWorkspaceIds: new Set(),
    });

    expect(plan.liveWatch).toHaveLength(50);
    expect(plan.liveWatch.every((candidate) => candidate.status === "running")).toBe(true);
    expect(plan.oneShotRefresh).toHaveLength(77);
    expect(plan.oneShotRefresh.every((candidate) => candidate.status === "done")).toBe(true);
  });

  test("routes foreground workspaces with open PRs into Mode 2 forgePoll (zero file watchers) and excludes closed/merged/background workspaces", () => {
    const sharedLiveCwd = resolve("/repo/worktrees/shared-live");
    const sharedOpenPrCwd = resolve("/repo/worktrees/shared-open-pr");
    const candidates = [
      makeCandidate("open-pr-pending", {
        status: "done",
        hasOpenPullRequest: true,
        hasHydratedSnapshot: true,
      }),
      makeCandidate("open-pr-green", {
        status: "done",
        hasOpenPullRequest: true,
        hasHydratedSnapshot: true,
      }),
      makeCandidate("merged-pr", {
        status: "done",
        hasOpenPullRequest: false,
        hasHydratedSnapshot: true,
      }),
      makeCandidate("bg-open-pr", {
        background: true,
        status: "done",
        hasOpenPullRequest: true,
        hasHydratedSnapshot: true,
      }),
      makeCandidate("live-owner", {
        workspaceDirectory: sharedLiveCwd,
        status: "running",
        hasOpenPullRequest: true,
        hasHydratedSnapshot: true,
      }),
      makeCandidate("live-sibling-open-pr", {
        workspaceDirectory: sharedLiveCwd,
        status: "done",
        hasOpenPullRequest: true,
        hasHydratedSnapshot: true,
      }),
      makeCandidate("shared-pr-1", {
        workspaceDirectory: sharedOpenPrCwd,
        status: "done",
        hasOpenPullRequest: true,
        hasHydratedSnapshot: true,
      }),
      makeCandidate("shared-pr-2", {
        workspaceDirectory: sharedOpenPrCwd,
        status: "attention",
        hasOpenPullRequest: true,
        hasHydratedSnapshot: true,
      }),
      makeCandidate("cold-idle", {
        status: "done",
        hasOpenPullRequest: false,
        hasHydratedSnapshot: false,
      }),
    ];

    const plan = planWorkspaceObservation({
      candidates,
      demandedWorkspaceIds: new Set(),
    });

    // Only running workspace holds Mode 1 live file watchers — open PRs do NOT hold file watchers.
    expect(plan.liveWatch.map((candidate) => candidate.id)).toEqual(["live-owner"]);
    // Open PRs (both pending and green) enter Mode 2 forgePoll, deduplicated by cwd and excluding live-watched cwds.
    expect(plan.forgePoll.map((candidate) => candidate.id)).toEqual([
      "shared-pr-2",
      "open-pr-green",
      "open-pr-pending",
    ]);
    expect(plan.oneShotRefresh.map((candidate) => candidate.id)).toEqual(["cold-idle"]);
  });

  test("prioritizes needsForcedRefresh (post-live-watch flush) ahead of attention/pinned/recent even when hydrated or in forgePoll", () => {
    const candidates = [
      makeCandidate("just-exited-open-pr", {
        status: "done",
        hasOpenPullRequest: true,
        hasHydratedSnapshot: true,
        needsForcedRefresh: true,
      }),
      makeCandidate("cold-attention", {
        status: "needs_input",
        hasHydratedSnapshot: false,
      }),
      makeCandidate("cold-pinned", {
        status: "done",
        pinnedAt: isoAt(NOW_MS - HOUR_MS),
        hasHydratedSnapshot: false,
      }),
    ];

    const plan = planWorkspaceObservation({
      candidates,
      demandedWorkspaceIds: new Set(),
    });

    expect(plan.liveWatch).toEqual([]);
    expect(plan.forgePoll.map((candidate) => candidate.id)).toEqual(["just-exited-open-pr"]);
    expect(plan.oneShotRefresh.map((candidate) => candidate.id)).toEqual([
      "just-exited-open-pr",
      "cold-attention",
      "cold-pinned",
    ]);
  });

  test("keeps a workspace with masked running activity (needs_input + running agent/terminal) in live watch", () => {
    const candidates = [
      makeCandidate("masked-running", {
        status: "needs_input",
        hasRunningActivity: true,
      }),
      makeCandidate("paused-only", {
        status: "needs_input",
        hasRunningActivity: false,
      }),
    ];

    const plan = planWorkspaceObservation({
      candidates,
      demandedWorkspaceIds: new Set(),
    });

    expect(plan.liveWatch.map((candidate) => candidate.id)).toEqual(["masked-running"]);
    expect(plan.oneShotRefresh.map((candidate) => candidate.id)).toEqual(["paused-only"]);
  });

  test("excludes background workspaces from both live watch and one-shot refresh unless directly demanded", () => {
    const demandedBgCwd = resolve("/repo/worktrees/bg-demanded-cwd");
    const candidates = [
      makeCandidate("bg-running", { background: true, status: "running" }),
      makeCandidate("bg-pinned", { background: true, pinnedAt: isoAt(NOW_MS - HOUR_MS) }),
      makeCandidate("bg-attention", { background: true, status: "attention" }),
      makeCandidate("bg-demanded-id", { background: true, status: "done" }),
      makeCandidate("bg-demanded-cwd", {
        background: true,
        status: "done",
        workspaceDirectory: demandedBgCwd,
      }),
    ];

    const plan = planWorkspaceObservation({
      candidates,
      demandedWorkspaceIds: new Set(["bg-demanded-id"]),
      demandedCwds: new Set([demandedBgCwd]),
    });

    expect(plan.liveWatch.map((candidate) => candidate.id)).toEqual([
      "bg-demanded-cwd",
      "bg-demanded-id",
    ]);
    expect(plan.oneShotRefresh).toEqual([]);
  });

  test("skips directory workspaces and deduplicates one-shot refresh candidates sharing a cwd", () => {
    const sharedWatchedCwd = resolve("/repo/shared-watched");
    const sharedIdleCwd = resolve("/repo/shared-idle");
    const candidates = [
      makeCandidate("plain-dir", { workspaceKind: "directory", status: "done" }),
      makeCandidate("watched-owner", {
        workspaceDirectory: sharedWatchedCwd,
        status: "running",
      }),
      makeCandidate("watched-sibling", {
        workspaceDirectory: sharedWatchedCwd,
        status: "done",
      }),
      makeCandidate("idle-low", {
        workspaceDirectory: sharedIdleCwd,
        status: "done",
        updatedAt: isoAt(NOW_MS - 10 * DAY_MS),
      }),
      makeCandidate("idle-high", {
        workspaceDirectory: sharedIdleCwd,
        status: "attention",
        updatedAt: isoAt(NOW_MS - MINUTE_MS),
      }),
      makeCandidate("idle-mid", {
        status: "done",
        pinnedAt: isoAt(NOW_MS - DAY_MS),
      }),
    ];

    const plan = planWorkspaceObservation({
      candidates,
      demandedWorkspaceIds: new Set(),
    });

    expect(plan.liveWatch.map((candidate) => candidate.id)).toEqual(["watched-owner"]);
    // idle-high beats idle-mid (attention > pinned) and deduplicates sharedIdleCwd ahead of idle-low.
    expect(plan.oneShotRefresh.map((candidate) => candidate.id)).toEqual(["idle-high", "idle-mid"]);
  });
});

describe("snapshot policy predicates", () => {
  test("hasOpenPullRequest matches open PRs (pending or settled) and excludes merged or closed PRs", () => {
    expect(hasOpenPullRequest(null)).toBe(false);
    expect(hasOpenPullRequest(makeSnapshot())).toBe(false);
    expect(
      hasOpenPullRequest(
        makeSnapshot({
          forge: {
            pullRequest: {
              url: "https://github.com/acme/repo/pull/1",
              title: "PR",
              state: "OPEN",
              baseRefName: "main",
              headRefName: "feature",
              isMerged: false,
              checksStatus: "pending",
              checks: [],
            },
          },
        }),
      ),
    ).toBe(true);
    expect(
      hasOpenPullRequest(
        makeSnapshot({
          forge: {
            pullRequest: {
              url: "https://github.com/acme/repo/pull/1",
              title: "PR",
              state: "open",
              baseRefName: "main",
              headRefName: "feature",
              isMerged: false,
              checksStatus: "success",
              checks: [{ name: "ci", status: "success" }],
            },
          },
        }),
      ),
    ).toBe(true);
    expect(
      hasOpenPullRequest(
        makeSnapshot({
          forge: {
            pullRequest: {
              url: "https://github.com/acme/repo/pull/2",
              title: "Merged PR",
              state: "MERGED",
              baseRefName: "main",
              headRefName: "feature",
              isMerged: true,
              checksStatus: "pending",
              checks: [{ name: "ci", status: "pending" }],
            },
          },
        }),
      ),
    ).toBe(false);
    expect(
      hasOpenPullRequest(
        makeSnapshot({
          forge: {
            pullRequest: {
              url: "https://github.com/acme/repo/pull/3",
              title: "Closed PR",
              state: "closed",
              baseRefName: "main",
              headRefName: "feature",
              isMerged: false,
              checksStatus: "pending",
              checks: [{ name: "ci", status: "pending" }],
            },
          },
        }),
      ),
    ).toBe(false);
  });

  test("isSnapshotHydrated distinguishes cold/git-only snapshots from forge-hydrated and non-remote snapshots", () => {
    expect(isSnapshotHydrated(null)).toBe(false);
    expect(isSnapshotHydrated(makeSnapshot({ isGit: false, remoteUrl: null }))).toBe(true);
    expect(
      isSnapshotHydrated(
        makeSnapshot({
          currentBranch: null,
          remoteUrl: "https://github.com/acme/repo.git",
          forge: { forge: "github", featuresEnabled: false, authState: "no_remote" },
        }),
      ),
    ).toBe(true);
    expect(
      isSnapshotHydrated(
        makeSnapshot({
          remoteUrl: null,
          forge: { forge: undefined, featuresEnabled: false, authState: "no_remote" },
        }),
      ),
    ).toBe(true);
    expect(
      isSnapshotHydrated(
        makeSnapshot({
          remoteUrl: "/tmp/local-upstream.git",
          forge: { forge: undefined, featuresEnabled: false, authState: "no_remote" },
        }),
      ),
    ).toBe(true);
    // Git-only snapshot with a GitHub remote has NOT hydrated forge yet — even when sync
    // remote resolution pre-populated `forge: "github"` on the `no_remote` placeholder.
    expect(
      isSnapshotHydrated(
        makeSnapshot({
          remoteUrl: "https://github.com/acme/repo.git",
          forge: { forge: undefined, featuresEnabled: false, authState: "no_remote" },
        }),
      ),
    ).toBe(false);
    expect(
      isSnapshotHydrated(
        makeSnapshot({
          remoteUrl: "https://github.com/acme/repo.git",
          forge: { forge: "github", featuresEnabled: false, authState: "no_remote" },
        }),
      ),
    ).toBe(false);
    // Forge-hydrated snapshot (even when unauthenticated or no PR found) IS hydrated.
    expect(
      isSnapshotHydrated(
        makeSnapshot({
          remoteUrl: "https://github.com/acme/repo.git",
          forge: { forge: "github", featuresEnabled: true, authState: "authenticated" },
        }),
      ),
    ).toBe(true);
    expect(
      isSnapshotHydrated(
        makeSnapshot({
          remoteUrl: "https://github.com/acme/repo.git",
          forge: { forge: undefined, featuresEnabled: false, authState: "unauthenticated" },
        }),
      ),
    ).toBe(true);
    // Transient Forge lookup failures (forge.error or authState: "error") are NOT hydrated.
    expect(
      isSnapshotHydrated(
        makeSnapshot({
          remoteUrl: "https://github.com/acme/repo.git",
          forge: {
            forge: "github",
            featuresEnabled: true,
            authState: "authenticated",
            error: { message: "gh api rate limit exceeded" },
          },
        }),
      ),
    ).toBe(false);
    expect(
      isSnapshotHydrated(
        makeSnapshot({
          remoteUrl: "https://github.com/acme/repo.git",
          forge: {
            forge: "github",
            featuresEnabled: false,
            authState: "error",
            error: { message: "gh timed out" },
          },
        }),
      ),
    ).toBe(false);
  });
});
