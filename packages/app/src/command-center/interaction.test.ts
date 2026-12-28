import { describe, expect, it } from "vitest";
import { createCommandCenterInteraction } from "./interaction";
import {
  projectCommandCenterRows,
  type CommandCenterFileResult,
  type CommandCenterResult,
} from "./results";

function results(ids = ["a", "b", "c", "d"]) {
  return projectCommandCenterRows(
    [
      {
        id: "files",
        band: 0,
        rank: 0,
        title: "Files",
        results: ids.map<CommandCenterFileResult>((id) => ({
          id,
          kind: "file",
          filePath: id,
          title: id,
          subtitle: "",
          run() {},
        })),
      },
    ],
    { singleLineRow: 40, twoLineRow: 60, threeLineRow: 80, sectionTitle: 20, sectionDivider: 10 },
  );
}

function setup(
  options: {
    scopeKey?: string;
    deferSelectionWhileLoading?: boolean;
    followWhileLoading?: boolean;
    measured?: boolean;
  } = {},
) {
  const offsets: number[] = [];
  const confirmed: string[] = [];
  const onConfirm = (result: CommandCenterResult) => confirmed.push(result.id);
  const model = createCommandCenterInteraction((offset) => offsets.push(offset));
  const publish = (
    ids = ["a", "b", "c", "d"],
    loading = false,
    publishOptions: { followWhileLoading?: boolean } = {},
  ) =>
    model.update({
      open: true,
      scopeKey: options.scopeKey ?? "tab:all",
      deferSelectionWhileLoading: options.deferSelectionWhileLoading ?? false,
      followWhileLoading: publishOptions.followWhileLoading ?? options.followWhileLoading ?? false,
      query: model.getSnapshot().query,
      projection: results(ids),
      loading,
      onConfirm,
    });
  publish();
  if (options.measured !== false) model.layout(80);
  return { model, offsets, confirmed, onConfirm, publish };
}

describe("Command Center interaction", () => {
  it("keeps manual scrolling through result refresh, removal, and resizing", () => {
    const { model, offsets, publish } = setup();
    model.beginManualScroll();
    model.scrolled(100);
    publish();
    publish(["b", "c", "d"]);
    model.layout(60);
    expect(model.getSnapshot().activeId).toBe("b");
    expect(offsets).toEqual([]);
  });

  it("follows the first result during initial primary hydration, then locks", () => {
    const { model, publish } = setup();
    model.setQuery("");
    // Recent workspaces lead All and arrive after the actions below them during initial hydration.
    publish(["new-workspace", "settings"], true, { followWhileLoading: true });
    expect(model.getSnapshot().activeId).toBe("new-workspace");
    publish(["recent", "new-workspace", "settings"], false, { followWhileLoading: false });
    expect(model.getSnapshot().activeId).toBe("recent");
    // Later live updates cannot yank the locked selection.
    publish(["newer-recent", "recent", "new-workspace", "settings"], false);
    expect(model.getSnapshot().activeId).toBe("recent");
  });

  it("locks selection onto the first visible match for a typed query even while secondary async sources load", () => {
    const { model, publish } = setup();
    model.setQuery("invoice");
    // Synchronous workspace match renders immediately while archived history is still debouncing.
    publish(["workspace-1", "workspace-2"], true, { followWhileLoading: false });
    expect(model.getSnapshot().activeId).toBe("workspace-1");
    // Background workspace update or late archived arrival cannot yank activeId before Enter.
    publish(["workspace-2", "workspace-1", "archived-1"], false, { followWhileLoading: false });
    expect(model.getSnapshot().activeId).toBe("workspace-1");
  });

  it("auto-selects a late async match when no synchronous row matched the query", () => {
    const { model, confirmed, onConfirm, publish } = setup();
    model.setQuery("archived-only");
    publish([], true, { followWhileLoading: false });
    expect(model.getSnapshot().activeId).toBeNull();
    // Pressing Enter while 0 near-band matches exist and remote search is pending is a safe no-op.
    expect(model.confirm(onConfirm)).toBe(false);
    expect(confirmed).toEqual([]);
    publish(["archived-1", "archived-2"], false, { followWhileLoading: false });
    expect(model.getSnapshot().activeId).toBe("archived-1");
    publish(["archived-0", "archived-1", "archived-2"], false, { followWhileLoading: false });
    expect(model.getSnapshot().activeId).toBe("archived-1");
    expect(model.confirm(onConfirm)).toBe(true);
    expect(confirmed).toEqual(["archived-1"]);
  });

  it("keeps the selected row when settled results reorder", () => {
    const { model, publish } = setup();
    expect(model.getSnapshot().activeId).toBe("a");
    // Another workspace's agent changed status, so it moves to the top of Recent workspaces.
    publish(["b", "a", "c", "d"]);
    expect(model.getSnapshot().activeId).toBe("a");
  });

  it("keeps the user's pick while primary results are still loading", () => {
    const { model, publish } = setup();
    model.setQuery("q");
    publish(["a", "b"], true, { followWhileLoading: true });
    model.move("next");
    publish(["z", "a", "b"], true, { followWhileLoading: true });
    expect(model.getSnapshot().activeId).toBe("b");
  });

  it("reveals only clipped keyboard selections and wraps around", () => {
    const { model, offsets } = setup();
    expect(model.move("next")).toBe(true);
    expect(offsets).toEqual([20]);
    model.scrolled(20); // The programmatic scroll callback is only a measurement.
    model.move("next");
    expect(offsets).toEqual([20, 60]);
    model.move("previous");
    expect(offsets).toEqual([20, 60]);
    model.move("previous");
    expect(offsets).toEqual([20, 60, 20]);
    model.move("previous");
    expect(model.getSnapshot().activeId).toBe("d");
    expect(offsets).toEqual([20, 60, 20, 100]);
  });

  it("keyboard navigation takes control again after manual scrolling", () => {
    const { model, offsets } = setup();
    model.beginManualScroll();
    model.scrolled(100);
    model.move("next");
    expect(model.getSnapshot().activeId).toBe("b");
    expect(offsets).toEqual([60]);
  });

  it("a new query reveals even when the active ID stays the same", () => {
    const { model, offsets, publish } = setup();
    model.scrolled(100);
    model.setQuery("a");
    expect(offsets).toEqual([]);
    publish(["a", "b"]);
    expect(model.getSnapshot()).toEqual({
      query: "a",
      projectedQuery: "a",
      activeId: "a",
      pointerHoverEnabled: false,
    });
    expect(offsets).toEqual([20]);
    model.scrolled(100);
    publish(["a", "b"]);
    expect(offsets).toEqual([20]);
  });

  it("an arrow command reveals a single result even when its ID cannot change", () => {
    const { model, offsets, publish } = setup();
    publish(["a"]);
    model.scrolled(30);
    model.move("next");
    expect(offsets).toEqual([20]);
  });

  it("defers reveals until layout exists and consumes them only once", () => {
    const { model, offsets, publish } = setup({ measured: false });
    model.move("previous");
    expect(offsets).toEqual([]);
    model.layout(80);
    expect(offsets).toEqual([100]);
    model.scrolled(0);
    publish();
    model.layout(60);
    expect(offsets).toEqual([100]);
  });

  it("manual interaction cancels an unmeasured request", () => {
    const { model, offsets } = setup({ measured: false });
    model.move("previous");
    model.beginManualScroll();
    model.layout(80);
    expect(offsets).toEqual([]);
  });

  it("waits for scoped search results instead of revealing the previous query's rows", () => {
    const { model, offsets, publish } = setup({
      scopeKey: "sublist:files",
      deferSelectionWhileLoading: true,
    });
    model.scrolled(100);
    model.setQuery("new");
    publish(["a", "b"], true);
    expect(offsets).toEqual([]);
    expect(model.getSnapshot().activeId).toBeNull();
    publish(["b", "a"]);
    expect(model.getSnapshot().activeId).toBe("b");
    expect(offsets).toEqual([20]);
  });

  it("queues Enter while a deferred async search is loading and confirms when it settles", () => {
    const { model, confirmed, onConfirm, publish } = setup({
      scopeKey: "sublist:files",
      deferSelectionWhileLoading: true,
    });
    model.setQuery("sublist");
    publish(["stale-a", "stale-b"], true);
    expect(model.confirm(onConfirm)).toBe(true);
    expect(confirmed).toEqual([]);
    publish(["sublist.ts", "sublist.test.ts"], false);
    expect(confirmed).toEqual(["sublist.ts"]);
  });

  it("cancels a queued Enter when the user edits the query or cancels before results settle", () => {
    const { model, confirmed, onConfirm, publish } = setup({
      scopeKey: "sublist:files",
      deferSelectionWhileLoading: true,
    });
    model.setQuery("sub");
    publish(["stale-a"], true);
    expect(model.confirm(onConfirm)).toBe(true);
    // Typing another character cancels the queued Enter from the previous query.
    model.setQuery("sublist");
    publish(["sublist.ts"], false);
    expect(confirmed).toEqual([]);

    // Explicit cancelConfirm (Escape/Backspace) also drops a queued Enter.
    model.setQuery("sec");
    publish(["sublist.ts"], true);
    expect(model.confirm(onConfirm)).toBe(true);
    model.cancelConfirm();
    publish(["sections.ts"], false);
    expect(confirmed).toEqual([]);
  });

  it("cancels a queued Enter when ArrowDown or ArrowUp is pressed while still loading", () => {
    const { model, confirmed, onConfirm, publish } = setup({
      scopeKey: "sublist:files",
      deferSelectionWhileLoading: true,
    });
    model.setQuery("report");
    publish(["stale.md"], true);
    expect(model.confirm(onConfirm)).toBe(true);
    expect(model.move("next")).toBe(true);
    publish(["report.md", "report-2.md"], false);
    expect(confirmed).toEqual([]);
    expect(model.getSnapshot().activeId).toBe("report.md");
  });

  it("gates pointer hover on actual pointer motion and resets on keyboard or query changes", () => {
    const { model, publish } = setup();
    expect(model.getSnapshot().pointerHoverEnabled).toBe(false);
    model.pointerMoved();
    expect(model.getSnapshot().pointerHoverEnabled).toBe(true);
    model.move("next");
    expect(model.getSnapshot().pointerHoverEnabled).toBe(false);
    model.pointerMoved();
    expect(model.getSnapshot().pointerHoverEnabled).toBe(true);
    model.setQuery("a");
    expect(model.getSnapshot().pointerHoverEnabled).toBe(false);
    publish(["a"]);
    model.pointerMoved();
    expect(model.getSnapshot().pointerHoverEnabled).toBe(true);
    model.update({
      open: true,
      scopeKey: "tab:actions",
      deferSelectionWhileLoading: false,
      query: "a",
      projection: results(["a"]),
      loading: false,
    });
    expect(model.getSnapshot().pointerHoverEnabled).toBe(false);
  });

  it("manual interaction cancels a reveal awaiting search results", () => {
    const { model, offsets, publish } = setup({
      scopeKey: "sublist:files",
      deferSelectionWhileLoading: true,
    });
    model.setQuery("new");
    publish([], true);
    model.beginManualScroll();
    model.scrolled(100);
    publish(["new"]);
    expect(model.getSnapshot().activeId).toBe("new");
    expect(offsets).toEqual([]);
  });

  it("empty searches complete without granting future passive results permission to scroll", () => {
    const { model, offsets, publish } = setup();
    model.setQuery("missing");
    publish([]);
    expect(model.move("next")).toBe(false);
    expect(model.getSnapshot().activeId).toBeNull();
    model.scrolled(100);
    publish(["late"]);
    expect(offsets).toEqual([]);
  });

  it("scope changes select the first result and return the list to the top", () => {
    const { model, offsets } = setup();
    model.move("next");
    model.move("next");
    model.move("next");
    model.scrolled(100);
    model.update({
      open: true,
      scopeKey: "sublist:files",
      deferSelectionWhileLoading: true,
      query: "",
      projection: results(),
      loading: false,
    });
    expect(model.getSnapshot().activeId).toBe("a");
    expect(offsets.at(-1)).toBe(0);
  });

  it("tab changes keep the query", () => {
    const { model, publish } = setup();
    model.setQuery("b");
    publish(["b"]);
    model.update({
      open: true,
      scopeKey: "tab:workspaces",
      deferSelectionWhileLoading: false,
      query: "b",
      projection: results(["b"]),
      loading: false,
    });
    expect(model.getSnapshot()).toEqual({
      query: "b",
      projectedQuery: "b",
      activeId: "b",
      pointerHoverEnabled: false,
    });
  });

  it("close discards the old query, metrics, and deferred reveal", () => {
    const { model, offsets, publish } = setup({ measured: false });
    model.setQuery("old");
    publish();
    model.move("previous");
    model.update({
      open: false,
      scopeKey: "tab:all",
      deferSelectionWhileLoading: false,
      query: "old",
      projection: results(),
      loading: false,
    });
    model.layout(80);
    expect(model.getSnapshot()).toEqual({
      query: "",
      projectedQuery: "",
      activeId: null,
      pointerHoverEnabled: false,
    });
    expect(offsets).toEqual([]);
    publish();
    expect(model.getSnapshot().activeId).toBe("a");
    expect(offsets).toEqual([]);
  });

  it("queues Enter pressed while a deferred query projection has not committed yet", () => {
    const { model, confirmed, onConfirm, publish } = setup();
    model.setQuery("sched");
    // Enter fires before useDeferredValue commits the projection (and while archived search is pending).
    expect(model.confirm(onConfirm)).toBe(true);
    expect(confirmed).toEqual([]);
    publish(["action:schedules", "workspace:1"], true, { followWhileLoading: false });
    expect(confirmed).toEqual(["action:schedules"]);
  });

  it("queues arrow movement and Enter during a deferred query update without losing either", () => {
    const { model, confirmed, onConfirm, publish } = setup();
    model.setQuery("item");
    expect(model.move("next")).toBe(true);
    expect(model.confirm(onConfirm)).toBe(true);
    expect(confirmed).toEqual([]);
    publish(["first", "second"]);
    expect(model.getSnapshot().activeId).toBe("second");
    expect(confirmed).toEqual(["second"]);
  });

  it("clears a queued Enter safely when the deferred projection lands with zero near-band hits", () => {
    const { model, confirmed, onConfirm, publish } = setup();
    model.setQuery("archived-only");
    expect(model.confirm(onConfirm)).toBe(true);
    // Projection lands with 0 near-band hits while remote search is still pending: clear confirm.
    publish([], true, { followWhileLoading: false });
    expect(confirmed).toEqual([]);
    // Late archived hit must not trigger the cleared Enter.
    publish(["archived-1"], false, { followWhileLoading: false });
    expect(confirmed).toEqual([]);
  });

  it("restores the active selection and confirms immediately when query reverts before deferred commit", () => {
    const { model, confirmed, onConfirm, publish } = setup();
    model.setQuery("a");
    publish(["alpha-1", "alpha-2"]);
    expect(model.getSnapshot().activeId).toBe("alpha-1");

    // Type "b" then Backspace before React commits any deferred projection for "ab".
    model.setQuery("ab");
    model.setQuery("a");

    expect(model.getSnapshot().activeId).toBe("alpha-1");
    expect(model.move("next")).toBe(true);
    expect(model.getSnapshot().activeId).toBe("alpha-2");
    expect(model.confirm(onConfirm)).toBe(true);
    expect(confirmed).toEqual(["alpha-2"]);
  });

  it("preserves activeId and projectedQuery across setQuery until the deferred projection settles while queueing actions", () => {
    const { model, confirmed, onConfirm, publish } = setup();
    model.setQuery("a");
    publish(["epsilon", "alpha"]);
    expect(model.getSnapshot()).toEqual({
      query: "a",
      projectedQuery: "a",
      activeId: "epsilon",
      pointerHoverEnabled: false,
    });

    // Urgent keystroke commits before useDeferredValue updates the list: active row and
    // projectedQuery must stay painted on the still-mounted rows (no unselected flash frame).
    model.setQuery("al");
    expect(model.getSnapshot()).toEqual({
      query: "al",
      projectedQuery: "a",
      activeId: "epsilon",
      pointerHoverEnabled: false,
    });

    // Projection is still stale, so ArrowDown and Enter must queue instead of acting on "epsilon".
    expect(model.move("next")).toBe(true);
    expect(model.confirm(onConfirm)).toBe(true);
    expect(model.getSnapshot().activeId).toBe("epsilon");
    expect(confirmed).toEqual([]);

    // Stale update carrying the previous deferredQuery must not settle or clear the active row.
    model.update({
      open: true,
      scopeKey: "tab:all",
      deferSelectionWhileLoading: false,
      query: "a",
      projection: results(["epsilon", "alpha"]),
      loading: false,
      onConfirm,
    });
    expect(model.getSnapshot()).toEqual({
      query: "al",
      projectedQuery: "a",
      activeId: "epsilon",
      pointerHoverEnabled: false,
    });
    expect(confirmed).toEqual([]);

    // Deferred projection for "al" lands: projectedQuery, activeId, and queued actions settle together.
    publish(["alpha", "almanac"]);
    expect(model.getSnapshot()).toEqual({
      query: "al",
      projectedQuery: "al",
      activeId: "almanac",
      pointerHoverEnabled: false,
    });
    expect(confirmed).toEqual(["almanac"]);
  });

  it("clears activeId while preserving projectedQuery on setQuery when deferSelectionWhileLoading is enabled", () => {
    const { model, publish } = setup({
      scopeKey: "sublist:files",
      deferSelectionWhileLoading: true,
    });
    model.setQuery("a");
    publish(["alpha.ts"], false);
    expect(model.getSnapshot()).toEqual({
      query: "a",
      projectedQuery: "a",
      activeId: "alpha.ts",
      pointerHoverEnabled: false,
    });

    model.setQuery("al");
    expect(model.getSnapshot()).toEqual({
      query: "al",
      projectedQuery: "a",
      activeId: null,
      pointerHoverEnabled: false,
    });

    // Stale results while loading must keep activeId cleared and projectedQuery on the old rows.
    publish(["alpha.ts"], true);
    expect(model.getSnapshot()).toEqual({
      query: "al",
      projectedQuery: "a",
      activeId: null,
      pointerHoverEnabled: false,
    });

    publish(["almanac.ts"], false);
    expect(model.getSnapshot()).toEqual({
      query: "al",
      projectedQuery: "al",
      activeId: "almanac.ts",
      pointerHoverEnabled: false,
    });
  });
});
