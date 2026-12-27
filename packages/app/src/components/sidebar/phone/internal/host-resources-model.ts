import { z } from "zod";
import type { DaemonGetHostResourcesResponse } from "@getpaseo/protocol/messages";
import type { HostProfile } from "@/types/host-connection";

export type HostResources = Omit<DaemonGetHostResourcesResponse["payload"], "requestId">;
type ResourceHost = Pick<HostProfile, "serverId" | "label">;

/** Never substitute another machine's readings when the current workspace goes offline. */
export function selectResourceHost(
  hosts: readonly ResourceHost[],
  routeHostId: string | null,
  statuses: ReadonlyMap<string, string>,
): ResourceHost | null {
  const online = hosts.filter((host) => statuses.get(host.serverId) === "online");
  if (routeHostId) return online.find((host) => host.serverId === routeHostId) ?? null;
  return online.length === 1 ? online[0] : null;
}

// COMPAT(hostResources): added in v0.23.0, remove after 2027-06-26.
// The optional Host Monitor plugin also returns history and unrelated mounts.
const percent = z.number().min(0).max(100);
const hostStats = z.object({
  current: z.object({ cpuPercent: percent, memoryPercent: percent }),
  disks: z.array(z.unknown()).catch([]),
});
const systemDisk = z.object({
  mount: z.literal("/"),
  totalBytes: z.number().positive(),
  usedBytes: z.number().nonnegative(),
});

export function parseHostMonitorResources(output: unknown): HostResources | null {
  const parsed = hostStats.safeParse(output);
  if (!parsed.success) return null;
  for (const disk of parsed.data.disks) {
    const root = systemDisk.safeParse(disk);
    if (!root.success || root.data.usedBytes > root.data.totalBytes) continue;
    const { usedBytes, totalBytes } = root.data;
    return { ...parsed.data.current, storage: { usedBytes, totalBytes } };
  }
  return parsed.data.current;
}

/** Match iOS storage units and keep both values on the same scale. */
export function storageReadout(storage: HostResources["storage"], locale?: string) {
  if (!storage) return null;
  const { usedBytes, totalBytes } = storage;
  if (!(Number.isFinite(totalBytes) && totalBytes > 0 && usedBytes >= 0 && usedBytes <= totalBytes))
    return null;
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let unit = 0;
  while (unit < units.length - 1 && totalBytes >= 1000 ** (unit + 1)) unit++;
  const divisor = 1000 ** unit;
  const format = new Intl.NumberFormat(locale, { maximumFractionDigits: unit === 0 ? 0 : 1 });
  return {
    percentage: (usedBytes / totalBytes) * 100,
    capacity: `${format.format(usedBytes / divisor)} / ${format.format(totalBytes / divisor)} ${units[unit]}`,
  };
}
