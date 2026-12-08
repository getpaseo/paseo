import { expect, test } from "vitest";
import {
  backgroundWorkPillBucket,
  backgroundWorkText,
  isScheduledBackgroundWork,
} from "./presentation";

test("shows descriptions and commands once, with useful fallbacks", () => {
  expect(
    backgroundWorkText({ description: "Watch build", command: "tail -f build.log" }, "Monitor"),
  ).toEqual({ title: "Watch build", command: "tail -f build.log" });
  expect(backgroundWorkText({ description: null, command: "sleep 10" }, "Shell")).toEqual({
    title: "sleep 10",
    command: null,
  });
  expect(backgroundWorkText({ description: "sleep 10", command: "sleep 10" }, "Shell")).toEqual({
    title: "sleep 10",
    command: null,
  });
  expect(backgroundWorkText({ description: null }, "Shell")).toEqual({
    title: "Shell",
    command: null,
  });
});

test("shows the pill as running only during a turn and as waiting only on counted work", () => {
  expect(backgroundWorkPillBucket({ turnRunning: true, waiting: false })).toBe("running");
  expect(backgroundWorkPillBucket({ turnRunning: true, waiting: true })).toBe("running");
  expect(backgroundWorkPillBucket({ turnRunning: false, waiting: true })).toBe("waiting");
  // An idle agent that only has heartbeats is not waiting on anything.
  expect(backgroundWorkPillBucket({ turnRunning: false, waiting: false })).toBeNull();
});

test("treats heartbeats as scheduled, not running, work", () => {
  expect(isScheduledBackgroundWork({ kind: "heartbeat" })).toBe(true);
  expect(isScheduledBackgroundWork({ kind: "shell" })).toBe(false);
  expect(isScheduledBackgroundWork({ kind: "monitor" })).toBe(false);
});
