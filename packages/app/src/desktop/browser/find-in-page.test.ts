import { describe, expect, it } from "vitest";
import {
  startFindInWebview,
  stopFindInWebview,
  subscribeFindInWebview,
  type BrowserFindState,
  type BrowserFindZoomTarget,
} from "./find-zoom";

interface FakeFindTarget extends BrowserFindZoomTarget {
  findCalls: Array<{ text: string; options?: { forward?: boolean; findNext?: boolean } }>;
  stopCalls: Array<string | undefined>;
  listeners: Map<string, Set<(event: unknown) => void>>;
  emitFoundInPage(state: BrowserFindState): void;
}

function createFakeFindTarget(matchCount = 3): FakeFindTarget {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const target: FakeFindTarget = {
    findCalls: [],
    stopCalls: [],
    listeners,
    findInPage(text, options) {
      target.findCalls.push({ text, options });
      target.emitFoundInPage({ activeMatchOrdinal: 1, matches: matchCount });
      return target.findCalls.length;
    },
    stopFindInPage(action) {
      target.stopCalls.push(action);
    },
    addEventListener(type, listener) {
      const set = listeners.get(type) ?? new Set();
      set.add(listener as (event: unknown) => void);
      listeners.set(type, set);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener as (event: unknown) => void);
    },
    emitFoundInPage(state) {
      const event = { result: state };
      for (const listener of listeners.get("found-in-page") ?? []) {
        listener(event);
      }
    },
  };
  return target;
}

describe("find-in-page wrapper", () => {
  it("reports the active ordinal and total from found-in-page", () => {
    const target = createFakeFindTarget(3);
    const states: BrowserFindState[] = [];
    const unsubscribe = subscribeFindInWebview(target, (state) => states.push(state));

    const requestId = startFindInWebview(target, "alpha");

    expect(requestId).toBe(1);
    expect(target.findCalls).toEqual([{ text: "alpha", options: undefined }]);
    expect(states).toEqual([{ activeMatchOrdinal: 1, matches: 3 }]);
    unsubscribe();
  });

  it("shows 0/0 with no crash when nothing matches", () => {
    const target = createFakeFindTarget(0);
    const states: BrowserFindState[] = [];
    subscribeFindInWebview(target, (state) => states.push(state));

    startFindInWebview(target, "missing");

    expect(states).toEqual([{ activeMatchOrdinal: 0, matches: 0 }]);
  });

  it("clears highlighting and never searches for an empty query", () => {
    const target = createFakeFindTarget(3);

    const requestId = startFindInWebview(target, "   ");

    expect(requestId).toBeNull();
    expect(target.findCalls).toEqual([]);
    expect(target.stopCalls).toEqual(["clearSelection"]);
  });

  it("stops find on the target webview only", () => {
    const target = createFakeFindTarget(2);
    const other = createFakeFindTarget(2);

    stopFindInWebview(target);

    expect(target.stopCalls).toEqual(["clearSelection"]);
    expect(other.stopCalls).toEqual([]);
    expect(other.findCalls).toEqual([]);
  });

  it("keeps find state per pane: events on one webview never reach another pane listener", () => {
    const first = createFakeFindTarget(4);
    const second = createFakeFindTarget(7);
    const firstStates: BrowserFindState[] = [];
    const secondStates: BrowserFindState[] = [];
    subscribeFindInWebview(first, (state) => firstStates.push(state));
    subscribeFindInWebview(second, (state) => secondStates.push(state));

    // Electron: findNext:true begins a new session (typed query);
    // findNext:false is a follow-up moving to next/previous match.
    startFindInWebview(first, "alpha", { forward: true, findNext: true });
    startFindInWebview(second, "beta", { forward: true, findNext: true });
    startFindInWebview(second, "beta", { forward: true, findNext: false });
    startFindInWebview(second, "beta", { forward: false, findNext: false });

    expect(firstStates).toEqual([{ activeMatchOrdinal: 1, matches: 4 }]);
    expect(secondStates).toEqual([
      { activeMatchOrdinal: 1, matches: 7 },
      { activeMatchOrdinal: 1, matches: 7 },
      { activeMatchOrdinal: 1, matches: 7 },
    ]);
    expect(first.findCalls).toEqual([
      { text: "alpha", options: { forward: true, findNext: true } },
    ]);
    expect(second.findCalls).toEqual([
      { text: "beta", options: { forward: true, findNext: true } },
      { text: "beta", options: { forward: true, findNext: false } },
      { text: "beta", options: { forward: false, findNext: false } },
    ]);
  });

  it("fails safe when the resident webview was replaced and no pane webview resolves", () => {
    expect(startFindInWebview(null, "alpha")).toBeNull();
    expect(() => stopFindInWebview(null)).not.toThrow();
    const states: BrowserFindState[] = [];
    const unsubscribe = subscribeFindInWebview(null, (state) => states.push(state));
    expect(() => unsubscribe()).not.toThrow();
    expect(states).toEqual([]);
  });

  it("fails safe when the webview find API throws", () => {
    const target = createFakeFindTarget(1);
    target.findInPage = () => {
      throw new Error("guest destroyed");
    };
    target.stopFindInPage = () => {
      throw new Error("guest destroyed");
    };

    expect(startFindInWebview(target, "alpha")).toBeNull();
    expect(() => stopFindInWebview(target)).not.toThrow();
  });

  it("stops delivering state after unsubscribe", () => {
    const target = createFakeFindTarget(2);
    const states: BrowserFindState[] = [];
    const unsubscribe = subscribeFindInWebview(target, (state) => states.push(state));
    unsubscribe();

    startFindInWebview(target, "alpha");

    expect(states).toEqual([]);
  });
});
