import { describe, expect, it } from "vitest";
import type { PrHint } from "@/git/pr-hint";
import type { WorkspaceMetaFacts } from "@/components/sidebar/workspace-meta-row";
import { isInOtherWorkspace, selectSubagentMetaItems } from "./workspace-meta";

const PR: PrHint = {
  url: "https://github.com/acme/app/pull/12514",
  number: 12514,
  state: "open",
  forge: "github",
  checksStatus: "success",
};

const FACTS: WorkspaceMetaFacts = {
  projectId: "project-app",
  projectName: "app",
  workspaceName: "shell-layout-phase-2",
  currentBranch: "shell-layout-phase-2",
  prHint: PR,
  diffStat: { additions: 214, deletions: 38 },
};

function select(
  overrides: Partial<Parameters<typeof selectSubagentMetaItems>[0]> = {},
): ReturnType<typeof selectSubagentMetaItems> {
  return selectSubagentMetaItems({
    facts: FACTS,
    currentProjectId: "project-app",
    crossHost: false,
    compact: false,
    ...overrides,
  });
}

const kinds = (items: ReturnType<typeof selectSubagentMetaItems>) =>
  items?.map((item) => item.kind);

it("keeps the branch on isolated rows and makes room for a change request on compact", () => {
  expect(
    select({ isolated: true, compact: true, facts: { ...FACTS, prHint: null } }),
  ).toContainEqual({
    kind: "branch",
    name: FACTS.currentBranch,
  });
  expect(
    select({
      isolated: true,
      compact: true,
      facts: { ...FACTS, currentBranch: "a".repeat(200) },
    })?.map((item) => item.kind),
  ).toEqual(["changeRequest", "checks"]);
});

describe("isInOtherWorkspace", () => {
  const here = { serverId: "a", workspaceId: "w1" };

  it("is false for a child in the same workspace on the same host", () => {
    expect(isInOtherWorkspace({ ...here, rowServerId: "a", rowWorkspaceId: "w1" })).toBe(false);
  });

  it("is true for a child on another host", () => {
    expect(isInOtherWorkspace({ ...here, rowServerId: "b", rowWorkspaceId: "w1" })).toBe(true);
  });

  it("is true for a child in another workspace on the same host", () => {
    expect(isInOtherWorkspace({ ...here, rowServerId: "a", rowWorkspaceId: "w2" })).toBe(true);
  });

  it("is false when the daemon sent no workspace id", () => {
    expect(isInOtherWorkspace({ ...here, rowServerId: "a", rowWorkspaceId: undefined })).toBe(
      false,
    );
  });
});

describe("selectSubagentMetaItems", () => {
  it("reads change request, checks, then diff for an open change request", () => {
    expect(kinds(select())).toEqual(["changeRequest", "checks", "diff"]);
  });

  it.each([
    ["passed", { ...PR, checksStatus: "success" as const }],
    ["running", { ...PR, checksStatus: "pending" as const }],
    ["failed", { ...PR, checksStatus: "failure" as const }],
  ])("carries %s checks with their word", (state, prHint) => {
    const checks = select({ facts: { ...FACTS, prHint } })?.find((item) => item.kind === "checks");
    expect(checks).toMatchObject({ kind: "checks", summary: { state }, label: true });
  });

  it("keeps the merged and closed change request so the row can name its state", () => {
    for (const state of ["merged", "closed"] as const) {
      const items = select({ facts: { ...FACTS, prHint: { ...PR, state } } });
      expect(items?.find((item) => item.kind === "changeRequest")).toMatchObject({
        hint: { state },
      });
    }
  });

  it("shows the diff alone when there is no change request", () => {
    expect(kinds(select({ facts: { ...FACTS, prHint: null } }))).toEqual(["diff"]);
  });

  it("says nothing for a same-project git workspace with no change request and no diff", () => {
    expect(select({ facts: { ...FACTS, prHint: null, diffStat: null } })).toEqual([]);
  });

  it("leads with the project when the child belongs to another project", () => {
    expect(kinds(select({ currentProjectId: "project-other" }))).toEqual([
      "project",
      "changeRequest",
      "checks",
      "diff",
    ]);
  });

  it("leads with host then project for a child on another host", () => {
    expect(kinds(select({ crossHost: true }))).toEqual([
      "host",
      "project",
      "changeRequest",
      "checks",
      "diff",
    ]);
  });

  it("names the project on another host even when its project id matches", () => {
    expect(kinds(select({ crossHost: true }))).toContain("project");
  });

  it("names a folder that is not a git repository by its workspace name", () => {
    const facts: WorkspaceMetaFacts = {
      ...FACTS,
      workspaceName: "research-notes",
      currentBranch: null,
      prHint: null,
      diffStat: null,
    };
    expect(select({ facts })).toEqual([{ kind: "project", name: "research-notes" }]);
  });

  it("does not repeat the folder when another project already names the line", () => {
    const facts: WorkspaceMetaFacts = {
      ...FACTS,
      workspaceName: "research-notes",
      currentBranch: null,
      prHint: null,
      diffStat: null,
    };
    expect(select({ facts, currentProjectId: "project-other" })).toEqual([
      { kind: "project", name: "app" },
    ]);
  });

  it("returns null when the workspace is not in the client's store", () => {
    expect(select({ facts: null })).toBeNull();
  });
});

describe("selectSubagentMetaItems on compact", () => {
  it("drops the checks word and the diff once there is a change request", () => {
    const items = select({ compact: true });
    expect(kinds(items)).toEqual(["changeRequest", "checks"]);
    expect(items?.find((item) => item.kind === "checks")).toMatchObject({ label: false });
  });

  it("keeps the diff when there is no change request", () => {
    expect(kinds(select({ compact: true, facts: { ...FACTS, prHint: null } }))).toEqual(["diff"]);
  });
});
