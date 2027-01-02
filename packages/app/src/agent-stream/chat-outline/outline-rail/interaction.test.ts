import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOutlineInteraction, type OutlineInteraction } from "./interaction";

const HOVER_INTENT_MS = 150;
const CLOSE_GRACE_MS = 160;

let interaction: OutlineInteraction;

beforeEach(() => {
  vi.useFakeTimers();
  interaction = createOutlineInteraction();
});

afterEach(() => {
  interaction.dispose();
  vi.useRealTimers();
});

function restOnTick(tick: number) {
  interaction.enterRail({ x: 30, y: tick * 8 });
  interaction.enterTick(tick);
  vi.advanceTimersByTime(HOVER_INTENT_MS);
}

describe("a rail with one tick per prompt", () => {
  it("points at a tick only after the pointer rests on it", () => {
    interaction.enterRail({ x: 30, y: 16 });
    interaction.enterTick(2);
    vi.advanceTimersByTime(HOVER_INTENT_MS - 1);
    expect(interaction.getState()).toEqual({ attentionTick: null, list: "closed" });

    vi.advanceTimersByTime(1);
    expect(interaction.getState()).toEqual({ attentionTick: 2, list: "closed" });
  });

  it("follows the pointer to the next tick at once, and lets go when it leaves", () => {
    restOnTick(2);
    interaction.enterTick(3);
    expect(interaction.getState().attentionTick).toBe(3);

    interaction.leaveRail();
    expect(interaction.getState().attentionTick).toBeNull();
  });

  it("never points at a tick while the pointer crosses the rail sideways", () => {
    interaction.enterRail({ x: 44, y: 80 });
    interaction.enterTick(10);
    for (let x = 38; x > 8; x -= 6) {
      interaction.moveOverRail({ x, y: 80 });
      vi.advanceTimersByTime(100);
      expect(interaction.getState().attentionTick).toBeNull();
    }
    interaction.leaveRail();
    vi.advanceTimersByTime(1_000);
    expect(interaction.getState().attentionTick).toBeNull();
  });

  it("points at the tick with keyboard focus without waiting, and prefers the pointer", () => {
    interaction.focusTick(4);
    expect(interaction.getState()).toEqual({ attentionTick: 4, list: "closed" });

    restOnTick(1);
    expect(interaction.getState().attentionTick).toBe(1);
    interaction.leaveRail();
    expect(interaction.getState().attentionTick).toBe(4);

    interaction.blurTick(4);
    expect(interaction.getState().attentionTick).toBeNull();
  });

  it("ignores a late blur from a tick that already lost focus to another", () => {
    interaction.focusTick(4);
    interaction.focusTick(5);
    interaction.blurTick(4);
    expect(interaction.getState().attentionTick).toBe(5);
  });

  it("keeps the pointed tick after a jump but drops the focused one", () => {
    restOnTick(1);
    interaction.focusTick(1);
    interaction.finishJump();
    expect(interaction.getState().attentionTick).toBe(1);

    interaction.leaveRail();
    expect(interaction.getState().attentionTick).toBeNull();
  });
});

describe("a rail that opens the prompt list", () => {
  beforeEach(() => {
    interaction.setOpensList(true);
  });

  it("opens the list on the rested tick and scrubs it along the rail", () => {
    restOnTick(5);
    expect(interaction.getState()).toEqual({ attentionTick: 5, list: "scrubbing" });

    interaction.enterTick(18);
    expect(interaction.getState()).toEqual({ attentionTick: 18, list: "scrubbing" });
  });

  it("stays closed while the pointer crosses the rail sideways", () => {
    interaction.enterRail({ x: 44, y: 80 });
    interaction.enterTick(10);
    for (let x = 38; x > 8; x -= 6) {
      interaction.moveOverRail({ x, y: 80 });
      vi.advanceTimersByTime(100);
    }
    interaction.leaveRail();
    vi.advanceTimersByTime(1_000);
    expect(interaction.getState().list).toBe("closed");
  });

  it("freezes when the pointer enters the list and scrubs again back on the rail", () => {
    restOnTick(5);
    interaction.leaveRail();
    interaction.enterList();
    vi.advanceTimersByTime(CLOSE_GRACE_MS * 2);
    expect(interaction.getState()).toEqual({ attentionTick: null, list: "frozen" });

    interaction.leaveList();
    interaction.enterRail({ x: 40, y: 80 });
    interaction.enterTick(20);
    expect(interaction.getState()).toEqual({ attentionTick: 20, list: "scrubbing" });
  });

  it("closes 160 ms after the pointer leaves both the rail and the list", () => {
    restOnTick(5);
    interaction.leaveRail();
    vi.advanceTimersByTime(CLOSE_GRACE_MS - 1);
    expect(interaction.getState().list).toBe("scrubbing");
    vi.advanceTimersByTime(1);
    expect(interaction.getState()).toEqual({ attentionTick: null, list: "closed" });

    // Closing starts over: the next visit waits for the pointer to rest again.
    interaction.enterRail({ x: 30, y: 48 });
    interaction.enterTick(6);
    expect(interaction.getState().list).toBe("closed");
    vi.advanceTimersByTime(HOVER_INTENT_MS);
    expect(interaction.getState().list).toBe("scrubbing");
  });

  it("stays open while the pointer is in the gap between the rail and the list", () => {
    restOnTick(5);
    interaction.leaveRail();
    interaction.enterListGap();
    vi.advanceTimersByTime(CLOSE_GRACE_MS * 4);
    expect(interaction.getState()).toEqual({ attentionTick: 5, list: "scrubbing" });
  });

  it("freezes in place when the reader wheels the list from the rail", () => {
    restOnTick(5);
    interaction.freeze();
    expect(interaction.getState()).toEqual({ attentionTick: null, list: "frozen" });

    vi.advanceTimersByTime(CLOSE_GRACE_MS * 2);
    expect(interaction.getState().list).toBe("frozen");
  });

  it("opens from keyboard focus at once and closes when focus leaves", () => {
    interaction.focusTick(7);
    expect(interaction.getState()).toEqual({ attentionTick: 7, list: "scrubbing" });

    interaction.blurTick(7);
    interaction.focusList();
    vi.advanceTimersByTime(CLOSE_GRACE_MS * 2);
    expect(interaction.getState()).toEqual({ attentionTick: null, list: "frozen" });

    interaction.blurList();
    vi.advanceTimersByTime(CLOSE_GRACE_MS);
    expect(interaction.getState().list).toBe("closed");
  });

  it("keeps a list the keyboard is in when the pointer leaves it", () => {
    restOnTick(5);
    interaction.leaveRail();
    interaction.enterList();
    interaction.focusList();
    interaction.leaveList();
    vi.advanceTimersByTime(CLOSE_GRACE_MS * 2);
    expect(interaction.getState().list).toBe("frozen");
  });

  it("closes after a jump, and a resting pointer does not reopen it", () => {
    restOnTick(5);
    interaction.finishJump();
    expect(interaction.getState()).toEqual({ attentionTick: null, list: "closed" });
    vi.advanceTimersByTime(1_000);
    expect(interaction.getState().list).toBe("closed");
  });

  it("opens on a touched tick without a pointer resting there", () => {
    interaction.openListAt(9);
    expect(interaction.getState()).toEqual({ attentionTick: 9, list: "scrubbing" });
  });

  it("dismisses an open list, a pending open and a pending close alike", () => {
    interaction.enterRail({ x: 30, y: 40 });
    interaction.enterTick(5);
    interaction.dismiss();
    vi.advanceTimersByTime(1_000);
    expect(interaction.getState().list).toBe("closed");

    restOnTick(5);
    interaction.dismiss();
    expect(interaction.getState()).toEqual({ attentionTick: null, list: "closed" });
  });

  it("closes a list the keyboard opened, after a jump took the last one from under the pointer", () => {
    restOnTick(5);
    interaction.leaveRail();
    interaction.enterList();
    interaction.finishJump();

    interaction.focusTick(5);
    interaction.blurTick(5);
    vi.advanceTimersByTime(CLOSE_GRACE_MS);
    expect(interaction.getState().list).toBe("closed");
  });

  it("closes when the conversation shrinks back to one tick per prompt", () => {
    restOnTick(5);
    interaction.setOpensList(false);
    expect(interaction.getState()).toEqual({ attentionTick: null, list: "closed" });
  });
});

it("notifies only when the state changes", () => {
  const seen: Array<number | null> = [];
  interaction.subscribe(() => seen.push(interaction.getState().attentionTick));
  restOnTick(2);
  interaction.enterTick(2);
  interaction.dismiss();
  interaction.dismiss();
  expect(seen).toEqual([2, null]);
});
