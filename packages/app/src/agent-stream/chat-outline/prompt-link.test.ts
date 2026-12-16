import { describe, expect, it } from "vitest";
import { createShownPromptTracker } from "./prompt-link";

describe("createShownPromptTracker", () => {
  it("names no prompt while following the end", () => {
    const tracker = createShownPromptTracker();
    tracker.setActive(7);

    expect(tracker.shown()).toBeNull();
  });

  it("names the reader's prompt after scrolling away from the end", () => {
    const tracker = createShownPromptTracker();
    tracker.setFollowing(false);
    tracker.setActive(7);
    expect(tracker.shown()).toBe(7);

    tracker.setActive(3);
    expect(tracker.shown()).toBe(3);

    tracker.setFollowing(true);
    expect(tracker.shown()).toBeNull();
  });

  it("names a jump's target while its page loads at the end", () => {
    const tracker = createShownPromptTracker();
    tracker.setActive(40);
    tracker.jump(5);
    tracker.setActive(41);

    expect(tracker.shown()).toBe(5);
  });

  it("hands over to the reader's prompt once the jump has scrolled", () => {
    const tracker = createShownPromptTracker();
    tracker.jump(5);
    tracker.setFollowing(false);
    expect(tracker.shown()).toBe(5);

    tracker.setActive(5);
    tracker.setActive(4);

    expect(tracker.shown()).toBe(4);
  });

  it("keeps a target that lands clamped under an earlier prompt's turn", () => {
    const tracker = createShownPromptTracker();
    tracker.setActive(79);
    tracker.jump(80);
    tracker.setFollowing(false);

    expect(tracker.shown()).toBe(80);
  });

  it("drops a jump's target when the reader returns to the end", () => {
    const tracker = createShownPromptTracker();
    tracker.setFollowing(false);
    tracker.jump(5);
    tracker.setFollowing(true);

    expect(tracker.shown()).toBeNull();
  });
});
