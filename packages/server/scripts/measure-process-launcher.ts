import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { createProcessLauncher, type ProcessLauncher } from "../src/process-launcher/index.js";

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

async function readRssMiB(pid: number): Promise<number> {
  const statm = (await readFile(`/proc/${pid}/statm`, "utf8")).trim().split(/\s+/);
  const pages = Number(statm[1]);
  return Math.round((pages * 4096) / (1024 * 1024));
}

async function measureSyncSpawnMs(launcher: ProcessLauncher, count: number): Promise<number[]> {
  const durations: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const startedAt = performance.now();
    const child = launcher.spawn("/bin/true", [], { stdio: ["ignore", "pipe", "pipe"] });
    durations.push(performance.now() - startedAt);
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", () => resolve());
    });
  }
  return durations;
}

async function main(): Promise<void> {
  if (process.platform !== "linux") {
    console.error(
      "This benchmark measures Linux fork() page-table copy overhead and requires Linux.",
    );
    process.exitCode = 1;
    return;
  }

  // Start the proxy helper while RSS is still small (~50 MiB), matching daemon bootstrap.
  const proxyLauncher = createProcessLauncher({ mode: "proxy" });
  const directLauncher = createProcessLauncher({ mode: "direct" });
  await proxyLauncher.start();

  try {
    await proxyLauncher.execFile("/bin/true", []);
    await directLauncher.execFile("/bin/true", []);

    // Allocate and fault in 1.5 GiB of real resident memory (touch every 4 KiB page so kernel PTEs exist).
    const chunkCount = 24;
    const chunkBytes = 64 * 1024 * 1024;
    const buffers: Buffer[] = [];
    for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
      const buffer = Buffer.allocUnsafe(chunkBytes);
      for (let offset = 0; offset < chunkBytes; offset += 4096) {
        buffer[offset] = (chunkIndex + offset) & 0xff;
      }
      buffers.push(buffer);
    }

    const parentRssMiB = Math.round(process.memoryUsage().rss / (1024 * 1024));
    const directDurations = await measureSyncSpawnMs(directLauncher, 25);
    const proxyDurations = await measureSyncSpawnMs(proxyLauncher, 25);

    const parallelStart = performance.now();
    await Promise.all(
      Array.from({ length: 50 }, async () => {
        const { stdout } = await proxyLauncher.execFile("head", ["-c", "102400", "/dev/zero"], {
          maxBuffer: 256 * 1024,
        });
        if (stdout.length !== 102400) {
          throw new Error(`Unexpected parallel stdout length: ${stdout.length}`);
        }
      }),
    );
    const parallel50TotalMs = performance.now() - parallelStart;

    const helperPid = proxyLauncher.helperPid;
    if (helperPid === null) {
      throw new Error("Proxy launcher helper was not running after benchmark");
    }
    const helperRssMiB = await readRssMiB(helperPid);

    // Keep buffers referenced past measurement so V8 cannot reclaim them early.
    if (buffers.length !== chunkCount) {
      throw new Error("Unexpected buffer count");
    }

    const directMedianMs = median(directDurations);
    const proxyMedianMs = median(proxyDurations);
    const report = {
      nodeVersion: process.version,
      uvVersion: process.versions.uv,
      parentRssMiB,
      helperRssMiB,
      directMedianMs: Number(directMedianMs.toFixed(3)),
      directMaxMs: Number(Math.max(...directDurations).toFixed(3)),
      proxyMedianMs: Number(proxyMedianMs.toFixed(3)),
      proxyMaxMs: Number(Math.max(...proxyDurations).toFixed(3)),
      speedupX: Number((directMedianMs / proxyMedianMs).toFixed(1)),
      parallel50TotalMs: Number(parallel50TotalMs.toFixed(1)),
    };
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await proxyLauncher.close();
  }
}

await main();
