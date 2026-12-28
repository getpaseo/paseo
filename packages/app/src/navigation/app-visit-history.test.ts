import { describe, expect, it } from "vitest";
import { createAppVisitHistory, type AppVisit } from "./app-visit-history";

const first = {
  kind: "workspace",
  serverId: "local",
  workspaceId: "project",
  tabId: "chat",
} as const;
const second = { ...first, tabId: "editor" };
const third = {
  kind: "workspace",
  serverId: "remote",
  workspaceId: "project",
  tabId: "terminal",
} as const;
const fourth = { ...first, tabId: "changes" };
const dashboard = {
  kind: "plugin",
  serverId: "local",
  pluginId: "review",
  identity: { kind: "surface", id: "dashboard" },
  href: "/h/local/plugin/review/surface/dashboard?param.filter=mine",
} as const;
const available = () => true;

function historyFromVisits(...visits: AppVisit[]) {
  const history = createAppVisitHistory();
  for (const visit of visits) history.record(visit);
  return {
    ...history,
    move(
      direction: Parameters<typeof history.enqueue>[0],
      ...args: Parameters<typeof history.takeNext>
    ) {
      history.enqueue(direction);
      return history.takeNext(...args);
    },
  };
}

describe("app visit history", () => {
  it("replays across tabs and hosts, including when route commits lag behind rapid shortcuts", () => {
    const history = historyFromVisits(first, second, third);

    expect(history.move(-1, third, available)).toEqual({ visit: second, navigateRoute: true });
    expect(history.move(-1, third, available)).toBeNull();
    expect(history.record(second)).toBe(true);
    expect(history.takeNext(second, available)).toEqual({ visit: first, navigateRoute: false });
    history.record(first);
    expect(history.move(-1, first, available)).toBeNull();
    expect(history.move(1, first, available)).toEqual({ visit: second, navigateRoute: false });
    history.record(second);
    expect(history.move(1, second, available)).toEqual({ visit: third, navigateRoute: true });
    history.record(third);
    expect(history.move(1, third, available)).toBeNull();
  });

  it.each([third, fourth])(
    "preserves Forward history when reversing from $tabId before the first commit",
    (start) => {
      const history = historyFromVisits(first, second, start, dashboard);

      expect(history.move(-1, dashboard, available)?.visit).toEqual(start);
      history.record(start);
      expect(history.move(-1, start, available)?.visit).toEqual(second);
      expect(history.move(1, start, available)).toBeNull();
      expect(history.record(second)).toBe(true);
      expect(history.takeNext(second, available)?.visit).toEqual(start);
      history.record(start);
      expect(history.move(1, start, available)?.visit).toEqual(dashboard);
    },
  );

  it("records a deliberate visit to a destination after a rapid round trip", () => {
    const history = historyFromVisits(first, second, third);
    expect(history.move(-1, third, available)?.visit).toEqual(second);
    expect(history.move(1, third, available)).toBeNull();
    expect(history.record(second)).toBe(true);
    expect(history.takeNext(second, available)?.visit).toEqual(third);
    history.record(third);
    history.record(second);
    expect(history.move(-1, second, available)?.visit).toEqual(third);
  });

  it("keeps Forward when a workspace-only replay selects a newly opened tab", () => {
    const empty = { ...first, tabId: null };
    const history = historyFromVisits(empty, third);

    expect(history.move(-1, third, available)?.visit).toEqual(empty);
    expect(history.move(1, third, available)).toBeNull();
    expect(history.record(first)).toBe(true);
    expect(history.takeNext(first, available)?.visit).toEqual(third);
    history.record(third);
    expect(history.move(-1, third, available)?.visit).toEqual(first);
  });

  it("keeps Forward when a later terminal refresh fills the restored workspace", () => {
    const empty = { ...first, tabId: null };
    const terminal = { ...first, tabId: "terminal" };
    const history = historyFromVisits(empty, third);
    expect(history.move(-1, third, available)?.visit).toEqual(empty);
    history.record(empty);
    history.record(terminal, { selectedByReconciliation: true });
    expect(history.move(1, terminal, available)?.visit).toEqual(third);
    history.record(third);
    expect(history.move(-1, third, available)?.visit).toEqual(terminal);
  });

  it("keeps Forward when reconciliation replaces a restored tab", () => {
    const history = historyFromVisits(first, second, third);
    expect(history.move(-1, third, available)?.visit).toEqual(second);
    history.record(second);
    history.record(first, { selectedByReconciliation: true });

    expect(history.move(1, first, available)?.visit).toEqual(third);
    history.record(third);
    expect(history.move(-1, third, available)?.visit).toEqual(first);
  });

  it("skips closed visits and drops forward history after a new visit", () => {
    const history = historyFromVisits(first, second, third);

    expect(history.move(-1, third, (visit) => visit !== second)).toEqual({
      visit: first,
      navigateRoute: true,
    });
    history.record(first);
    history.record(fourth);
    expect(history.move(1, fourth, available)).toBeNull();
    expect(history.move(-1, fourth, available)).toEqual({ visit: first, navigateRoute: false });
  });

  it("retries the same direction when a terminal lookup rejects a replay and preserves Forward", () => {
    const history = historyFromVisits(first, third, second);
    const terminalReplay = history.move(-1, second, available)!;
    expect(terminalReplay.visit).toEqual(third);
    expect(history.retryReplay(terminalReplay)).toBe(true);
    expect(history.isCurrentReplay(terminalReplay)).toBe(false);

    expect(history.takeNext(second, (visit) => visit !== third)?.visit).toEqual(first);
    history.record(first);
    expect(history.move(1, first, (visit) => visit !== third)?.visit).toEqual(second);
  });

  it("ignores a terminal lookup that completes after a deliberate visit", () => {
    const history = historyFromVisits(first, third, second);
    const terminalReplay = history.move(-1, second, available)!;
    history.record(fourth);

    expect(history.isCurrentReplay(terminalReplay)).toBe(false);
    expect(history.retryReplay(terminalReplay)).toBe(false);
    expect(history.move(-1, fourth, available)?.visit).toEqual(second);
  });

  it.each([first, dashboard])(
    "releases a dispatched $kind replay when Settings interrupts presentation",
    (target) => {
      const history = historyFromVisits(target, third);
      const replay = history.move(-1, third, available)!;
      expect(replay.visit).toEqual(target);
      history.observeRouteChange(target);
      expect(history.isCurrentReplay(replay)).toBe(true);
      expect(history.move(-1, target, available)).toBeNull();

      history.observeRouteChange(null);
      expect(history.isCurrentReplay(replay)).toBe(false);
      expect(history.move(-1, null, available)?.visit).toEqual(third);
      expect(history.record(third)).toBe(false);
      expect(history.move(-1, third, available)?.visit).toEqual(target);
      history.record(target);
      expect(history.move(1, target, available)?.visit).toEqual(third);
    },
  );

  it("cancels a pending terminal replay and its queue when leaving for a detour", () => {
    const history = historyFromVisits(first, third, second);
    const terminalReplay = history.move(-1, second, available)!;
    expect(history.move(1, second, available)).toBeNull();
    history.cancelReplay(terminalReplay);

    expect(history.isCurrentReplay(terminalReplay)).toBe(false);
    expect(history.retryReplay(terminalReplay, { discardVisit: true })).toBe(false);
    expect(history.move(-1, null, available)?.visit).toEqual(second);
    expect(history.record(second)).toBe(false);
    expect(history.move(-1, second, available)?.visit).toEqual(third);
  });

  it("removes every visit to a closed terminal and preserves live visits in order", () => {
    const otherTerminal = { ...third, serverId: first.serverId };
    const history = historyFromVisits(first, third, second, { ...third }, fourth, otherTerminal);
    expect(history.move(-1, otherTerminal, available)?.visit).toEqual(fourth);
    history.record(fourth);
    const terminalReplay = history.move(-1, fourth, available)!;
    expect(terminalReplay.visit).toEqual(third);
    expect(history.retryReplay(terminalReplay, { discardVisit: true })).toBe(true);

    expect(history.takeNext(fourth, available)?.visit).toEqual(second);
    history.record(second);
    expect(history.move(-1, second, available)?.visit).toEqual(first);
    history.record(first);
    expect(history.move(1, first, available)?.visit).toEqual(second);
    history.record(second);
    expect(history.move(1, second, available)?.visit).toEqual(fourth);
    history.record(fourth);
    expect(history.move(1, fourth, available)?.visit).toEqual(otherTerminal);
  });

  it("retains Forward after the current terminal closes on a detour", () => {
    const history = historyFromVisits(third, first);
    expect(history.move(-1, first, available)?.visit).toEqual(third);
    history.record(third);
    const terminalReplay = history.move(-1, null, available)!;
    expect(history.retryReplay(terminalReplay, { discardVisit: true })).toBe(true);

    expect(history.takeNext(null, available)).toBeNull();
    expect(history.move(1, null, available)?.visit).toEqual(first);
  });

  it("returns to the last workspace visit from outside a workspace", () => {
    const history = historyFromVisits(first, second);

    expect(history.move(-1, null, available)).toEqual({ visit: second, navigateRoute: true });
    history.record(second);
    expect(history.move(-1, second, available)).toEqual({ visit: first, navigateRoute: false });
  });

  it.each([{ visits: [second] }, { visits: [first, second] }])(
    "returns to the latest visit when the active workspace has not been recorded ($#)",
    ({ visits }) => {
      const history = historyFromVisits(...visits);

      expect(history.move(-1, third, available)).toEqual({ visit: second, navigateRoute: true });
    },
  );

  it("retraces a plugin screen as a destination and skips it once unavailable", () => {
    const history = historyFromVisits(first, dashboard, second);

    expect(history.move(-1, second, available)).toEqual({ visit: dashboard, navigateRoute: true });
    history.record(dashboard);
    expect(history.move(-1, dashboard, available)).toEqual({ visit: first, navigateRoute: true });
    history.record(first);
    expect(history.move(1, first, (visit) => visit !== dashboard)).toEqual({
      visit: second,
      navigateRoute: false,
    });
  });

  it("returns from an unrecorded plugin screen and keeps moving on rapid Back presses", () => {
    const history = historyFromVisits(first, dashboard);
    const unavailablePlugin = { ...dashboard, pluginId: "unavailable" };

    expect(history.move(-1, unavailablePlugin, available)).toEqual({
      visit: dashboard,
      navigateRoute: true,
    });
    expect(history.move(-1, unavailablePlugin, available)).toBeNull();
    expect(history.record(dashboard)).toBe(true);
    expect(history.takeNext(dashboard, available)).toEqual({
      visit: first,
      navigateRoute: true,
    });
  });
});
