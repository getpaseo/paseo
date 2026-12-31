import { describe, expect, expectTypeOf, it } from "vitest";
import type { useWorkspaceTabsScroll as UseWorkspaceTabsScrollContract } from "@/screens/workspace/workspace-tabs-scroll";
import * as gpuiScroll from "@/screens/workspace/workspace-tabs-scroll.gpui";
import * as nativeScroll from "@/screens/workspace/workspace-tabs-scroll.native";
import * as webScroll from "@/screens/workspace/workspace-tabs-scroll.web";

function createRecorder(options: { attached?: boolean } = {}) {
  let attached = options.attached ?? true;
  const calls: number[] = [];
  const controller = gpuiScroll.createWorkspaceTabsScrollController((x) => {
    if (!attached) {
      return false;
    }
    calls.push(x);
    return true;
  });
  return {
    controller,
    calls,
    attach() {
      attached = true;
    },
  };
}

describe("createWorkspaceTabsScrollController (GPUI)", () => {
  it("conforms to the shared platform hook signature", () => {
    expectTypeOf(gpuiScroll.useWorkspaceTabsScroll).toEqualTypeOf<
      typeof UseWorkspaceTabsScrollContract
    >();
    expectTypeOf(webScroll.useWorkspaceTabsScroll).toEqualTypeOf<
      typeof UseWorkspaceTabsScrollContract
    >();
    expectTypeOf(nativeScroll.useWorkspaceTabsScroll).toEqualTypeOf<
      typeof UseWorkspaceTabsScrollContract
    >();
  });

  it("scrolls a newly opened tab on the right into view once its layout and viewport are measured", () => {
    const { controller, calls } = createRecorder();
    controller.sync({ enabled: true, activeTabKey: "tab-5", itemKeys: ["tab-5"] });

    controller.setViewport({ x: 0, width: 400 });
    expect(calls).toEqual([]);

    controller.setItemBounds("tab-5", { x: 620, width: 120 });
    expect(calls).toEqual([340]);
  });

  it("scrolls when switching to an off-screen tab on either side and skips already visible tabs", () => {
    const { controller, calls } = createRecorder();
    const itemKeys = ["tab-1", "tab-2", "tab-3", "tab-4"];
    controller.sync({ enabled: true, activeTabKey: "tab-1", itemKeys });
    controller.setViewport({ x: 0, width: 300 });
    controller.setItemBounds("tab-1", { x: 6, width: 120 });
    controller.setItemBounds("tab-2", { x: 130, width: 120 });
    controller.setItemBounds("tab-4", { x: 380, width: 120 });
    expect(calls).toEqual([]);

    controller.sync({ enabled: true, activeTabKey: "tab-4", itemKeys });
    expect(calls).toEqual([200]);

    controller.setViewport({ x: 200, width: 300 });
    controller.setItemBounds("tab-3", { x: 254, width: 120 });
    controller.sync({ enabled: true, activeTabKey: "tab-3", itemKeys });
    expect(calls).toEqual([200]);

    controller.sync({ enabled: true, activeTabKey: "tab-1", itemKeys });
    expect(calls).toEqual([200, 6]);
  });

  it("keeps observed viewport separate from a pending scroll target and retries after interruption", () => {
    const { controller, calls } = createRecorder();
    const itemKeys = ["tab-1", "tab-4"];
    controller.sync({ enabled: true, activeTabKey: "tab-4", itemKeys });
    controller.setViewport({ x: 0, width: 300 });
    controller.setItemBounds("tab-4", { x: 380, width: 120 });
    expect(calls).toEqual([200]);

    // Mid-animation update at x=80 does not restart the same pending target.
    controller.setViewport({ x: 80, width: 300 });
    expect(calls).toEqual([200]);

    // Clear history so the retry assertion proves a fresh scroll request is issued.
    calls.length = 0;
    controller.setViewport({ x: 0, width: 300 });
    controller.sync({ enabled: true, activeTabKey: "tab-1", itemKeys });
    controller.sync({ enabled: true, activeTabKey: "tab-4", itemKeys });
    expect(calls).toEqual([200]);
  });

  it("scrolls the active tab back into view when the viewport shrinks or re-enters overflow", () => {
    const { controller, calls } = createRecorder();
    controller.sync({ enabled: true, activeTabKey: "tab-3", itemKeys: ["tab-3"] });
    controller.setViewport({ x: 0, width: 500 });
    controller.setItemBounds("tab-3", { x: 300, width: 120 });
    expect(calls).toEqual([]);

    controller.setViewport({ x: 0, width: 320 });
    expect(calls).toEqual([100]);

    calls.length = 0;
    controller.sync({ enabled: false, activeTabKey: "tab-3", itemKeys: ["tab-3"] });
    expect(calls).toEqual([]);

    controller.sync({ enabled: true, activeTabKey: "tab-3", itemKeys: ["tab-3"] });
    controller.setViewport({ x: 0, width: 320 });
    expect(calls).toEqual([100]);
  });

  it("does not scroll while disabled even when the scroller and bounds are attached", () => {
    const { controller, calls } = createRecorder();
    controller.sync({ enabled: false, activeTabKey: "tab-2", itemKeys: ["tab-2"] });
    controller.setViewport({ x: 0, width: 200 });
    controller.setItemBounds("tab-2", { x: 300, width: 120 });
    expect(calls).toEqual([]);
  });

  it("scrolls on the next item layout after the scroller attaches", () => {
    const { controller, calls, attach } = createRecorder({ attached: false });
    controller.sync({ enabled: true, activeTabKey: "tab-2", itemKeys: ["tab-2"] });
    controller.setViewport({ x: 0, width: 200 });
    controller.setItemBounds("tab-2", { x: 300, width: 120 });
    expect(calls).toEqual([]);

    attach();
    controller.setItemBounds("tab-2", { x: 300, width: 120 });
    expect(calls).toEqual([220]);
  });

  it("prunes cached bounds when a tab leaves the list", () => {
    const { controller, calls } = createRecorder();
    controller.sync({ enabled: true, activeTabKey: "tab-1", itemKeys: ["tab-1", "tab-2"] });
    controller.setViewport({ x: 0, width: 200 });
    controller.setItemBounds("tab-1", { x: 6, width: 120 });
    controller.setItemBounds("tab-2", { x: 300, width: 120 });

    controller.sync({ enabled: true, activeTabKey: "tab-1", itemKeys: ["tab-1"] });
    calls.length = 0;
    controller.sync({ enabled: true, activeTabKey: "tab-2", itemKeys: ["tab-1", "tab-2"] });
    expect(calls).toEqual([]);

    controller.setItemBounds("tab-2", { x: 130, width: 120 });
    expect(calls).toEqual([50]);
  });
});
