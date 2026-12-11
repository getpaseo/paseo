import { expect, test } from "vitest";
import { backgroundWorkCount, backgroundWorkText, listedBackgroundWork } from "./presentation";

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

const heartbeat = { kind: "heartbeat" };
const watch = { kind: "monitor" };

test("keeps a PR watch listed and leaves heartbeats to their own pill", () => {
  expect(listedBackgroundWork([heartbeat, watch])).toEqual([watch]);
});

test("counts the list once it has arrived, whatever the agent's summary says", () => {
  // A daemon that does not count PR watches as running.
  const summary = { count: 1, runningCount: 0 };
  expect(backgroundWorkCount({ listed: [watch], status: "ready", summary })).toBe(1);
  expect(backgroundWorkCount({ listed: [], status: "ready", summary })).toBe(0);
});

test("before the list arrives, counts only work that cannot be a heartbeat", () => {
  const waiting = { count: 2, runningCount: 0 };
  expect(backgroundWorkCount({ listed: null, status: "loading", summary: waiting })).toBe(0);
  expect(backgroundWorkCount({ listed: null, status: "loading", summary: { count: 2 } })).toBe(2);
});

test("keeps the pill, and so Retry, when the list fails to load", () => {
  const summary = { count: 1, runningCount: 0 };
  expect(backgroundWorkCount({ listed: null, status: "error", summary })).toBe(1);
});
