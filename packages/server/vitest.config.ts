import path from "node:path";
import { defineConfig } from "vitest/config";

const isWindows = process.platform === "win32";
const ciMaxWorkers = isWindows ? 2 : "100%";

export default defineConfig({
  resolve: {
    alias: {
      "@server": path.resolve(__dirname, "./src"),
    },
  },
  test: {
    // Fake-timer suites freeze p-throttle's clock, so a real per-second cap deadlocks them.
    env: {
      PASEO_GIT_MAX_PROCESSES_PER_SECOND: "10000",
    },
    testTimeout: 30000,
    hookTimeout: 60000,
    globals: true,
    environment: "node",
    setupFiles: [path.resolve(__dirname, "./src/test-utils/vitest-setup.ts")],
    pool: "forks",
    fileParallelism: false,
    // On 4-CPU CI runners: non-Windows uses 100% of cores; Windows caps at 2 fork workers
    // so 2 vCPUs remain free for spawned git/daemon/ConPTY/OS I/O. CLI --maxWorkers overrides this.
    maxWorkers: process.env.CI ? ciMaxWorkers : undefined,
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/.claude/**",
      "**/.dev/**",
      ...(isWindows ? ["**/*.posix.test.ts"] : []),
    ],
  },
});
