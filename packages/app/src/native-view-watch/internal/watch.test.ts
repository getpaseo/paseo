import { describe, expect, it } from "vitest";
import type { NativeProps } from "./native-view-reasons";
import { watchNativeViews, type FabricUIManager, type ShortLivedNativeView } from "./watch";

interface FakeNode {
  viewName: string;
  props: NativeProps;
}

/** Stands in for React Native's manager: every create and clone is a new node with its own props. */
function fakeManager(): FabricUIManager & { completeRoot: () => string } {
  const clone = (node: object, changes: NativeProps | null): FakeNode => {
    const { viewName, props } = node as FakeNode;
    return { viewName, props: { ...props, ...changes } };
  };
  return {
    createNode: (_tag, viewName, _rootTag, props): FakeNode => ({ viewName, props: { ...props } }),
    cloneNodeWithNewProps: clone,
    cloneNodeWithNewChildren: (node) => clone(node, null),
    cloneNodeWithNewChildrenAndProps: clone,
    completeRoot: () => "completed",
  };
}

function setUp() {
  const reports: Omit<ShortLivedNativeView, "fiber">[] = [];
  const clock = { now: 1000 };
  const manager = watchNativeViews(
    fakeManager(),
    ({ tag, reasons, ageMs }) => reports.push({ tag, reasons, ageMs }),
    () => clock.now,
  );
  const create = (props: Record<string, unknown>, viewName = "RCTView") =>
    manager.createNode(7, viewName, 1, props, {});
  return { manager, reports, clock, create };
}

describe("watchNativeViews", () => {
  it("reports a view that hid itself until it was measured", () => {
    const { manager, reports, clock, create } = setUp();
    const hidden = create({ opacity: 0, flexDirection: "row" });
    clock.now += 40;
    manager.cloneNodeWithNewProps(hidden, { opacity: null });

    expect(reports).toEqual([{ tag: 7, reasons: ["opacity"], ageMs: 40 }]);
  });

  it("follows a view through commits that change only its children", () => {
    const { manager, reports, clock, create } = setUp();
    const clipped = create({ overflow: "hidden" });
    const withChildren = manager.cloneNodeWithNewChildren(clipped);
    clock.now += 10;
    manager.cloneNodeWithNewChildrenAndProps(withChildren, { overflow: null });

    expect(reports).toEqual([{ tag: 7, reasons: ["overflow"], ageMs: 10 }]);
  });

  it("accepts a view that keeps another reason to be native", () => {
    const { manager, reports, create } = setUp();
    manager.cloneNodeWithNewProps(create({ opacity: 0, collapsable: false }), { opacity: null });
    manager.cloneNodeWithNewProps(create({ testID: "loading" }), { testID: "empty" });

    expect(reports).toEqual([]);
  });

  it("accepts a view that starts without a reason, whatever it does later", () => {
    const { manager, reports, create } = setUp();
    const native = manager.cloneNodeWithNewProps(create({ opacity: 1 }), { opacity: 0 });
    manager.cloneNodeWithNewProps(native, { opacity: 1 });

    expect(reports).toEqual([]);
  });

  it("accepts a view that was created long ago", () => {
    const { manager, reports, clock, create } = setUp();
    const view = create({ backgroundColor: 0xff112233 });
    clock.now += 5000;
    manager.cloneNodeWithNewProps(view, { backgroundColor: 0 });

    expect(reports).toEqual([]);
  });

  it("ignores components that are always native", () => {
    const { manager, reports, create } = setUp();
    manager.cloneNodeWithNewProps(create({ opacity: 0 }, "RCTScrollView"), { opacity: null });

    expect(reports).toEqual([]);
  });

  it("hands every call on to the manager as the renderer made it", () => {
    const { manager, create } = setUp();
    const created = create({ opacity: 0, nativeID: "row" });
    expect(created).toEqual({ viewName: "RCTView", props: { opacity: 0, nativeID: "row" } });

    const moved = manager.cloneNodeWithNewProps(created, { opacity: 0.5 });
    expect(moved).toEqual({ viewName: "RCTView", props: { opacity: 0.5, nativeID: "row" } });
    expect(manager.cloneNodeWithNewChildren(moved)).toEqual(moved);
    expect(manager.cloneNodeWithNewChildrenAndProps(moved, { opacity: 1 })).toEqual({
      viewName: "RCTView",
      props: { opacity: 1, nativeID: "row" },
    });
  });

  it("leaves the rest of the manager alone", () => {
    expect(setUp().manager.completeRoot()).toBe("completed");
  });
});
