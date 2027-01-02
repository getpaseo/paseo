import { describe, expect, it } from "vitest";

import { createProjectViewKey } from "@/projects/workspace-structure";
import {
  hasVisibleOrderChanged,
  mergeWithRemainder,
  reconcileProjectOrder,
  reconcileWorkspaceOrders,
} from "./sidebar-reorder";

describe("hasVisibleOrderChanged", () => {
  it("returns false when visible order is unchanged", () => {
    expect(
      hasVisibleOrderChanged({
        currentOrder: ["a", "b", "c", "d"],
        reorderedVisibleKeys: ["a", "b", "c"],
      }),
    ).toBe(false);
  });

  it("returns true when visible items are reordered", () => {
    expect(
      hasVisibleOrderChanged({
        currentOrder: ["a", "b", "c", "d"],
        reorderedVisibleKeys: ["b", "a", "c"],
      }),
    ).toBe(true);
  });

  it("returns true when a visible key is missing from current order", () => {
    expect(
      hasVisibleOrderChanged({
        currentOrder: ["a", "b"],
        reorderedVisibleKeys: ["a", "c"],
      }),
    ).toBe(true);
  });
});

describe("mergeWithRemainder", () => {
  it("appends non-visible stored keys after reordered visible keys", () => {
    expect(
      mergeWithRemainder({
        currentOrder: ["a", "x", "b", "y"],
        reorderedVisibleKeys: ["b", "a"],
      }),
    ).toEqual(["b", "a", "x", "y"]);
  });

  it("keeps unknown current keys when no visible keys are reordered", () => {
    expect(
      mergeWithRemainder({
        currentOrder: ["stale", "hidden"],
        reorderedVisibleKeys: [],
      }),
    ).toEqual(["stale", "hidden"]);
  });
});

describe("reconcileProjectOrder", () => {
  const sharedAppKey = "remote:github.com/acme/app";
  const docsKey = "remote:github.com/acme/docs";
  const pHostA = createProjectViewKey({
    kind: "placement",
    serverId: "host-a",
    projectId: "prj_app",
  });
  const pHostAWorktree = createProjectViewKey({
    kind: "placement",
    serverId: "host-a",
    projectId: "prj_wt",
  });
  const pHostB = createProjectViewKey({
    kind: "placement",
    serverId: "host-b",
    projectId: "prj_remote",
  });
  const pHostBWorktree = createProjectViewKey({
    kind: "placement",
    serverId: "host-b",
    projectId: "prj_remote_wt",
  });

  it("keeps the shared key intact across filtered views when both hosts split (Round 3)", () => {
    const afterHostA = reconcileProjectOrder({
      currentOrder: [sharedAppKey, docsKey],
      projects: [
        {
          viewKey: docsKey,
          projectKey: docsKey,
          hosts: [{ serverId: "host-a", projectId: "prj_docs" }],
        },
        {
          viewKey: pHostA,
          projectKey: sharedAppKey,
          hosts: [{ serverId: "host-a", projectId: "prj_app" }],
        },
        {
          viewKey: pHostAWorktree,
          projectKey: sharedAppKey,
          hosts: [{ serverId: "host-a", projectId: "prj_wt" }],
        },
      ],
    });

    expect(afterHostA).toEqual([sharedAppKey, pHostA, pHostAWorktree, docsKey]);

    // Switching to host-b (also split) still anchors host-b's copies right after sharedAppKey, above docs.
    const afterHostB = reconcileProjectOrder({
      currentOrder: afterHostA ?? [],
      projects: [
        {
          viewKey: docsKey,
          projectKey: docsKey,
          hosts: [{ serverId: "host-b", projectId: "prj_remote_docs" }],
        },
        {
          viewKey: pHostB,
          projectKey: sharedAppKey,
          hosts: [{ serverId: "host-b", projectId: "prj_remote" }],
        },
        {
          viewKey: pHostBWorktree,
          projectKey: sharedAppKey,
          hosts: [{ serverId: "host-b", projectId: "prj_remote_wt" }],
        },
      ],
    });
    expect(afterHostB).toEqual([
      sharedAppKey,
      pHostB,
      pHostBWorktree,
      pHostA,
      pHostAWorktree,
      docsKey,
    ]);
  });

  it("takes the earlier saved position on merge-back and drops only own-host placement keys", () => {
    // After dragging pHostA above docs while split, mergeWithRemainder leaves sharedAppKey at the tail.
    const mergedAfterDrag = reconcileProjectOrder({
      currentOrder: [pHostA, docsKey, pHostAWorktree, sharedAppKey],
      projects: [
        {
          viewKey: sharedAppKey,
          projectKey: sharedAppKey,
          hosts: [{ serverId: "host-a", projectId: "prj_app" }],
        },
        {
          viewKey: docsKey,
          projectKey: docsKey,
          hosts: [{ serverId: "host-a", projectId: "prj_docs" }],
        },
      ],
    });

    expect(mergedAfterDrag).toEqual([sharedAppKey, docsKey, pHostAWorktree]);

    // Upgrading while already split with stale placement keys at the tail still restores sharedAppKey's slot.
    const mergedAfterUpgrade = reconcileProjectOrder({
      currentOrder: [sharedAppKey, docsKey, pHostA, pHostAWorktree],
      projects: [
        {
          viewKey: sharedAppKey,
          projectKey: sharedAppKey,
          hosts: [{ serverId: "host-a", projectId: "prj_app" }],
        },
        {
          viewKey: docsKey,
          projectKey: docsKey,
          hosts: [{ serverId: "host-a", projectId: "prj_docs" }],
        },
      ],
    });

    expect(mergedAfterUpgrade).toEqual([sharedAppKey, docsKey, pHostAWorktree]);
  });

  it("absorbs multiple own-host placements when both hosts merge back into one shared key", () => {
    const result = reconcileProjectOrder({
      currentOrder: [pHostA, docsKey, pHostB],
      projects: [
        {
          viewKey: sharedAppKey,
          projectKey: sharedAppKey,
          hosts: [
            { serverId: "host-a", projectId: "prj_app" },
            { serverId: "host-b", projectId: "prj_remote" },
          ],
        },
        {
          viewKey: docsKey,
          projectKey: docsKey,
          hosts: [{ serverId: "host-a", projectId: "prj_docs" }],
        },
      ],
    });

    expect(result).toEqual([sharedAppKey, docsKey]);
  });

  it("consolidates a merged host's shared key before anchoring another host's newly split clones", () => {
    // Even if host-a's clones sort before host-b's merged row, host-b's earlier placement position
    // wins first so host-a's newly split clones anchor behind the consolidated shared key.
    const result = reconcileProjectOrder({
      currentOrder: [pHostB, docsKey, sharedAppKey],
      projects: [
        {
          viewKey: pHostA,
          projectKey: sharedAppKey,
          hosts: [{ serverId: "host-a", projectId: "prj_app" }],
        },
        {
          viewKey: sharedAppKey,
          projectKey: sharedAppKey,
          hosts: [{ serverId: "host-b", projectId: "prj_remote" }],
        },
        {
          viewKey: pHostAWorktree,
          projectKey: sharedAppKey,
          hosts: [{ serverId: "host-a", projectId: "prj_wt" }],
        },
        {
          viewKey: docsKey,
          projectKey: docsKey,
          hosts: [{ serverId: "host-a", projectId: "prj_docs" }],
        },
      ],
    });

    expect(result).toEqual([sharedAppKey, pHostA, pHostAWorktree, docsKey]);
  });
});

describe("reconcileWorkspaceOrders", () => {
  const sharedAppKey = "remote:github.com/acme/app";
  const pHostA = createProjectViewKey({
    kind: "placement",
    serverId: "host-a",
    projectId: "prj_app",
  });

  it("computes effective orders and persisted updates without mutating caller arrays", () => {
    const sharedSaved = ["host-b:ws-r1", "host-a:ws-b", "host-a:ws-a"];
    const store: Record<string, string[]> = {
      [sharedAppKey]: sharedSaved,
    };

    const reconciled = reconcileWorkspaceOrders({
      projects: [
        {
          viewKey: sharedAppKey,
          projectKey: sharedAppKey,
          hosts: [{ serverId: "host-b", projectId: "prj_remote" }],
          workspaceKeys: ["host-b:ws-r1"],
        },
        {
          viewKey: pHostA,
          projectKey: sharedAppKey,
          hosts: [{ serverId: "host-a", projectId: "prj_app" }],
          workspaceKeys: ["host-a:ws-a", "host-a:ws-b", "host-a:ws-z"],
        },
      ],
      getWorkspaceOrder: (viewKey) => store[viewKey] ?? [],
    });

    // Unseen workspace ws-z is prepended consistently in both the render map and persisted update.
    expect(reconciled.orderByProjectViewKey.get(pHostA)).toEqual([
      "host-a:ws-z",
      "host-a:ws-b",
      "host-a:ws-a",
    ]);
    expect(reconciled.updates).toEqual([
      { projectViewKey: sharedAppKey, order: ["host-b:ws-r1"] },
      { projectViewKey: pHostA, order: ["host-a:ws-z", "host-a:ws-b", "host-a:ws-a"] },
    ]);
    // Caller's persisted arrays remain untouched until updates are explicitly applied.
    expect(store[sharedAppKey]).toEqual(["host-b:ws-r1", "host-a:ws-b", "host-a:ws-a"]);
    expect(sharedSaved).toEqual(["host-b:ws-r1", "host-a:ws-b", "host-a:ws-a"]);
  });

  it("does not clobber a pre-upgrade shared workspace order while a split row already has a saved order, and cleans the placement key on merge-back", () => {
    const store: Record<string, string[]> = {
      [sharedAppKey]: ["host-a:ws-2", "host-a:ws-1"],
      [pHostA]: ["host-a:ws-1", "host-a:ws-2"],
    };

    const whileSplit = reconcileWorkspaceOrders({
      projects: [
        {
          viewKey: pHostA,
          projectKey: sharedAppKey,
          hosts: [{ serverId: "host-a", projectId: "prj_app" }],
          workspaceKeys: ["host-a:ws-1", "host-a:ws-2"],
        },
      ],
      getWorkspaceOrder: (viewKey) => store[viewKey] ?? [],
    });
    expect(whileSplit.updates).toEqual([]);
    expect(store[sharedAppKey]).toEqual(["host-a:ws-2", "host-a:ws-1"]);

    const afterMergeBack = reconcileWorkspaceOrders({
      projects: [
        {
          viewKey: sharedAppKey,
          projectKey: sharedAppKey,
          hosts: [{ serverId: "host-a", projectId: "prj_app" }],
          workspaceKeys: ["host-a:ws-1", "host-a:ws-2"],
        },
      ],
      getWorkspaceOrder: (viewKey) => store[viewKey] ?? [],
    });
    expect(afterMergeBack.orderByProjectViewKey.get(sharedAppKey)).toEqual([
      "host-a:ws-2",
      "host-a:ws-1",
    ]);
    expect(afterMergeBack.updates).toEqual([{ projectViewKey: pHostA, order: [] }]);
  });
});
