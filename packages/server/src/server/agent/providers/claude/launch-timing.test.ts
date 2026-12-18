import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, test } from "vitest";
import { ClaudeTurnTiming } from "./launch-timing.js";

const init = { type: "system", subtype: "init" } as unknown as SDKMessage;
const streamEvent = { type: "stream_event" } as unknown as SDKMessage;
const assistant = { type: "assistant" } as unknown as SDKMessage;

function fakeClock(): { now: () => number; advance: (ms: number) => void } {
  let time = 1_000;
  return {
    now: () => time,
    advance: (ms) => {
      time += ms;
    },
  };
}

describe("Claude turn timing", () => {
  test("a cold turn reports the launch phases and the time to first output", () => {
    const clock = fakeClock();
    const timing = new ClaudeTurnTiming(clock.now);

    timing.turnStarted("turn-1");
    clock.advance(5);
    timing.launchStarted();
    clock.advance(20);
    timing.markLaunch("optionsBuilt");
    clock.advance(30);
    timing.markLaunch("spawned");
    clock.advance(4_000);
    expect(timing.observe(init, "turn-1")).toBeNull();
    clock.advance(1_500);

    expect(timing.observe(streamEvent, "turn-1")).toEqual({
      turnId: "turn-1",
      firstOutputMs: 5_555,
      launch: {
        startedAfterTurnMs: 5,
        optionsBuiltMs: 20,
        spawnedMs: 50,
        initMs: 4_050,
        firstOutputMs: 5_550,
      },
    });
  });

  test("a warm turn reports only its time to first output, once", () => {
    const clock = fakeClock();
    const timing = new ClaudeTurnTiming(clock.now);
    timing.turnStarted("turn-1");
    timing.launchStarted();
    timing.observe(init, "turn-1");
    timing.observe(streamEvent, "turn-1");

    timing.turnStarted("turn-2");
    clock.advance(700);

    expect(timing.observe(assistant, "turn-2")).toEqual({ turnId: "turn-2", firstOutputMs: 700 });
    expect(timing.observe(streamEvent, "turn-2")).toBeNull();
  });

  test("a launch started before any turn is reported with the first turn", () => {
    const clock = fakeClock();
    const timing = new ClaudeTurnTiming(clock.now);
    timing.launchStarted();
    clock.advance(3_000);
    timing.observe(init, null);
    clock.advance(2_000);

    timing.turnStarted("turn-1");
    clock.advance(800);

    expect(timing.observe(streamEvent, "turn-1")).toEqual({
      turnId: "turn-1",
      firstOutputMs: 800,
      launch: { startedAfterTurnMs: -5_000, initMs: 3_000, firstOutputMs: 5_800 },
    });
  });

  test("output after the turn ended is not reported as its first output", () => {
    const timing = new ClaudeTurnTiming(fakeClock().now);
    timing.turnStarted("turn-1");
    timing.launchStarted();

    expect(timing.observe(streamEvent, null)).toBeNull();
  });
});
