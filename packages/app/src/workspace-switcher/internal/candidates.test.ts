import { describe, expect, it } from "vitest";
import {
  buildWorkspaceSwitcherCandidates,
  DEFAULT_WORKSPACE_SWITCHER_LIMIT,
  isWorkspaceCandidateEligible,
  switcherCandidateKey,
  type SwitcherCandidate,
  type SwitcherScreenCandidate,
  type SwitcherWorkspaceCandidate,
} from "./candidates";

function idOf(candidate: SwitcherCandidate): string {
  return candidate.kind === "workspace" ? candidate.workspaceId : candidate.screenId;
}

function makeScreen(
  screenId: string,
  overrides: Partial<SwitcherScreenCandidate> = {},
): SwitcherScreenCandidate {
  return {
    kind: "screen",
    key: `screen:host-a:notes:${screenId}`,
    serverId: "host-a",
    pluginId: "notes",
    screenId,
    params: {},
    title: `Screen ${screenId}`,
    icon: null,
    ...overrides,
  };
}

function screenVisit(screenId: string) {
  return { serverId: "host-a", pluginId: "notes", screenId, params: {} };
}

function makeWorkspace(
  id: string,
  overrides: Partial<SwitcherWorkspaceCandidate> = {},
): SwitcherWorkspaceCandidate {
  return {
    kind: "workspace",
    serverId: "host-a",
    workspaceId: id,
    workspaceKey: `${overrides.serverId ?? "host-a"}:${id}`,
    name: `Workspace ${id}`,
    title: `Workspace ${id}`,
    project: { viewKey: "proj-1", name: "paseo", id: "proj-1", repoRoot: "/repo" },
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
      current: { serverId: "host-a", workspaceId: "a" },
      availableWorkspaces: [wsC, wsB, wsA],
      availableScreens: [],
    });

    expect(candidates.map(idOf)).toEqual(["a", "b", "c"]);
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
      current: { serverId: "host-a", workspaceId: "w1" },
      availableWorkspaces: workspaces,
      availableScreens: [],
    });

    expect(candidates).toHaveLength(DEFAULT_WORKSPACE_SWITCHER_LIMIT);
    expect(candidates.map(idOf)).toEqual(["w1", "w4", "w2", "w5", "w3"]);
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
      current: { serverId: "host-a", workspaceId: "live" },
      availableWorkspaces: [archiving, live, other],
      availableScreens: [],
    });

    expect(candidates.map(idOf)).toEqual(["live", "other"]);
  });

  it("places the current workspace first even if MRU has not recorded it yet", () => {
    const wsA = makeWorkspace("a", { activityAt: new Date("2026-12-05T01:00:00Z") });
    const wsB = makeWorkspace("b", { activityAt: new Date("2026-12-05T02:00:00Z") });
    const wsC = makeWorkspace("c", { activityAt: new Date("2026-12-05T03:00:00Z") });

    const candidates = buildWorkspaceSwitcherCandidates({
      mru: [
        { serverId: "host-a", workspaceId: "b" },
        { serverId: "host-a", workspaceId: "c" },
      ],
      current: { serverId: "host-a", workspaceId: "a" },
      availableWorkspaces: [wsA, wsB, wsC],
      availableScreens: [],
    });

    expect(candidates.map(idOf)).toEqual(["a", "b", "c"]);
  });

  it("handles cross-host workspaces with identical workspaceId independently", () => {
    const hostA = makeWorkspace("shared", { serverId: "host-a" });
    const hostB = makeWorkspace("shared", { serverId: "host-b" });

    const candidates = buildWorkspaceSwitcherCandidates({
      mru: [
        { serverId: "host-b", workspaceId: "shared" },
        { serverId: "host-a", workspaceId: "shared" },
      ],
      current: { serverId: "host-b", workspaceId: "shared" },
      availableWorkspaces: [hostA, hostB],
      availableScreens: [],
    });

    expect(candidates.map(switcherCandidateKey)).toEqual(["host-b:shared", "host-a:shared"]);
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

describe("buildWorkspaceSwitcherCandidates with plugin screens", () => {
  it("interleaves visited screens with workspaces in visit order", () => {
    const candidates = buildWorkspaceSwitcherCandidates({
      mru: [
        { serverId: "host-a", workspaceId: "a" },
        screenVisit("inbox"),
        { serverId: "host-a", workspaceId: "b" },
      ],
      current: { serverId: "host-a", workspaceId: "a" },
      availableWorkspaces: [makeWorkspace("a"), makeWorkspace("b")],
      availableScreens: [makeScreen("inbox")],
    });

    expect(candidates.map(idOf)).toEqual(["a", "inbox", "b"]);
  });

  it("anchors the current screen first so the previous workspace is next", () => {
    const candidates = buildWorkspaceSwitcherCandidates({
      mru: [screenVisit("inbox"), { serverId: "host-a", workspaceId: "a" }],
      current: screenVisit("inbox"),
      availableWorkspaces: [makeWorkspace("a")],
      availableScreens: [makeScreen("inbox")],
    });

    expect(candidates.map(idOf)).toEqual(["inbox", "a"]);
  });

  it("skips a visited screen that is no longer available", () => {
    const candidates = buildWorkspaceSwitcherCandidates({
      mru: [screenVisit("gone"), { serverId: "host-a", workspaceId: "a" }],
      current: null,
      availableWorkspaces: [makeWorkspace("a")],
      availableScreens: [],
    });

    expect(candidates.map(idOf)).toEqual(["a"]);
  });

  it("never backfills an unvisited screen and counts screens toward the limit", () => {
    const workspaces = ["w1", "w2", "w3", "w4", "w5"].map((id) => makeWorkspace(id));
    const candidates = buildWorkspaceSwitcherCandidates({
      mru: [screenVisit("inbox")],
      current: null,
      availableWorkspaces: workspaces,
      availableScreens: [makeScreen("inbox"), makeScreen("unvisited")],
    });

    expect(candidates).toHaveLength(DEFAULT_WORKSPACE_SWITCHER_LIMIT);
    expect(candidates[0]).toMatchObject({ kind: "screen", screenId: "inbox" });
    expect(candidates.map(idOf)).not.toContain("unvisited");
  });
});
