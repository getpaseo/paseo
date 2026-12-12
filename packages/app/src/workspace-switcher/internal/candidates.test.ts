import { describe, expect, it } from "vitest";
import {
  buildWorkspaceSwitcherCandidates,
  DEFAULT_WORKSPACE_SWITCHER_LIMIT,
  isWorkspaceCandidateEligible,
  indexWorkspaceSwitcherCandidates,
  selectWorkspaceSwitcherCandidates,
  type SwitcherWorkspaceCandidate,
} from "./candidates";

function makeWorkspace(
  id: string,
  overrides: Partial<SwitcherWorkspaceCandidate> = {},
): SwitcherWorkspaceCandidate {
  return {
    serverId: "host-a",
    workspaceId: id,
    workspaceKey: `${overrides.serverId ?? "host-a"}:${id}`,
    name: `Workspace ${id}`,
    title: `Workspace ${id}`,
    projectViewKey: "proj-1",
    projectName: "paseo",
    projectId: "proj-1",
    repoRoot: "/repo",
    currentBranch: `feat/${id}`,
    prHint: null,
    changeRequestNumber: null,
    activityAt: new Date("2026-12-05T00:00:00Z"),
    background: false,
    archivingAt: null,
    ...overrides,
  };
}

describe("buildWorkspaceSwitcherCandidates", () => {
  it("preserves user visit MRU order even when daemon activityAt is newer on another workspace", () => {
    const wsA = makeWorkspace("a", { activityAt: new Date("2026-12-05T01:00:00Z") });
    const wsB = makeWorkspace("b", { activityAt: new Date("2026-12-05T02:00:00Z") });
    const wsC = makeWorkspace("c", { activityAt: new Date("2026-12-05T09:00:00Z") });

    const candidates = buildWorkspaceSwitcherCandidates({
      mru: [
        { serverId: "host-a", workspaceId: "a" },
        { serverId: "host-a", workspaceId: "b" },
        { serverId: "host-a", workspaceId: "c" },
      ],
      currentWorkspace: { serverId: "host-a", workspaceId: "a" },
      availableWorkspaces: [wsC, wsB, wsA],
    });

    expect(candidates.map((item) => item.workspaceId)).toEqual(["a", "b", "c"]);
  });

  it("backfills cold-start slots up to 5 from activity-sorted non-background workspaces", () => {
    const workspaces = [
      makeWorkspace("bg", {
        background: true,
        activityAt: new Date("2026-12-05T10:00:00Z"),
      }),
      makeWorkspace("w1", { activityAt: new Date("2026-12-05T01:00:00Z") }),
      makeWorkspace("w2", { activityAt: new Date("2026-12-05T05:00:00Z") }),
      makeWorkspace("w3", { activityAt: new Date("2026-12-05T03:00:00Z") }),
      makeWorkspace("w4", { activityAt: new Date("2026-12-05T06:00:00Z") }),
      makeWorkspace("w5", { activityAt: new Date("2026-12-05T04:00:00Z") }),
      makeWorkspace("w6", { activityAt: new Date("2026-12-05T02:00:00Z") }),
    ];

    const candidates = buildWorkspaceSwitcherCandidates({
      mru: [{ serverId: "host-a", workspaceId: "w1" }],
      currentWorkspace: { serverId: "host-a", workspaceId: "w1" },
      availableWorkspaces: workspaces,
    });

    expect(candidates).toHaveLength(DEFAULT_WORKSPACE_SWITCHER_LIMIT);
    expect(candidates.map((item) => item.workspaceId)).toEqual(["w1", "w4", "w2", "w5", "w3"]);
  });

  it("reuses the activity ranking with different recent visits", () => {
    const workspaces = Array.from({ length: 40 }, (_, index) =>
      makeWorkspace(String(index), { activityAt: new Date(index) }),
    );
    const index = indexWorkspaceSwitcherCandidates(workspaces);
    const select = (currentWorkspace: SwitcherWorkspaceCandidate) =>
      selectWorkspaceSwitcherCandidates({ currentWorkspace, mru: [], limit: 32 }, index);

    expect(select(workspaces[39]!)).toEqual(workspaces.slice(8).toReversed());
    expect(select(workspaces[0]!)).toEqual([workspaces[0], ...workspaces.slice(9).toReversed()]);
  });

  it("keeps stable ties and the first eligible duplicate at the backfill cutoff", () => {
    const sharedTitle = { title: "Same" };
    const workspaces = ["a", "b", "c", "d"].map((id) => makeWorkspace(id, sharedTitle));
    workspaces.push(makeWorkspace("a", { title: "A", activityAt: new Date("2026-12-06") }));

    const candidates = buildWorkspaceSwitcherCandidates({
      mru: [],
      currentWorkspace: null,
      availableWorkspaces: workspaces,
      limit: 2,
    });

    expect(candidates).toEqual(workspaces.slice(0, 2));
  });

  it("excludes archived, deleted, and archiving workspaces from MRU and backfill", () => {
    const live = makeWorkspace("live", { activityAt: new Date("2026-12-05T01:00:00Z") });
    const archiving = makeWorkspace("archiving", {
      archivingAt: "2026-12-05T05:00:00Z",
      activityAt: new Date("2026-12-05T05:00:00Z"),
    });
    const other = makeWorkspace("other", { activityAt: new Date("2026-12-05T02:00:00Z") });

    const candidates = buildWorkspaceSwitcherCandidates({
      mru: [
        { serverId: "host-a", workspaceId: "deleted-or-archived" },
        { serverId: "host-a", workspaceId: "archiving" },
        { serverId: "host-a", workspaceId: "live" },
      ],
      currentWorkspace: { serverId: "host-a", workspaceId: "live" },
      availableWorkspaces: [archiving, live, other],
    });

    expect(candidates.map((item) => item.workspaceId)).toEqual(["live", "other"]);
  });

  it("places currentWorkspace first even if MRU has not recorded it yet", () => {
    const wsA = makeWorkspace("a", { activityAt: new Date("2026-12-05T01:00:00Z") });
    const wsB = makeWorkspace("b", { activityAt: new Date("2026-12-05T02:00:00Z") });
    const wsC = makeWorkspace("c", { activityAt: new Date("2026-12-05T03:00:00Z") });

    const candidates = buildWorkspaceSwitcherCandidates({
      mru: [
        { serverId: "host-a", workspaceId: "b" },
        { serverId: "host-a", workspaceId: "c" },
      ],
      currentWorkspace: { serverId: "host-a", workspaceId: "a" },
      availableWorkspaces: [wsA, wsB, wsC],
    });

    expect(candidates.map((item) => item.workspaceId)).toEqual(["a", "b", "c"]);
  });

  it("handles cross-host workspaces with identical workspaceId independently", () => {
    const hostA = makeWorkspace("shared", { serverId: "host-a" });
    const hostB = makeWorkspace("shared", { serverId: "host-b" });

    const candidates = buildWorkspaceSwitcherCandidates({
      mru: [
        { serverId: "host-b", workspaceId: "shared" },
        { serverId: "host-a", workspaceId: "shared" },
      ],
      currentWorkspace: { serverId: "host-b", workspaceId: "shared" },
      availableWorkspaces: [hostA, hostB],
    });

    expect(candidates.map((item) => item.workspaceKey)).toEqual(["host-b:shared", "host-a:shared"]);
  });

  it("validates live eligibility before committing a frozen candidate", () => {
    expect(isWorkspaceCandidateEligible({ background: false, archivingAt: null })).toBe(true);
    expect(
      isWorkspaceCandidateEligible({ background: false, archivingAt: "2026-12-05T00:00:00Z" }),
    ).toBe(false);
    expect(isWorkspaceCandidateEligible({ background: true, archivingAt: null })).toBe(false);
    expect(isWorkspaceCandidateEligible(null)).toBe(false);
  });
});
