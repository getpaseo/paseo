import { expect, test } from "vitest";
import { cpuUsagePercent, linuxMemoryUsagePercent, volumeUsage } from "./host-resources.js";

test("system storage uses free blocks and excludes invalid or unavailable volumes", () => {
  const disk = { blocks: 100, bfree: 25, bsize: 4096 };
  expect(volumeUsage(disk)).toEqual({ usedBytes: 307200, totalBytes: 409600 });
  expect(volumeUsage({ ...disk, bfree: 0 })?.usedBytes).toBe(409600);
  expect(volumeUsage({ ...disk, bfree: 100 })?.usedBytes).toBe(0);
  for (const invalid of [
    { blocks: 0 },
    { bsize: 0 },
    { bfree: -1 },
    { bfree: 101 },
    { blocks: NaN },
  ]) {
    expect(volumeUsage({ ...disk, ...invalid })).toBeUndefined();
  }
});

test("CPU usage is busy time across all cores over the sample interval", () => {
  const before = { idle: 5_000, total: 10_000, count: 4 };
  expect(cpuUsagePercent(before, { idle: 5_750, total: 11_000, count: 4 })).toBe(25);
  expect(cpuUsagePercent(before, { idle: 6_000, total: 11_000, count: 4 })).toBe(0);
  expect(cpuUsagePercent(before, { idle: 5_000, total: 11_000, count: 4 })).toBe(100);
  expect(cpuUsagePercent(before, before)).toBeNull();
  expect(cpuUsagePercent(before, { idle: 5_750, total: 11_000, count: 5 })).toBeNull();
});

test("Linux RAM usage discounts reclaimable pages and handles missing counters", () => {
  expect(
    linuxMemoryUsagePercent("MemTotal: 4000 kB\nMemFree: 80 kB\nMemAvailable: 1000 kB\n"),
  ).toBe(75);
  expect(linuxMemoryUsagePercent("MemTotal: 4000 kB\nMemFree: 80 kB\n")).toBeNull();
  expect(linuxMemoryUsagePercent("MemTotal: 0 kB\nMemAvailable: 1000 kB\n")).toBeNull();
});
