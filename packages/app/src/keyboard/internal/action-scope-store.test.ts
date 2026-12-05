import { describe, expect, it } from "vitest";
import {
  createActionScopeStore,
  getWhenSpecificity,
  whenClausesOverlap,
  type When,
} from "./action-scope-store";

describe("ActionScopeStore", () => {
  it("ref-counts named scopes and keeps cleanup functions idempotent", () => {
    const store = createActionScopeStore();
    let notifications = 0;
    store.subscribe(() => {
      notifications += 1;
    });

    const releaseFirst = store.activate("inbox/list1");
    expect(store.isActive("inbox/list1")).toBe(true);
    expect([...store.getActiveScopes()]).toEqual(["inbox/list1"]);
    expect(notifications).toBe(1);

    // Second activation for the same scope does not trigger a duplicate transition.
    const releaseSecond = store.activate("inbox/list1");
    expect(notifications).toBe(1);

    // Releasing the first token keeps the scope active while the second remains.
    releaseFirst();
    releaseFirst(); // Idempotent double-release must not decrement twice.
    expect(store.isActive("inbox/list1")).toBe(true);
    expect(notifications).toBe(1);

    // Releasing the final token deactivates the scope.
    releaseSecond();
    expect(store.isActive("inbox/list1")).toBe(false);
    expect([...store.getActiveScopes()]).toEqual([]);
    expect(notifications).toBe(2);
  });

  it("tracks multiple simultaneous scopes and rejects empty scope names", () => {
    const store = createActionScopeStore();
    expect(() => store.activate("  ")).toThrow("Action scope name must be non-empty");

    const releaseParent = store.activate("inbox/root");
    const releaseChild = store.activate("inbox/list1");

    expect(store.isActive("inbox/root")).toBe(true);
    expect(store.isActive("inbox/list1")).toBe(true);

    releaseChild();
    expect(store.isActive("inbox/root")).toBe(true);
    expect(store.isActive("inbox/list1")).toBe(false);

    releaseParent();
    expect(store.isActive("inbox/root")).toBe(false);
  });

  it("derives built-in context flags from focusScope and notifies only on real changes", () => {
    const store = createActionScopeStore({ mac: true, desktop: true });
    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });

    const initialSnapshot = store.getSnapshot();
    store.setContext({ mac: true });
    expect(store.getSnapshot()).toBe(initialSnapshot);
    expect(notifications).toBe(0);

    store.setContext({ focusScope: "message-input" });
    expect(store.getContext()).toMatchObject({
      focusScope: "message-input",
      editable: true,
      terminal: false,
      commandCenter: false,
    });
    expect(notifications).toBe(1);

    store.setContext({ focusScope: "terminal" });
    expect(store.getContext()).toMatchObject({
      focusScope: "terminal",
      editable: false,
      terminal: true,
    });
    expect(notifications).toBe(2);

    store.setContext({ focusScope: "command-center" });
    expect(store.getContext()).toMatchObject({
      focusScope: "command-center",
      commandCenter: true,
      terminal: false,
    });

    store.setContext({ focusScope: "other", overlayOpen: true, hostId: "host-a", surfaceId: "s1" });
    expect(store.getContext()).toMatchObject({
      focusScope: "other",
      commandCenter: false,
      overlayOpen: true,
      hostId: "host-a",
      surfaceId: "s1",
    });

    unsubscribe();
  });

  it("evaluates single AND clauses, OR clause arrays, and multi-scope predicates", () => {
    const store = createActionScopeStore({
      mac: true,
      desktop: false,
      focusScope: "other",
      hostId: "host-1",
      surfaceId: "panel-1",
    });
    const releaseList1 = store.activate("inbox/list1");

    expect(store.evaluate(undefined)).toBe(true);
    expect(
      store.evaluate({
        mac: true,
        desktop: false,
        editable: false,
        terminal: false,
        commandCenter: false,
        overlayOpen: false,
        focusScope: "other",
        scope: "inbox/list1",
        hostId: "host-1",
        surfaceId: "panel-1",
      }),
    ).toBe(true);

    // Fails when any field in a single AND clause mismatches.
    expect(store.evaluate({ mac: true, scope: "inbox/list2" })).toBe(false);
    expect(store.evaluate({ mac: true, desktop: true, scope: "inbox/list1" })).toBe(false);

    // Array of clauses acts as OR.
    const orWhen: When = [
      { mac: false, scope: "inbox/list1" },
      { mac: true, scope: ["inbox/list2", "inbox/list1"] },
    ];
    expect(store.evaluate(orWhen)).toBe(true);
    expect(store.evaluate([])).toBe(false);

    // Multi-focusScope matching.
    expect(store.evaluate({ focusScope: ["message-input", "other"] })).toBe(true);
    expect(store.evaluate({ focusScope: ["message-input", "terminal"] })).toBe(false);

    releaseList1();
    expect(store.evaluate(orWhen)).toBe(false);
  });

  it("scores specificity higher for overlays and active named scopes than global defaults", () => {
    const store = createActionScopeStore({
      mac: true,
      focusScope: "other",
      overlayOpen: true,
    });
    const release = store.activate("inbox/list1");

    const globalScore = store.getSpecificity({
      mac: true,
      commandCenter: false,
      editable: false,
      terminal: false,
    });
    const scopeScore = store.getSpecificity({ scope: "inbox/list1" });
    const multiScopeScore = store.getSpecificity({ scope: ["inbox/list1", "inbox/list2"] });
    const overlayScore = store.getSpecificity({ overlayOpen: true });

    expect(scopeScore).toBeGreaterThan(globalScore);
    expect(scopeScore).toBeGreaterThan(multiScopeScore);
    expect(overlayScore).toBeGreaterThan(scopeScore);
    expect(getWhenSpecificity(undefined)).toBe(0);

    // Specificity of an OR array uses only the clause(s) that match right now.
    const conditionalWhen: When = [
      { mac: false, overlayOpen: true, scope: "inbox/list1" },
      { mac: true },
    ];
    expect(store.getSpecificity(conditionalWhen)).toBe(store.getSpecificity({ mac: true }));

    release();
  });
});

describe("whenClausesOverlap (static conflict checker)", () => {
  it("treats distinct named scopes as disjoint and identical scopes as overlapping", () => {
    expect(whenClausesOverlap({ scope: "inbox/list1" }, { scope: "inbox/list2" })).toBe(false);
    expect(whenClausesOverlap({ scope: "inbox/list1" }, { scope: "inbox/list1" })).toBe(true);
    expect(
      whenClausesOverlap({ scope: ["inbox/list1", "inbox/list2"] }, { scope: "inbox/list2" }),
    ).toBe(true);
    expect(
      whenClausesOverlap(
        { scope: ["inbox/list1", "inbox/list2"] },
        { scope: ["inbox/list3", "inbox/list4"] },
      ),
    ).toBe(false);
    expect(whenClausesOverlap({ scope: [] }, undefined)).toBe(false);
  });

  it("overlaps unscoped bindings with scoped bindings unless disjoint on another field", () => {
    expect(whenClausesOverlap(undefined, { scope: "inbox/list1" })).toBe(true);
    expect(whenClausesOverlap({ mac: true }, { scope: "inbox/list1", mac: false })).toBe(false);
    expect(whenClausesOverlap({ desktop: true }, { scope: "inbox/list1", desktop: false })).toBe(
      false,
    );
    expect(
      whenClausesOverlap(
        { focusScope: "message-input" },
        { scope: "inbox/list1", focusScope: "terminal" },
      ),
    ).toBe(false);
    expect(whenClausesOverlap({ terminal: true }, { scope: "inbox/list1", terminal: false })).toBe(
      false,
    );
    expect(
      whenClausesOverlap({ commandCenter: true }, { scope: "inbox/list1", commandCenter: false }),
    ).toBe(false);
    expect(whenClausesOverlap({ editable: true }, { scope: "inbox/list1", editable: false })).toBe(
      false,
    );
    expect(whenClausesOverlap({ overlayOpen: true }, { overlayOpen: false })).toBe(false);
    expect(whenClausesOverlap({ hostId: "h1" }, { hostId: "h2" })).toBe(false);
    expect(whenClausesOverlap({ surfaceId: "s1" }, { surfaceId: "s2" })).toBe(false);
  });

  it("detects cross-field focusScope invariants against editable/terminal/commandCenter", () => {
    expect(whenClausesOverlap({ focusScope: "message-input" }, { editable: false })).toBe(false);
    expect(whenClausesOverlap({ focusScope: "editable" }, { editable: false })).toBe(false);
    expect(whenClausesOverlap({ focusScope: "terminal" }, { terminal: false })).toBe(false);
    expect(whenClausesOverlap({ focusScope: "command-center" }, { commandCenter: false })).toBe(
      false,
    );
    expect(whenClausesOverlap({ focusScope: "other" }, { editable: false, terminal: false })).toBe(
      true,
    );
  });

  it("evaluates OR arrays pairwise across clauses", () => {
    const left: When = [
      { mac: true, scope: "inbox/list1" },
      { mac: false, scope: "inbox/list2" },
    ];
    expect(whenClausesOverlap(left, { mac: true, scope: "inbox/list2" })).toBe(false);
    expect(whenClausesOverlap(left, { mac: false, scope: "inbox/list2" })).toBe(true);
    expect(whenClausesOverlap([], { mac: true })).toBe(false);
  });
});
