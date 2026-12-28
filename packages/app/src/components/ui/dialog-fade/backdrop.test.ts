import { describe, expect, it, vi } from "vitest";
import { createDialogBackdrop } from "./backdrop";

const SHOWN_ANIMATED = { shown: true, animated: true };
const SHOWN_AT_ONCE = { shown: true, animated: false };
const HIDDEN_ANIMATED = { shown: false, animated: true };

const OPEN = { closing: false };
const CLOSING = { closing: true };

describe("dialog backdrop", () => {
  it("fades the dim in and out with a dialog that is alone", () => {
    const backdrop = createDialogBackdrop();

    backdrop.show("a", OPEN);
    expect(backdrop.dimOf("a")).toEqual(SHOWN_ANIMATED);

    backdrop.show("a", CLOSING);
    expect(backdrop.dimOf("a")).toEqual(HIDDEN_ANIMATED);
  });

  it("fades the dim back in when the only dialog reopens mid-fade", () => {
    const backdrop = createDialogBackdrop();
    backdrop.show("a", OPEN);
    backdrop.show("a", CLOSING);

    backdrop.show("a", OPEN);

    expect(backdrop.dimOf("a")).toEqual(SHOWN_ANIMATED);
  });

  it("lets a lone dialog leave once it has faded", () => {
    const backdrop = createDialogBackdrop();
    backdrop.show("a", OPEN);
    backdrop.show("a", CLOSING);
    expect(backdrop.isOnScreen("a")).toBe(true);

    backdrop.hide("a");

    expect(backdrop.holds("a")).toBe(false);
    expect(backdrop.isOnScreen("a")).toBe(false);
  });

  it("keeps the dim on the dialog a second one replaces, and adds none of its own", () => {
    const backdrop = createDialogBackdrop();
    backdrop.show("method", OPEN);
    backdrop.show("method", CLOSING);
    backdrop.show("direct", OPEN);

    expect(backdrop.dimOf("method")).toEqual(SHOWN_ANIMATED);
    expect(backdrop.dimOf("direct")).toEqual(HIDDEN_ANIMATED);
  });

  it("keeps the replaced dialog on screen to hold the dim after its own fade", () => {
    const backdrop = createDialogBackdrop();
    backdrop.show("method", OPEN);
    backdrop.show("direct", OPEN);
    backdrop.show("method", CLOSING);

    backdrop.hide("method");

    expect(backdrop.holds("method")).toBe(true);
    expect(backdrop.isOnScreen("method")).toBe(true);
    expect(backdrop.dimOf("method")).toEqual(SHOWN_ANIMATED);
    expect(backdrop.holds("direct")).toBe(false);
  });

  it("fades the dim out when the dialog that replaced it closes, then lets the owner go", () => {
    const backdrop = createDialogBackdrop();
    backdrop.show("method", OPEN);
    backdrop.show("direct", OPEN);
    backdrop.show("method", CLOSING);
    backdrop.hide("method");

    backdrop.show("direct", CLOSING);
    expect(backdrop.dimOf("method")).toEqual(HIDDEN_ANIMATED);
    expect(backdrop.holds("method")).toBe(true);

    backdrop.hide("direct");
    expect(backdrop.holds("method")).toBe(false);
  });

  it("never lets the dim lapse when the replacing dialog is removed and the first reopens", () => {
    const backdrop = createDialogBackdrop();
    backdrop.show("method", OPEN);
    backdrop.show("direct", OPEN);
    backdrop.show("method", CLOSING);
    backdrop.hide("method");
    const dimBefore = backdrop.dimOf("method");
    const seen: unknown[] = [];
    backdrop.subscribe(() => seen.push(backdrop.dimOf("method")));

    // The replacing dialog unmounts at once and the first one opens in the same step.
    backdrop.show("method", OPEN);
    backdrop.drop("direct");

    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((dim) => dim === dimBefore)).toBe(true);
    expect(backdrop.holds("method")).toBe(false);
  });

  it("dims a dialog opening over one that stays open, and fades that dim out with it", () => {
    const backdrop = createDialogBackdrop();
    backdrop.show("a", OPEN);
    backdrop.show("b", OPEN);
    expect(backdrop.dimOf("a")).toEqual(SHOWN_ANIMATED);
    expect(backdrop.dimOf("b")).toEqual(SHOWN_ANIMATED);

    backdrop.show("b", CLOSING);
    expect(backdrop.dimOf("a")).toEqual(SHOWN_ANIMATED);
    expect(backdrop.dimOf("b")).toEqual(HIDDEN_ANIMATED);
  });

  it("drops the upper dim when the dialog below it closes under it", () => {
    const backdrop = createDialogBackdrop();
    backdrop.show("a", OPEN);
    backdrop.show("b", OPEN);

    backdrop.show("a", CLOSING);

    expect(backdrop.dimOf("a")).toEqual(SHOWN_ANIMATED);
    expect(backdrop.dimOf("b")).toEqual(HIDDEN_ANIMATED);
  });

  it("survives rapid opening and closing over a dialog", () => {
    const backdrop = createDialogBackdrop();
    backdrop.show("a", OPEN);
    for (let i = 0; i < 5; i += 1) {
      backdrop.show("b", OPEN);
      backdrop.show("b", CLOSING);
      backdrop.show("b", OPEN);
    }
    expect(backdrop.dimOf("a")).toEqual(SHOWN_ANIMATED);
    expect(backdrop.dimOf("b")).toEqual(SHOWN_ANIMATED);

    backdrop.show("b", CLOSING);
    backdrop.hide("b");
    backdrop.show("a", CLOSING);
    backdrop.hide("a");

    expect(backdrop.holds("a")).toBe(false);
    expect(backdrop.holds("b")).toBe(false);
  });

  it("lands the dim at once on the dialog that takes over when the owner unmounts", () => {
    const backdrop = createDialogBackdrop();
    backdrop.show("method", OPEN);
    backdrop.show("direct", OPEN);
    backdrop.show("method", CLOSING);
    backdrop.hide("method");

    backdrop.drop("method");

    expect(backdrop.holds("method")).toBe(false);
    expect(backdrop.dimOf("direct")).toEqual(SHOWN_AT_ONCE);
  });

  it("tells listeners when a dialog starts to be held and when it is released", () => {
    const backdrop = createDialogBackdrop();
    const listener = vi.fn();
    backdrop.show("a", OPEN);
    backdrop.show("b", OPEN);
    backdrop.show("a", CLOSING);
    backdrop.subscribe(listener);

    backdrop.hide("a");
    expect(listener).toHaveBeenCalledTimes(1);

    backdrop.drop("b");
    expect(listener).toHaveBeenCalledTimes(2);
    expect(backdrop.holds("a")).toBe(false);
  });
});
