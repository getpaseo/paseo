import { expect, it } from "vitest";
import { readPromptCacheCountdown } from "./prompt-cache-countdown";

const NOW = Date.parse("2026-01-01T00:00:00.000Z");

function withRemaining(ms: number) {
  return readPromptCacheCountdown(NOW + ms, NOW);
}

it("reads in whole minutes while ten or more remain", () => {
  expect(withRemaining(52 * 60_000 + 30_000)).toEqual({
    state: "minutes",
    minutes: 52,
    changesInMs: 30_001,
  });
  expect(withRemaining(10 * 60_000)).toEqual({ state: "minutes", minutes: 10, changesInMs: 1 });
});

it("reads minutes and seconds once fewer than ten minutes remain", () => {
  expect(withRemaining(10 * 60_000 - 1)).toEqual({
    state: "seconds",
    clock: "10:00",
    urgent: false,
    changesInMs: 999,
  });
  expect(withRemaining(4 * 60_000 + 32_000)).toEqual({
    state: "seconds",
    clock: "4:32",
    urgent: false,
    changesInMs: 1_000,
  });
  expect(withRemaining(4 * 60_000 + 31_400)).toEqual({
    state: "seconds",
    clock: "4:32",
    urgent: false,
    changesInMs: 400,
  });
});

it("turns urgent for the last minute", () => {
  expect(withRemaining(60_001)).toEqual({
    state: "seconds",
    clock: "1:01",
    urgent: false,
    changesInMs: 1,
  });
  expect(withRemaining(60_000)).toEqual({
    state: "seconds",
    clock: "1:00",
    urgent: true,
    changesInMs: 1_000,
  });
  expect(withRemaining(1)).toEqual({
    state: "seconds",
    clock: "0:01",
    urgent: true,
    changesInMs: 1,
  });
});

it("has expired once no time remains", () => {
  expect(withRemaining(0)).toEqual({ state: "expired" });
  expect(withRemaining(-5 * 60_000)).toEqual({ state: "expired" });
});
