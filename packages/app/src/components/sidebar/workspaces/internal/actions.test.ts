import { beforeEach, describe, expect, it } from "vitest";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import { useSidebarOrderStore } from "@/stores/sidebar-order-store";
import { reconcileWorkspaceOrders } from "@/utils/sidebar-reorder";
import { persistRowReorder, persistSectionReorder, toggleSidebarFold } from "./actions";

describe("sidebar workspaces actions", () => {
  beforeEach(() => {
    useSidebarOrderStore.setState({
      projectOrder: [],
      workspaceOrderByProject: {},
      pinnedWorkspaceOrder: [],
    });
    useSidebarCollapsedSectionsStore.setState({
      collapsedPinned: false,
      collapsedWorkspaces: false,
      collapsedProjectKeys: new Set(),
      collapsedWorkspaceGroupKeys: new Set(),
    });
  });

  it("persists pin reorders while preserving hidden remainders and skipping no-op drops", () => {
    useSidebarOrderStore.setState({
      pinnedWorkspaceOrder: ["s1:a", "s1:hidden", "s1:b", "s1:c"],
    });

    // Dropping visible pins in the same relative order must not write.
    const untouched = useSidebarOrderStore.getState().pinnedWorkspaceOrder;
    expect(persistRowReorder({ kind: "pins" }, ["s1:a", "s1:b"])).toBe(false);
    expect(useSidebarOrderStore.getState().pinnedWorkspaceOrder).toBe(untouched);

    // Reordering visible pins preserves the hidden remainder after the visible prefix.
    expect(persistRowReorder({ kind: "pins" }, ["s1:b", "s1:a"])).toBe(true);
    expect(useSidebarOrderStore.getState().pinnedWorkspaceOrder).toEqual([
      "s1:b",
      "s1:a",
      "s1:hidden",
      "s1:c",
    ]);
  });

  it("persists manual workspace reorders per project viewKey while preserving hidden remainders", () => {
    useSidebarOrderStore.setState({
      workspaceOrderByProject: {
        "proj:alpha": ["s1:w1", "s1:hidden", "s1:w2", "s1:w3"],
        "proj:beta": ["s1:b1", "s1:b2"],
      },
    });

    const untouched = useSidebarOrderStore.getState().workspaceOrderByProject["proj:alpha"];
    expect(
      persistRowReorder({ kind: "workspaces", viewKey: "proj:alpha" }, ["s1:w1", "s1:w2"]),
    ).toBe(false);
    expect(useSidebarOrderStore.getState().workspaceOrderByProject["proj:alpha"]).toBe(untouched);

    expect(
      persistRowReorder({ kind: "workspaces", viewKey: "proj:alpha" }, ["s1:w2", "s1:w1"]),
    ).toBe(true);
    expect(useSidebarOrderStore.getState().workspaceOrderByProject["proj:alpha"]).toEqual([
      "s1:w2",
      "s1:w1",
      "s1:hidden",
      "s1:w3",
    ]);
    // Sibling project order is untouched.
    expect(useSidebarOrderStore.getState().workspaceOrderByProject["proj:beta"]).toEqual([
      "s1:b1",
      "s1:b2",
    ]);
  });

  it("retires stale copies of reordered workspace keys from other project buckets so drags survive merge-back", () => {
    const sharedKey = "remote:github.com/acme/app";
    const placementKey = JSON.stringify(["host-a", "prj_app"]);
    useSidebarOrderStore.setState({
      workspaceOrderByProject: {
        [sharedKey]: ["host-b:ws-r1", "host-a:ws-3", "host-a:ws-2", "host-a:ws-1"],
        [placementKey]: ["host-a:ws-1", "host-a:ws-2", "host-a:ws-3"],
      },
    });

    // Dragging while split retires host-a's older copies from the shared bucket while keeping host-b's.
    expect(
      persistRowReorder({ kind: "workspaces", viewKey: placementKey }, [
        "host-a:ws-2",
        "host-a:ws-1",
        "host-a:ws-3",
      ]),
    ).toBe(true);

    expect(useSidebarOrderStore.getState().workspaceOrderByProject[placementKey]).toEqual([
      "host-a:ws-2",
      "host-a:ws-1",
      "host-a:ws-3",
    ]);
    expect(useSidebarOrderStore.getState().workspaceOrderByProject[sharedKey]).toEqual([
      "host-b:ws-r1",
    ]);

    // Removing the extra clone merges host-a back into sharedKey with the latest dragged order.
    const merged = reconcileWorkspaceOrders({
      projects: [
        {
          viewKey: sharedKey,
          projectKey: sharedKey,
          hosts: [
            { serverId: "host-a", projectId: "prj_app" },
            { serverId: "host-b", projectId: "prj_remote" },
          ],
          workspaceKeys: ["host-a:ws-1", "host-a:ws-2", "host-a:ws-3", "host-b:ws-r1"],
        },
      ],
      getWorkspaceOrder: useSidebarOrderStore.getState().getWorkspaceOrder,
    });
    expect(merged.orderByProjectViewKey.get(sharedKey)).toEqual([
      "host-b:ws-r1",
      "host-a:ws-2",
      "host-a:ws-1",
      "host-a:ws-3",
    ]);
  });

  it("does not clear a split host's saved order when dragging another host's workspaces in the shared row", () => {
    const sharedKey = "remote:github.com/acme/app";
    const hostAPlacementKey = JSON.stringify(["host-a", "prj_app"]);
    useSidebarOrderStore.setState({
      workspaceOrderByProject: {
        [sharedKey]: ["host-b:ws-1", "host-b:ws-2", "host-a:ws-2", "host-a:ws-1"],
        [hostAPlacementKey]: ["host-a:ws-1", "host-a:ws-2"],
      },
    });

    // Drag host-b's visible workspaces in the shared row; host-a's hidden remainder in sharedKey
    // must not clear host-a's separate split placement order.
    expect(
      persistRowReorder({ kind: "workspaces", viewKey: sharedKey }, ["host-b:ws-2", "host-b:ws-1"]),
    ).toBe(true);

    expect(useSidebarOrderStore.getState().workspaceOrderByProject[sharedKey]).toEqual([
      "host-b:ws-2",
      "host-b:ws-1",
      "host-a:ws-2",
      "host-a:ws-1",
    ]);
    expect(useSidebarOrderStore.getState().workspaceOrderByProject[hostAPlacementKey]).toEqual([
      "host-a:ws-1",
      "host-a:ws-2",
    ]);
  });

  it("persists project section reorders while preserving hidden projects and skipping no-op drops", () => {
    useSidebarOrderStore.setState({
      projectOrder: ["proj:a", "proj:filtered", "proj:b", "proj:c"],
    });

    const untouched = useSidebarOrderStore.getState().projectOrder;
    expect(persistSectionReorder({ kind: "projects" }, ["proj:a", "proj:b"])).toBe(false);
    expect(useSidebarOrderStore.getState().projectOrder).toBe(untouched);

    expect(persistSectionReorder({ kind: "projects" }, ["proj:b", "proj:a"])).toBe(true);
    expect(useSidebarOrderStore.getState().projectOrder).toEqual([
      "proj:b",
      "proj:a",
      "proj:filtered",
      "proj:c",
    ]);
  });

  it("toggles each fold kind against sidebar-collapsed-sections-store", () => {
    toggleSidebarFold({ kind: "pinned" });
    toggleSidebarFold({ kind: "workspaces" });
    toggleSidebarFold({ kind: "project", viewKey: "proj:alpha" });
    toggleSidebarFold({ kind: "group", key: "running" });

    const state = useSidebarCollapsedSectionsStore.getState();
    expect(state.collapsedPinned).toBe(true);
    expect(state.collapsedWorkspaces).toBe(true);
    expect(state.collapsedProjectKeys.has("proj:alpha")).toBe(true);
    expect(state.collapsedWorkspaceGroupKeys.has("running")).toBe(true);
  });
});
