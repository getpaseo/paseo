import { describe, expect, it } from "vitest";
import { createDialogBackdrop } from "./backdrop";

const SHOWN_ANIMATED = { shown: true, animated: true };
const SHOWN_AT_ONCE = { shown: true, animated: false };
const HIDDEN_ANIMATED = { shown: false, animated: true };
const HIDDEN_AT_ONCE = { shown: false, animated: false };

describe("dialog backdrop", () => {
  it("fades the dim in and out with a dialog that is alone", () => {
    const backdrop = createDialogBackdrop();

    backdrop.join("a");
    expect(backdrop.dimOf("a")).toEqual(SHOWN_ANIMATED);

    backdrop.setClosing("a", true);
    expect(backdrop.dimOf("a")).toEqual(HIDDEN_ANIMATED);
  });

  it("fades the dim back in when the only dialog reopens mid-fade", () => {
    const backdrop = createDialogBackdrop();
    backdrop.join("a");
    backdrop.setClosing("a", true);

    backdrop.setClosing("a", false);

    expect(backdrop.dimOf("a")).toEqual(SHOWN_ANIMATED);
  });

  it("hands the dim from a closing dialog to the one replacing it, never lightening between", () => {
    const backdrop = createDialogBackdrop();
    backdrop.join("method");
    backdrop.setClosing("method", true);
    backdrop.join("direct");

    expect(backdrop.dimOf("direct")).toEqual(SHOWN_AT_ONCE);
    expect(backdrop.dimOf("method")).toEqual(HIDDEN_AT_ONCE);
  });

  it("keeps the dim on the new dialog after the old one is gone", () => {
    const backdrop = createDialogBackdrop();
    const leaveMethod = backdrop.join("method");
    backdrop.setClosing("method", true);
    backdrop.join("direct");

    leaveMethod();

    expect(backdrop.dimOf("direct")).toEqual(SHOWN_AT_ONCE);
  });

  it("dims once when a dialog opens over another that stays open, and gives the dim back on close", () => {
    const backdrop = createDialogBackdrop();
    backdrop.join("below");
    backdrop.join("above");

    expect(backdrop.dimOf("above")).toEqual(SHOWN_AT_ONCE);
    expect(backdrop.dimOf("below")).toEqual(HIDDEN_AT_ONCE);

    backdrop.setClosing("above", true);

    expect(backdrop.dimOf("below")).toEqual(SHOWN_AT_ONCE);
    expect(backdrop.dimOf("above")).toEqual(HIDDEN_AT_ONCE);
  });

  it("fades the dim out on the dialog that holds it when every dialog closes together", () => {
    const backdrop = createDialogBackdrop();
    backdrop.join("below");
    backdrop.join("above");

    backdrop.setClosing("above", true);
    backdrop.setClosing("below", true);

    expect(backdrop.dimOf("below")).toEqual(HIDDEN_ANIMATED);
    expect(backdrop.dimOf("above")).toEqual(HIDDEN_AT_ONCE);
  });

  it("does not fade the dim in a second time when the top dialog is removed without closing", () => {
    const backdrop = createDialogBackdrop();
    backdrop.join("below");
    const leaveAbove = backdrop.join("above");

    leaveAbove();

    expect(backdrop.dimOf("below")).toEqual(SHOWN_AT_ONCE);
  });

  it("tells subscribers when the dim passes to another dialog", () => {
    const backdrop = createDialogBackdrop();
    backdrop.join("a");
    let calls = 0;
    backdrop.subscribe(() => (calls += 1));

    backdrop.join("b");

    expect(calls).toBeGreaterThan(0);
  });
});
