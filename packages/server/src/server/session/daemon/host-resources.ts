import { readFile, statfs } from "node:fs/promises";
import { cpus, freemem, totalmem } from "node:os";
import { parse } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { DaemonGetHostResourcesResponse } from "@getpaseo/protocol/messages";

type HostResources = Omit<DaemonGetHostResourcesResponse["payload"], "requestId">;
interface CpuTimes {
  idle: number;
  total: number;
  count: number;
}

function readCpuTimes(): CpuTimes {
  const cores = cpus();
  let idle = 0;
  let total = 0;
  for (const core of cores) {
    const times = core.times;
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total, count: cores.length };
}

export function cpuUsagePercent(before: CpuTimes, after: CpuTimes): number | null {
  const elapsed = after.total - before.total;
  const idle = after.idle - before.idle;
  if (before.count !== after.count || elapsed <= 0 || idle < 0 || idle > elapsed) return null;
  return ((elapsed - idle) / elapsed) * 100;
}

async function sampleCpu(): Promise<number | null> {
  const before = readCpuTimes();
  await delay(250);
  return cpuUsagePercent(before, readCpuTimes());
}

function memoryUsagePercent(total: number, available: number): number | null {
  if (!(total > 0 && available >= 0 && available <= total)) return null;
  return ((total - available) / total) * 100;
}

export function linuxMemoryUsagePercent(meminfo: string): number | null {
  const total = /^MemTotal:\s+(\d+) kB$/m.exec(meminfo)?.[1];
  const available = /^MemAvailable:\s+(\d+) kB$/m.exec(meminfo)?.[1];
  return memoryUsagePercent(Number(total), Number(available));
}

async function sampleMemory(): Promise<number | null> {
  if (process.platform === "linux") {
    // MemAvailable includes reclaimable caches. Counting only free pages overstates RAM use.
    const meminfo = await readFile("/proc/meminfo", "utf8").catch(() => null);
    const usage = meminfo === null ? null : linuxMemoryUsagePercent(meminfo);
    if (usage !== null) return usage;
  }
  return memoryUsagePercent(totalmem(), freemem());
}

export function volumeUsage({
  blocks,
  bfree,
  bsize,
}: {
  blocks: number;
  bfree: number;
  bsize: number;
}): HostResources["storage"] {
  // Reserved free blocks do not contain user data. Use bfree, not bavail.
  const totalBytes = blocks * bsize;
  const usedBytes = (blocks - bfree) * bsize;
  if (
    !Number.isFinite(totalBytes) ||
    !Number.isFinite(usedBytes) ||
    totalBytes <= 0 ||
    usedBytes < 0 ||
    usedBytes > totalBytes ||
    bsize <= 0
  )
    return undefined;
  return { usedBytes, totalBytes };
}

async function sampleStorage(): Promise<HostResources["storage"]> {
  // Only the system volume, never a path supplied by a client or a remote workspace.
  const root =
    process.platform === "win32" ? parse(process.env.SystemRoot || "C:\\Windows").root : "/";
  return volumeUsage(await statfs(root));
}

let sample: { started: number; result: Promise<HostResources> } | undefined;

/** Share one short measurement across devices. No sampler runs between requests. */
export function getHostResources(): Promise<HostResources> {
  const started = performance.now();
  if (sample && started - sample.started < 1_000) return sample.result;
  const result = Promise.all([
    sampleCpu().catch(() => null),
    sampleMemory().catch(() => null),
    sampleStorage().catch(() => undefined),
  ]).then(([cpuPercent, memoryPercent, storage]) => ({
    cpuPercent,
    memoryPercent,
    ...(storage ? { storage } : {}),
  }));
  sample = { started, result };
  return result;
}
