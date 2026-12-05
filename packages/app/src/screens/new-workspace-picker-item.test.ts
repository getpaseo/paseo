import { describe, expect, it } from "vitest";
import { buildVisibleComboboxOptions } from "@/components/ui/combobox-options";
import type { ForgeSearchItem } from "@getpaseo/protocol/messages";
import {
  type BranchPickerDetail,
  branchPickerOptionId,
  buildBranchPickerItems,
  buildPickerOptionData,
  defaultBasePickerItem,
  mergeBranchPickerDetails,
  pickerItemToCheckoutRequest,
  refListOptions,
  startsNewBranch,
  type PickerItem,
} from "./new-workspace-picker-item";

const prItem: ForgeSearchItem = {
  kind: "change_request",
  number: 42,
  title: "Add picker",
  url: "https://example.com/pull/42",
  state: "open",
  body: null,
  labels: [],
  baseRefName: "main",
  headRefName: "feature/picker",
};

describe("branchPickerOptionId", () => {
  it("distinguishes a local origin-prefixed branch from the origin ref", () => {
    expect(branchPickerOptionId("refs/heads/origin/main")).not.toBe(
      branchPickerOptionId("refs/remotes/origin/main"),
    );
  });
});

describe("pickerItemToCheckoutRequest", () => {
  it("returns undefined for no selection (null)", () => {
    expect(pickerItemToCheckoutRequest(null)).toBeUndefined();
  });

  it("maps a branch row to branch-off with its exact ref", () => {
    const item: PickerItem = {
      kind: "branch",
      name: "dev",
      refName: "refs/heads/dev",
      accessibilityLabel: "dev, local branch",
    };
    expect(pickerItemToCheckoutRequest(item)).toEqual({
      action: "branch-off",
      refName: "refs/heads/dev",
    });
  });

  it("maps a github-pr row to checkout using the head ref and pr number", () => {
    const item: PickerItem = {
      kind: "github-pr",
      item: prItem,
    };
    expect(pickerItemToCheckoutRequest(item)).toEqual({
      action: "checkout",
      refName: "feature/picker",
      checkoutSource: { kind: "change_request", forge: "github", number: 42 },
      githubPrNumber: 42,
    });
  });

  it("handles a github-pr with a null baseRef", () => {
    const item: PickerItem = {
      kind: "github-pr",
      item: {
        ...prItem,
        number: 7,
        title: "Orphan branch",
        baseRefName: null,
        headRefName: "orphan",
      },
    };
    expect(pickerItemToCheckoutRequest(item)).toEqual({
      action: "checkout",
      refName: "orphan",
      checkoutSource: { kind: "change_request", forge: "github", number: 7 },
      githubPrNumber: 7,
    });
  });

  it("does not send the legacy githubPrNumber for non-GitHub change requests", () => {
    const item: PickerItem = {
      kind: "github-pr",
      item: {
        ...prItem,
        forge: "gitlab",
        number: 21,
        projectPath: "acme/repo",
        url: "https://gitlab.example.com/acme/repo/-/merge_requests/21",
      },
    };
    expect(pickerItemToCheckoutRequest(item)).toEqual({
      action: "checkout",
      refName: "feature/picker",
      checkoutSource: {
        kind: "change_request",
        forge: "gitlab",
        number: 21,
        projectPath: "acme/repo",
      },
    });
  });
});

describe("pickerItemToCheckoutRequest with an action", () => {
  it("keeps the selected ref when checking a branch out", () => {
    const item: PickerItem = {
      kind: "branch",
      name: "dev",
      refName: "refs/remotes/origin/dev",
      accessibilityLabel: "dev, origin branch",
    };
    expect(pickerItemToCheckoutRequest(item, "checkout")).toEqual({
      action: "checkout",
      refMode: "exact",
      refName: "refs/remotes/origin/dev",
    });
  });

  it("branches off a pull request, still naming the pull request", () => {
    const item: PickerItem = { kind: "github-pr", item: prItem };
    expect(pickerItemToCheckoutRequest(item, "branch-off")).toEqual({
      action: "branch-off",
      refName: "feature/picker",
      checkoutSource: { kind: "change_request", forge: "github", number: 42 },
      githubPrNumber: 42,
    });
  });
});

describe("refListOptions", () => {
  it("keeps checkout choices on different remotes distinct", () => {
    const data = buildPickerOptionData({
      branchDetails: [
        {
          name: "refs/remotes/company/topic",
          refName: "refs/remotes/company/topic",
          committerDate: 1,
        },
        {
          name: "refs/remotes/upstream/topic",
          refName: "refs/remotes/upstream/topic",
          committerDate: 2,
        },
      ],
      prItems: [],
      baseItem: null,
    });
    const rows = refListOptions({ ...data, kind: "branch", action: "checkout" });
    expect(rows.map((row) => row.label)).toEqual(["topic (upstream)", "topic (company)"]);
    expect(
      rows.map((row) => pickerItemToCheckoutRequest(data.itemById.get(row.id)!, "checkout")),
    ).toEqual([
      { action: "checkout", refMode: "exact", refName: "refs/remotes/upstream/topic" },
      { action: "checkout", refMode: "exact", refName: "refs/remotes/company/topic" },
    ]);
  });

  const branchDetails: BranchPickerDetail[] = [
    {
      name: "main",
      committerDate: 20,
      hasLocal: true,
      hasRemote: true,
      localAhead: 1,
      localBehind: 0,
    },
    { name: "dev", committerDate: 10, hasLocal: true, hasRemote: false },
  ];
  const data = buildPickerOptionData({ branchDetails, prItems: [prItem], baseItem: null });

  it("lists branches and pull requests apart", () => {
    const list = (kind: PickerItem["kind"]) =>
      refListOptions({ ...data, kind, action: "branch-off" }).map((option) => option.label);
    expect(list("branch")).toEqual(["main", "main (local)", "dev"]);
    expect(list("github-pr")).toEqual(["#42 Add picker"]);
  });

  it("shows one row per branch when checking out, since both refs check out the same branch", () => {
    const rows = refListOptions({ ...data, kind: "branch", action: "checkout" });
    expect(rows.map((option) => option.label)).toEqual(["main", "dev"]);
  });

  it("keeps the selected row of a branch when checking out", () => {
    const localMain = branchPickerOptionId("refs/heads/main");
    const rows = refListOptions({
      ...data,
      selectedOptionId: localMain,
      kind: "branch",
      action: "checkout",
    });
    expect(rows.map((option) => [option.id, option.label])).toEqual([
      [localMain, "main"],
      [branchPickerOptionId("refs/heads/dev"), "dev"],
    ]);
  });
});

describe("mergeBranchPickerDetails", () => {
  it("retains custom origin destinations and refs omitted by the ordinary result cap", () => {
    const details = mergeBranchPickerDetails({
      normalized: [{ name: "main", hasLocal: true, hasRemote: true, committerDate: 1 }],
      exact: [
        "refs/remotes/origin/main",
        "refs/remotes/cache/topic",
        "refs/remotes/origin/topic",
      ].map((name) => ({
        name,
        branchName: name.endsWith("main") ? "main" : "topic",
        remoteName: "origin",
        committerDate: 1,
      })),
    });
    expect(details.map((detail) => detail.name)).toEqual([
      "main",
      "refs/remotes/cache/topic",
      "refs/remotes/origin/topic",
    ]);
    const data = buildPickerOptionData({ branchDetails: details, prItems: [], baseItem: null });
    const options = refListOptions({
      ...data,
      selectedOptionId: "",
      kind: "branch",
      action: "checkout",
    });
    expect(options.map((option) => option.id)).toContain(
      branchPickerOptionId("refs/remotes/cache/topic"),
    );
    expect(
      pickerItemToCheckoutRequest(
        data.itemById.get(branchPickerOptionId("refs/remotes/cache/topic")) ?? null,
        "checkout",
      ),
    ).toEqual({ action: "checkout", refMode: "exact", refName: "refs/remotes/cache/topic" });
  });
});

describe("buildBranchPickerItems", () => {
  it.each(["team/company", "origin/team"])(
    "retains remote %s and branch identity in checkout rows",
    (remoteName) => {
      const refName = `refs/remotes/${remoteName}/topic`;
      const data = buildPickerOptionData({
        branchDetails: [
          { name: refName, refName, branchName: "topic", remoteName, committerDate: 1 },
        ],
        prItems: [],
        baseItem: null,
      });
      const [item] = [...data.itemById.values()];
      expect(item).toMatchObject({
        name: `topic (${remoteName})`,
        branchName: "topic",
        remoteName,
        refName,
      });
      expect(
        refListOptions({ ...data, selectedOptionId: "", kind: "branch", action: "checkout" }),
      ).toMatchObject([{ label: `topic (${remoteName})` }]);
      expect(pickerItemToCheckoutRequest(item, "checkout")).toEqual({
        action: "checkout",
        refName,
        refMode: "exact",
      });
    },
  );

  it("keeps a normalized local name that resembles an exact remote ref", () => {
    const items = buildBranchPickerItems([
      { name: "refs/remotes/company/topic", committerDate: 1, hasLocal: true, hasRemote: false },
      {
        name: "refs/remotes/company/topic",
        refName: "refs/remotes/company/topic",
        committerDate: 2,
        hasLocal: false,
        hasRemote: true,
      },
    ]);
    expect(items).toEqual([
      {
        kind: "branch",
        name: "refs/remotes/company/topic",
        refName: "refs/heads/refs/remotes/company/topic",
        accessibilityLabel: "refs/remotes/company/topic, local branch",
        committerDate: 1,
      },
      {
        kind: "branch",
        name: "topic (company)",
        refName: "refs/remotes/company/topic",
        accessibilityLabel: "topic (company), company branch",
        committerDate: 2,
      },
    ]);
    expect(pickerItemToCheckoutRequest(items[0])).toEqual({
      action: "branch-off",
      refName: "refs/heads/refs/remotes/company/topic",
    });
  });

  it("keeps exact non-origin refs distinct from local and origin branches", () => {
    const items = buildBranchPickerItems([
      { name: "main", committerDate: 1, hasLocal: true, hasRemote: false },
      {
        name: "refs/remotes/company/main",
        refName: "refs/remotes/company/main",
        committerDate: 2,
        hasLocal: false,
        hasRemote: true,
      },
      {
        name: "refs/remotes/upstream/main",
        refName: "refs/remotes/upstream/main",
        committerDate: 3,
        hasLocal: false,
        hasRemote: true,
      },
    ]);
    expect(items).toEqual([
      {
        kind: "branch",
        name: "main",
        refName: "refs/heads/main",
        accessibilityLabel: "main, local branch",
        committerDate: 1,
      },
      {
        kind: "branch",
        name: "main (company)",
        refName: "refs/remotes/company/main",
        accessibilityLabel: "main (company), company branch",
        committerDate: 2,
      },
      {
        kind: "branch",
        name: "main (upstream)",
        refName: "refs/remotes/upstream/main",
        accessibilityLabel: "main (upstream), upstream branch",
        committerDate: 3,
      },
    ]);
    expect(items.map((item) => pickerItemToCheckoutRequest(item))).toEqual([
      { action: "branch-off", refName: "refs/heads/main" },
      { action: "branch-off", refName: "refs/remotes/company/main" },
      { action: "branch-off", refName: "refs/remotes/upstream/main" },
    ]);
  });

  it("keeps a single origin row when local and origin match", () => {
    expect(
      buildBranchPickerItems([
        {
          name: "main",
          committerDate: 10,
          hasLocal: true,
          hasRemote: true,
          localAhead: 0,
          localBehind: 0,
        },
      ]),
    ).toEqual([
      {
        kind: "branch",
        name: "main",
        refName: "refs/remotes/origin/main",
        accessibilityLabel: "main, origin branch",
        committerDate: 10,
      },
    ]);
  });

  it("puts the origin row first and disambiguates the local row when the refs differ", () => {
    expect(
      buildBranchPickerItems([
        {
          name: "main",
          committerDate: 10,
          hasLocal: true,
          hasRemote: true,
          localAhead: 3,
          localBehind: 2,
        },
      ]),
    ).toEqual([
      {
        kind: "branch",
        name: "main",
        refName: "refs/remotes/origin/main",
        accessibilityLabel: "main, origin branch",
        committerDate: 10,
      },
      {
        kind: "branch",
        name: "main (local)",
        refName: "refs/heads/main",
        divergenceLabel: "+3 −2",
        accessibilityLabel: "main, local branch, 3 commits ahead and 2 behind origin main",
        committerDate: 10,
      },
    ]);
  });

  it("uses an exact origin ref for remote-only branches", () => {
    expect(
      buildBranchPickerItems([
        {
          name: "release",
          committerDate: 5,
          hasLocal: false,
          hasRemote: true,
        },
      ]),
    ).toEqual([
      {
        kind: "branch",
        name: "release",
        refName: "refs/remotes/origin/release",
        accessibilityLabel: "release, origin branch",
        committerDate: 5,
      },
    ]);
  });

  it("keeps the plain name for a local-only branch", () => {
    expect(
      buildBranchPickerItems([
        {
          name: "scratch",
          committerDate: 5,
          hasLocal: true,
          hasRemote: false,
        },
      ]),
    ).toEqual([
      {
        kind: "branch",
        name: "scratch",
        refName: "refs/heads/scratch",
        accessibilityLabel: "scratch, local branch",
        committerDate: 5,
      },
    ]);
  });

  it("shows both refs when their divergence is unavailable", () => {
    expect(
      buildBranchPickerItems([
        {
          name: "main",
          committerDate: 10,
          hasLocal: true,
          hasRemote: true,
        },
      ]),
    ).toEqual([
      {
        kind: "branch",
        name: "main",
        refName: "refs/remotes/origin/main",
        accessibilityLabel: "main, origin branch",
        committerDate: 10,
      },
      {
        kind: "branch",
        name: "main (local)",
        refName: "refs/heads/main",
        accessibilityLabel: "main, local branch",
        committerDate: 10,
      },
    ]);
  });

  it("keeps the legacy unqualified row when provenance is unavailable", () => {
    expect(buildBranchPickerItems([{ name: "legacy", committerDate: 1 }])).toEqual([
      {
        kind: "branch",
        name: "legacy",
        refName: "legacy",
        accessibilityLabel: "legacy, branch",
        committerDate: 1,
      },
    ]);
  });
});

const mainRow: BranchPickerDetail = {
  name: "main",
  committerDate: 10,
  hasLocal: true,
  hasRemote: true,
  localAhead: 2,
  localBehind: 0,
};

describe("buildPickerOptionData", () => {
  it("marks origin and keeps an ahead local main explicit", () => {
    const baseItem = defaultBasePickerItem({
      currentBranch: "main",
      upstreamRef: "refs/remotes/origin/main",
    });
    const data = buildPickerOptionData({ branchDetails: [mainRow], prItems: [], baseItem });

    expect(data.options.map((option) => option.label)).toEqual(["main", "main (local)"]);
    expect(data.selectedOptionId).toBe(branchPickerOptionId("refs/remotes/origin/main"));
  });

  it("adds and disambiguates a fork upstream absent from branch suggestions", () => {
    const baseItem = defaultBasePickerItem({
      currentBranch: "main",
      upstreamRef: "refs/remotes/upstream/main",
    });
    const data = buildPickerOptionData({
      branchDetails: [{ ...mainRow, localAhead: 0, localBehind: 0 }],
      prItems: [],
      baseItem,
    });

    expect(data.options.map((option) => option.label)).toEqual(["main (upstream)", "main"]);
    expect(data.selectedOptionId).toBe(branchPickerOptionId("refs/remotes/upstream/main"));
  });

  it("marks a visible row on an old daemon when local and origin are in sync", () => {
    const baseItem = defaultBasePickerItem({ currentBranch: "main" });
    const data = buildPickerOptionData({
      branchDetails: [{ ...mainRow, localAhead: 0, localBehind: 0 }],
      prItems: [],
      baseItem,
    });

    expect(data.options.map((option) => option.label)).toEqual(["main (local)", "main"]);
    expect(data.selectedOptionId).toBe(branchPickerOptionId("refs/heads/main"));
  });

  it("keeps an explicit local selection marked", () => {
    const baseItem: PickerItem = {
      kind: "branch",
      name: "main (local)",
      refName: "refs/heads/main",
      accessibilityLabel: "main, local branch",
    };
    const data = buildPickerOptionData({
      branchDetails: [mainRow],
      prItems: [],
      baseItem,
    });
    const selected = data.itemById.get(data.selectedOptionId) ?? null;
    expect(pickerItemToCheckoutRequest(selected)).toEqual({
      action: "branch-off",
      refName: "refs/heads/main",
    });
  });
});

describe("defaultBasePickerItem", () => {
  it("starts fresh workspaces at the repository default instead of the checked-out feature", () => {
    const baseItem = defaultBasePickerItem({
      currentBranch: "feature/unrelated",
      upstreamRef: "refs/remotes/origin/feature/unrelated",
      defaultBranchRef: "refs/remotes/origin/main",
    });
    const data = buildPickerOptionData({ branchDetails: [mainRow], prItems: [], baseItem });
    expect(data.selectedOptionId).toBe(branchPickerOptionId("refs/remotes/origin/main"));
    expect(pickerItemToCheckoutRequest(baseItem)).toEqual({
      action: "branch-off",
      refName: "refs/remotes/origin/main",
    });
  });

  it("forks from the source agent's local branch, preserving unpushed commits", () => {
    const item = defaultBasePickerItem(
      {
        currentBranch: "feature/agent",
        upstreamRef: "refs/remotes/origin/feature/agent",
        defaultBranchRef: "refs/remotes/origin/main",
      },
      { forkFromCurrentBranch: true, supportsCanonicalCurrentBranch: true },
    );
    expect(pickerItemToCheckoutRequest(item)).toEqual({
      action: "branch-off",
      refName: "refs/heads/feature/agent",
    });
  });

  it("retains the legacy upstream fork for hosts without canonical branch names", () => {
    const item = defaultBasePickerItem(
      { currentBranch: "heads/release", upstreamRef: "refs/remotes/origin/release" },
      { forkFromCurrentBranch: true },
    );
    expect(pickerItemToCheckoutRequest(item)).toEqual({
      action: "branch-off",
      refName: "refs/remotes/origin/release",
    });
  });

  it("requires a picker choice when an older fork has no upstream", () => {
    expect(
      defaultBasePickerItem({ currentBranch: "heads/release" }, { forkFromCurrentBranch: true }),
    ).toBeNull();
  });

  it("preserves a literal heads prefix on a canonical-capable host", () => {
    expect(
      pickerItemToCheckoutRequest(
        defaultBasePickerItem(
          { currentBranch: "heads/release" },
          { forkFromCurrentBranch: true, supportsCanonicalCurrentBranch: true },
        ),
      ),
    ).toEqual({
      action: "branch-off",
      refName: "refs/heads/heads/release",
    });
  });

  it("uses the default branch from a detached source checkout", () => {
    expect(
      defaultBasePickerItem({ currentBranch: null, defaultBranchRef: "refs/heads/develop" }),
    ).toMatchObject({ name: "develop", refName: "refs/heads/develop" });
  });

  it("does not substitute an unrelated feature when no repository default exists", () => {
    expect(
      defaultBasePickerItem({ currentBranch: "feature/agent", defaultBranchRef: null }),
    ).toBeNull();
  });

  it("uses origin when the current branch tracks origin", () => {
    expect(
      defaultBasePickerItem({
        currentBranch: "main",
        upstreamRef: "refs/remotes/origin/main",
      }),
    ).toMatchObject({ refName: "refs/remotes/origin/main", name: "main" });
  });

  it("uses the exact non-origin upstream", () => {
    expect(
      defaultBasePickerItem({
        currentBranch: "main",
        upstreamRef: "refs/remotes/upstream/main",
      }),
    ).toMatchObject({ refName: "refs/remotes/upstream/main", name: "main" });
  });

  it("keeps old-daemon behavior local", () => {
    expect(defaultBasePickerItem({ currentBranch: "main" })).toMatchObject({
      refName: "refs/heads/main",
      name: "main",
    });
  });

  it("has no default for detached HEAD", () => {
    expect(defaultBasePickerItem({ currentBranch: null })).toBeNull();
  });
});

describe("starting-ref search", () => {
  it.each(["gitlab", "github"] as const)(
    "keeps a %s change request returned for a body-only match",
    (forge) => {
      const item: ForgeSearchItem = {
        ...prItem,
        forge,
        number: 3896,
        title: "fix(config): send environment credentials only to trusted hosts",
        body: "This mirrors the fix shipped for CVE-2024-53858.",
        headRefName: "8545-duo-test",
      };
      const { options } = buildPickerOptionData({
        branchDetails: [],
        prItems: [item],
        baseItem: null,
      });
      const visible = buildVisibleComboboxOptions({
        options,
        searchQuery: "2024",
        searchable: true,
        allowCustomValue: false,
        customValuePrefix: "Use",
      });
      expect(visible.map((option) => option.label)).toEqual([
        `${forge === "gitlab" ? "!" : "#"}3896 fix(config): send environment credentials only to trusted hosts`,
      ]);
      const selected = buildPickerOptionData({
        branchDetails: [],
        prItems: [],
        baseItem: { kind: "github-pr", item },
      });
      expect(
        buildVisibleComboboxOptions({
          options: selected.options,
          searchQuery: "2024",
          searchable: true,
          allowCustomValue: false,
          customValuePrefix: "Use",
        }),
      ).toEqual(visible);
    },
  );
});

describe("startsNewBranch", () => {
  it("is true for a branch-off and for no request, which is the default base on a detached HEAD", () => {
    expect(startsNewBranch(undefined)).toBe(true);
    expect(startsNewBranch({ action: "branch-off", refName: "main" })).toBe(true);
  });

  it("is false for a checkout of a branch or a change request", () => {
    expect(startsNewBranch({ action: "checkout", refName: "feature" })).toBe(false);
    expect(
      startsNewBranch({
        checkoutSource: { kind: "change_request", forge: "github", number: 7 },
      }),
    ).toBe(false);
    expect(startsNewBranch({ githubPrNumber: 7 })).toBe(false);
  });

  it("is true for a branch-off from a change request", () => {
    expect(
      startsNewBranch({
        action: "branch-off",
        checkoutSource: { kind: "change_request", forge: "github", number: 7 },
      }),
    ).toBe(true);
  });
});
