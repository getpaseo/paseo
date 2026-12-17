import { execFile as nodeExecFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";
import { isLibuvPosixSpawnSupported } from "./index.js";

const execFileAsync = promisify(nodeExecFile);

const shouldRunBenchmark =
  process.platform === "linux" &&
  !isLibuvPosixSpawnSupported() &&
  os.totalmem() >= 4 * 1024 * 1024 * 1024;

interface BenchmarkReport {
  readonly parentRssMiB: number;
  readonly helperRssMiB: number;
  readonly directMedianMs: number;
  readonly directMaxMs: number;
  readonly proxyMedianMs: number;
  readonly proxyMaxMs: number;
  readonly parallel50TotalMs: number;
}

describe.runIf(shouldRunBenchmark)("ProcessLauncher large-RSS Linux benchmark", () => {
  test("eliminates multi-GB Linux fork() main-thread stall while keeping helper RSS tiny", async () => {
    const indexUrl = pathToFileURL(path.resolve(import.meta.dirname, "index.ts")).href;

    // Run the 1.5 GiB RSS allocation inside a short-lived child process so the Vitest worker
    // itself never bloats and Linux reclaims 100% of pages immediately when the child exits.
    const script = `
        import fs from "node:fs";
        import { performance } from "node:perf_hooks";
        const { createProcessLauncher } = await import(${JSON.stringify(indexUrl)});

        function median(values) {
          const sorted = [...values].sort((a, b) => a - b);
          return sorted[Math.floor(sorted.length / 2)];
        }

        function readRssMiB(pid) {
          const statm = fs.readFileSync("/proc/" + pid + "/statm", "utf8").trim().split(/\\s+/);
          const pages = Number(statm[1]);
          return Math.round((pages * 4096) / (1024 * 1024));
        }

        // Start the proxy helper while RSS is still small (~50 MB), matching daemon bootstrap.
        const proxyLauncher = createProcessLauncher({ mode: "proxy" });
        const directLauncher = createProcessLauncher({ mode: "direct" });
        await proxyLauncher.start();

        // Warm up both paths once before allocating.
        await proxyLauncher.execFile("/bin/true", []);
        await directLauncher.execFile("/bin/true", []);

        // Allocate and fault in 1.5 GiB of real resident memory (touch every 4 KiB page so kernel PTEs exist).
        const chunkCount = 24;
        const chunkBytes = 64 * 1024 * 1024; // 64 MiB * 24 = 1536 MiB (1.5 GiB)
        const buffers = [];
        for (let c = 0; c < chunkCount; c += 1) {
          const buf = Buffer.allocUnsafe(chunkBytes);
          for (let offset = 0; offset < chunkBytes; offset += 4096) {
            buf[offset] = (c + offset) & 0xff;
          }
          buffers.push(buf);
        }

        const parentRssMiB = Math.round(process.memoryUsage().rss / (1024 * 1024));

        async function measureSyncSpawnMs(launcher, count) {
          const durations = [];
          for (let i = 0; i < count; i += 1) {
            const t0 = performance.now();
            const child = launcher.spawn("/bin/true", [], { stdio: ["ignore", "pipe", "pipe"] });
            const syncMs = performance.now() - t0;
            durations.push(syncMs);
            await new Promise((resolve, reject) => {
              child.once("error", reject);
              child.once("close", () => resolve());
            });
          }
          return durations;
        }

        const directDurations = await measureSyncSpawnMs(directLauncher, 20);
        const proxyDurations = await measureSyncSpawnMs(proxyLauncher, 20);

        // Measure 50 parallel piped spawns producing 100 KB stdout each.
        const parallelStart = performance.now();
        await Promise.all(
          Array.from({ length: 50 }, async () => {
            const { stdout } = await proxyLauncher.execFile("head", ["-c", "102400", "/dev/zero"], {
              maxBuffer: 256 * 1024,
            });
            if (stdout.length !== 102400) {
              throw new Error("Unexpected parallel stdout length: " + stdout.length);
            }
          }),
        );
        const parallel50TotalMs = performance.now() - parallelStart;

        const helperRssMiB = readRssMiB(proxyLauncher.helperPid);
        await proxyLauncher.close();

        // Keep reference alive past measurement so V8 cannot GC buffers early.
        if (buffers.length !== chunkCount) throw new Error("unexpected");

        process.stdout.write(JSON.stringify({
          parentRssMiB,
          helperRssMiB,
          directMedianMs: Number(median(directDurations).toFixed(3)),
          directMaxMs: Number(Math.max(...directDurations).toFixed(3)),
          proxyMedianMs: Number(median(proxyDurations).toFixed(3)),
          proxyMaxMs: Number(Math.max(...proxyDurations).toFixed(3)),
          parallel50TotalMs: Number(parallel50TotalMs.toFixed(1)),
        }));
      `;

    const { stdout } = await execFileAsync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      {
        timeout: 60_000,
        maxBuffer: 1024 * 1024,
      },
    );

    const report = JSON.parse(stdout.trim()) as BenchmarkReport;

    // Verify real multi-GB page tables were actually populated.
    expect(report.parentRssMiB).toBeGreaterThanOrEqual(1_400);
    // Helper process remains tiny (~25-55 MiB) regardless of daemon RSS.
    expect(report.helperRssMiB).toBeLessThan(80);
    // Direct fork() stalls main thread for tens of milliseconds at 1.5 GiB RSS;
    // proxy spawn returns in < 2 ms median (typically ~0.1-0.4 ms).
    expect(report.proxyMedianMs).toBeLessThan(2.0);
    expect(report.directMedianMs).toBeGreaterThan(report.proxyMedianMs * 5);
    // 50 parallel 100 KB piped spawns complete briskly via direct Unix sockets.
    expect(report.parallel50TotalMs).toBeLessThan(10_000);
  }, 60_000);
});
