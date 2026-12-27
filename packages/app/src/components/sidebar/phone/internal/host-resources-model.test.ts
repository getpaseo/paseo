import { expect, test } from "vitest";
import {
  parseHostMonitorResources,
  selectResourceHost,
  storageReadout,
} from "./host-resources-model";

const hosts = [
  { serverId: "first", label: "Mac" },
  { serverId: "second", label: "Linux" },
];

test("the sidebar follows the workspace host and never shows another host's readings for it", () => {
  const statuses = new Map([
    ["first", "online"],
    ["second", "online"],
  ]);
  expect(selectResourceHost(hosts, "second", statuses)).toEqual(hosts[1]);
  expect(selectResourceHost(hosts, null, statuses)).toBeNull();
  statuses.set("second", "offline");
  expect(selectResourceHost(hosts, "second", statuses)).toBeNull();
  expect(selectResourceHost(hosts, null, statuses)).toEqual(hosts[0]);
  statuses.set("first", "connecting");
  expect(selectResourceHost(hosts, null, statuses)).toBeNull();
});

test("Host Monitor exposes only current, valid percentages", () => {
  const sample = { cpuPercent: 0, memoryPercent: 63.5 };
  expect(
    parseHostMonitorResources({
      current: { ...sample, at: 100 },
      history: [{ cpuPercent: 50, memoryPercent: 80 }],
    }),
  ).toEqual(sample);
  expect(parseHostMonitorResources({ current: { ...sample, cpuPercent: -1 } })).toBeNull();
  expect(parseHostMonitorResources({ current: { ...sample, memoryPercent: 101 } })).toBeNull();
  expect(parseHostMonitorResources({ current: { cpuPercent: 100 } })).toBeNull();
  expect(parseHostMonitorResources(null)).toBeNull();
});

test("the system partition is the only disk shown and missing storage never hides the other readings", () => {
  const current = { cpuPercent: 4, memoryPercent: 28 };
  const storage = { usedBytes: 66, totalBytes: 100 };
  const unrelated = { mount: "/data", usedBytes: 5, totalBytes: 20 };
  const disk = { mount: "/", ...storage, device: "private" };
  expect(parseHostMonitorResources({ current, disks: [unrelated, disk] })).toEqual({
    ...current,
    storage,
  });
  for (const disks of [null, [], [unrelated], [{ ...disk, usedBytes: 101 }]]) {
    expect(parseHostMonitorResources({ current, disks })).toEqual(current);
  }
});

test("storage displays decimal capacity, handles local separators and rejects impossible values", () => {
  expect(storageReadout({ usedBytes: 52.5e9, totalBytes: 200e9 }, "en")).toEqual({
    percentage: 26.25,
    capacity: "52.5 / 200 GB",
  });
  expect(storageReadout({ usedBytes: 500e9, totalBytes: 1e12 }, "tr")?.capacity).toBe("0,5 / 1 TB");
  expect(storageReadout({ usedBytes: 0, totalBytes: 100 })?.percentage).toBe(0);
  expect(storageReadout({ usedBytes: 1, totalBytes: 0 })).toBeNull();
  expect(storageReadout({ usedBytes: 102, totalBytes: 100 })).toBeNull();
  expect(storageReadout(undefined)).toBeNull();
});
