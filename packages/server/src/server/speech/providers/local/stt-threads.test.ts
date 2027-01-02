import { describe, expect, it } from "vitest";

import { defaultLocalSttThreads, resolveLocalSttThreads } from "./stt-threads.js";

describe("defaultLocalSttThreads", () => {
  it.each([
    [1, 1],
    [2, 2],
    [4, 2],
    [6, 3],
    [8, 4],
    [12, 4],
    [64, 4],
  ])("uses %i cores -> %i threads", (cores, threads) => {
    expect(defaultLocalSttThreads(cores)).toBe(threads);
  });
});

describe("resolveLocalSttThreads", () => {
  it("uses PASEO_LOCAL_STT_THREADS when it is a positive integer", () => {
    expect(
      resolveLocalSttThreads({ env: { PASEO_LOCAL_STT_THREADS: "6" }, availableParallelism: 12 }),
    ).toBe(6);
  });

  it.each(["", "0", "-2", "two", "1.5"])("ignores PASEO_LOCAL_STT_THREADS=%j", (value) => {
    expect(
      resolveLocalSttThreads({ env: { PASEO_LOCAL_STT_THREADS: value }, availableParallelism: 12 }),
    ).toBe(4);
  });
});
