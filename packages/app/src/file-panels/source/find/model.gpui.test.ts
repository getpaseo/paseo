import { describe, expect, it } from "vitest";
import { GpuiFileFindModel, type NativeFindTarget } from "./model.gpui";

function createTarget() {
  const calls: unknown[][] = [];
  const target: NativeFindTarget = {
    search: (query, step) => calls.push(["search", query, step]),
    replace: (replacement, all) => calls.push(["replace", replacement, all]),
    clearSearch: () => calls.push(["clearSearch"]),
    focus: () => calls.push(["focus"]),
    setFindWidgetSize: (width, height) => calls.push(["setFindWidgetSize", width, height]),
  };
  return { target, calls };
}

describe("GpuiFileFindModel", () => {
  it("starts closed and editable at the top placement", () => {
    const model = new GpuiFileFindModel();
    expect(model.getSnapshot()).toEqual({
      open: false,
      placement: "top",
      query: "",
      replacement: "",
      current: 0,
      total: 0,
      limited: false,
      readOnly: false,
    });
  });

  it("drives search, navigation, replacement, widget sizing, and close focus return", () => {
    const { target, calls } = createTarget();
    const model = new GpuiFileFindModel();
    model.attach(target);

    model.open();
    expect(model.getSnapshot().open).toBe(true);
    expect(calls).toEqual([]);

    model.setSearch("alpha");
    expect(model.getSnapshot().query).toBe("alpha");
    expect(calls).toEqual([["search", "alpha", "current"]]);

    model.next();
    model.previous();
    model.setReplacement("gamma");
    model.replace();
    model.replaceAll();
    model.setWidgetSize(340, 64);

    expect(calls).toEqual([
      ["search", "alpha", "current"],
      ["search", "alpha", "next"],
      ["search", "alpha", "previous"],
      ["replace", "gamma", false],
      ["replace", "gamma", true],
      ["setFindWidgetSize", 340, 64],
    ]);

    model.close();
    expect(model.getSnapshot()).toMatchObject({
      open: false,
      placement: "top",
      query: "alpha",
      replacement: "gamma",
      current: 0,
      total: 0,
    });
    expect(calls.slice(-2)).toEqual([["clearSearch"], ["focus"]]);

    // Reopening with a non-empty previous query re-runs search immediately.
    calls.length = 0;
    model.open();
    expect(model.getSnapshot().open).toBe(true);
    expect(calls).toEqual([["search", "alpha", "current"]]);
  });

  it("ignores stale or closed search results and flips placement on top-right obstruction", () => {
    const { target, calls } = createTarget();
    const model = new GpuiFileFindModel();
    model.attach(target);

    // Late result matching the retained query after close is ignored.
    model.open();
    model.setSearch("alpha");
    model.close();
    expect(model.getSnapshot()).toMatchObject({ open: false, query: "alpha" });
    model.receiveResult({ query: "alpha", index: 0, count: 2, matchCoversTopRight: true });
    expect(model.getSnapshot()).toMatchObject({
      open: false,
      query: "alpha",
      current: 0,
      total: 0,
      placement: "top",
    });

    model.open();
    model.setSearch("alpha");

    // Stale query result is ignored.
    model.receiveResult({ query: "alp", index: 0, count: 5, matchCoversTopRight: true });
    expect(model.getSnapshot()).toMatchObject({ current: 0, total: 0, placement: "top" });

    // Matching query converts 0-based index to 1-based current and flips placement.
    model.receiveResult({ query: "alpha", index: 1, count: 3, matchCoversTopRight: true });
    expect(model.getSnapshot()).toMatchObject({ current: 2, total: 3, placement: "bottom" });

    // Non-obstructing match restores top placement; index -1 maps to 0.
    model.receiveResult({ query: "alpha", index: -1, count: 0, matchCoversTopRight: false });
    expect(model.getSnapshot()).toMatchObject({ current: 0, total: 0, placement: "top" });

    // Clearing the query resets state immediately and clears native search.
    model.receiveResult({ query: "alpha", index: 0, count: 2, matchCoversTopRight: true });
    calls.length = 0;
    model.setSearch("");
    expect(model.getSnapshot()).toMatchObject({
      query: "",
      current: 0,
      total: 0,
      placement: "top",
    });
    expect(calls).toEqual([["clearSearch"]]);
  });

  it("no-ops navigation and replacement when query is empty or detached", () => {
    const { target, calls } = createTarget();
    const model = new GpuiFileFindModel();
    model.attach(target);
    model.open();

    model.next();
    model.previous();
    model.replace();
    model.replaceAll();
    expect(calls).toEqual([]);

    model.setSearch("alpha");
    model.attach(null);
    calls.length = 0;
    model.next();
    model.replace();
    model.close();
    expect(calls).toEqual([]);
  });
});
