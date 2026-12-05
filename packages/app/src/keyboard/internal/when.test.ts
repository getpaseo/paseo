import { describe, expect, it } from "vitest";
import type { KeyboardShortcutContext } from "../keyboard-shortcuts";
import { evaluateWhen, rankWhen, whenClausesOverlap } from "./when";

function state(overrides: Partial<KeyboardShortcutContext> = {}): KeyboardShortcutContext {
  return {
    isMac: true,
    usesDesktopBindings: true,
    focusScope: "other",
    commandCenterOpen: false,
    ...overrides,
  };
}

describe("evaluateWhen", () => {
  it("derives editable and terminal from the live focus scope", () => {
    const composer = state({ focusScope: "message-input" });
    const field = state({ focusScope: "editable" });
    const terminal = state({ focusScope: "terminal" });
    const other = state();

    expect(evaluateWhen({ editable: false }, composer, [])).toBe(false);
    expect(evaluateWhen({ editable: false }, field, [])).toBe(false);
    expect(evaluateWhen({ editable: false }, other, [])).toBe(true);
    expect(evaluateWhen({ editable: true }, field, [])).toBe(true);
    expect(evaluateWhen({ terminal: false }, terminal, [])).toBe(false);
    expect(evaluateWhen({ terminal: true }, terminal, [])).toBe(true);
  });

  it("reads platform and command center from the context it is given", () => {
    expect(evaluateWhen({ mac: true }, state({ isMac: false }), [])).toBe(false);
    expect(evaluateWhen({ desktop: false }, state({ usesDesktopBindings: true }), [])).toBe(false);
    expect(evaluateWhen({ commandCenter: false }, state({ commandCenterOpen: true }), [])).toBe(
      false,
    );
    expect(evaluateWhen({ focusScope: ["terminal", "browser"] }, state(), [])).toBe(false);
    expect(evaluateWhen({ focusScope: ["terminal", "other"] }, state(), [])).toBe(true);
  });

  it("ANDs fields in a clause, ORs clauses in an array, and requires an active named scope", () => {
    const when = [
      { scope: "inbox/list", editable: false },
      { scope: ["inbox/a", "inbox/b"] },
    ] as const;
    expect(evaluateWhen(when, state(), [])).toBe(false);
    expect(evaluateWhen(when, state(), ["inbox/list"])).toBe(true);
    expect(evaluateWhen(when, state({ focusScope: "editable" }), ["inbox/list"])).toBe(false);
    expect(evaluateWhen(when, state({ focusScope: "editable" }), ["inbox/b"])).toBe(true);
    expect(evaluateWhen(undefined, state(), [])).toBe(true);
  });
});

describe("rankWhen", () => {
  it("ranks a clause by the innermost active scope it names, above unscoped clauses", () => {
    const active = ["inbox/list", "inbox/popover"];
    expect(rankWhen(undefined, state(), active)).toBe(0);
    expect(rankWhen({ editable: false }, state(), active)).toBe(0);
    expect(rankWhen({ scope: "inbox/list" }, state(), active)).toBe(1);
    expect(rankWhen({ scope: "inbox/popover" }, state(), active)).toBe(2);
    expect(rankWhen({ scope: ["inbox/popover", "inbox/list"] }, state(), active)).toBe(2);
    expect(rankWhen({ scope: "inbox/other" }, state(), active)).toBeNull();
  });

  it("uses the best matching clause of an OR array", () => {
    const when = [{ scope: "inbox/list" }, { scope: "inbox/popover", terminal: true }];
    const active = ["inbox/list", "inbox/popover"];
    expect(rankWhen(when, state(), active)).toBe(1);
    expect(rankWhen(when, state({ focusScope: "terminal" }), active)).toBe(2);
  });
});

describe("whenClausesOverlap", () => {
  it("treats distinct named scopes as disjoint and identical scopes as overlapping", () => {
    expect(whenClausesOverlap({ scope: "inbox/list1" }, { scope: "inbox/list2" })).toBe(false);
    expect(whenClausesOverlap({ scope: "inbox/list1" }, { scope: "inbox/list1" })).toBe(true);
    expect(whenClausesOverlap({ scope: ["a/x", "a/y"] }, { scope: "a/y" })).toBe(true);
  });

  it("overlaps unscoped with scoped predicates unless another field is disjoint", () => {
    expect(whenClausesOverlap(undefined, { scope: "inbox/list" })).toBe(true);
    expect(whenClausesOverlap({ mac: true }, { mac: false, scope: "inbox/list" })).toBe(false);
    expect(whenClausesOverlap({ commandCenter: false }, { commandCenter: true })).toBe(false);
  });

  it("checks focus scope against editable and terminal", () => {
    expect(whenClausesOverlap({ editable: false }, { focusScope: "message-input" })).toBe(false);
    expect(whenClausesOverlap({ terminal: false }, { focusScope: "terminal" })).toBe(false);
    expect(whenClausesOverlap({ terminal: true }, { focusScope: "terminal" })).toBe(true);
    expect(whenClausesOverlap({ editable: true }, { focusScope: "other" })).toBe(false);
  });

  it("checks OR arrays pairwise", () => {
    expect(
      whenClausesOverlap([{ mac: true }, { scope: "a/one" }], [{ mac: false, scope: "a/two" }]),
    ).toBe(false);
    expect(
      whenClausesOverlap([{ mac: true }, { scope: "a/one" }], [{ mac: false, scope: "a/one" }]),
    ).toBe(true);
  });
});
