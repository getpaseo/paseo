import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { FirstStatusHold, SIGN_IN_COMMAND_HOLD_MS } from "./first-status-hold.js";

describe("first status hold", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("a dropped hold releases nothing and keeps nothing back", async () => {
    const released: string[][] = [];
    const hold = new FirstStatusHold({
      reads: () => [new Promise<void>(() => {})],
      release: (providers) => released.push(providers),
    });
    hold.hold(["work"]);
    expect(hold.holding).toBe(true);

    hold.drop();
    await vi.advanceTimersByTimeAsync(SIGN_IN_COMMAND_HOLD_MS);

    expect(released).toEqual([]);
    expect(hold.holding).toBe(false);
  });
});
