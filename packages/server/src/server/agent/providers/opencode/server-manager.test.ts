import pino from "pino";
import { beforeEach, expect, test, vi } from "vitest";
import type {
  ManagedProcessRecord,
  ManagedProcessRegistry,
} from "../../../managed-processes/managed-processes.js";

function createCapturingLogger() {
  const lines: string[] = [];
  const logger = pino(
    { level: "debug" },
    {
      write(chunk: string) {
        lines.push(chunk);
      },
    },
  );
  return { logger, lines };
}

beforeEach(() => {
  // The manager is a process-wide singleton; load a fresh module for each test.
  vi.resetModules();
});

test("settings mismatch warning records which settings differ without logging their values", async () => {
  const { OpenCodeServerManager } = await import("./server-manager.js");
  const { logger, lines } = createCapturingLogger();

  const first = OpenCodeServerManager.getInstance(logger, {
    command: { mode: "default" },
    env: { OPENAI_API_KEY: "sk-first-secret-value", SHARED_FLAG: "same" },
  });
  const second = OpenCodeServerManager.getInstance(logger, {
    command: { mode: "default" },
    env: {
      OPENAI_API_KEY: "sk-second-secret-value",
      SHARED_FLAG: "same",
      ANTHROPIC_API_KEY: "sk-ant-third-secret-value",
    },
  });

  expect(second).toBe(first);
  const warnings = lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter(
      (entry) =>
        entry.msg === "OpenCode server manager already initialized with different runtime settings",
    );
  expect(warnings).toHaveLength(1);

  const output = lines.join("");
  expect(output).not.toContain("sk-first-secret-value");
  expect(output).not.toContain("sk-second-secret-value");
  expect(output).not.toContain("sk-ant-third-secret-value");

  const [warning] = warnings;
  expect(warning.differingFields).toEqual(["env"]);
  expect(warning.differingEnvKeys).toEqual(["ANTHROPIC_API_KEY", "OPENAI_API_KEY"]);
  expect(warning.existingRuntimeSettingsFingerprint).toMatch(/^[0-9a-f]{12}$/);
  expect(warning.requestedRuntimeSettingsFingerprint).toMatch(/^[0-9a-f]{12}$/);
  expect(warning.existingRuntimeSettingsFingerprint).not.toBe(
    warning.requestedRuntimeSettingsFingerprint,
  );
});

test.runIf(process.platform === "linux")(
  "records managed server pid asynchronously when the Linux proxy process launcher is active",
  async () => {
    const { setProcessSpawnBackend } = await import("@getpaseo/plugin/internal/process-backend");
    const { createProcessLauncher } = await import("../../../../process-launcher/index.js");
    const { OpenCodeServerManager } = await import("./server-manager.js");
    const { logger } = createCapturingLogger();

    const recorded: ManagedProcessRecord[] = [];
    const removed: string[] = [];
    let notifyRecorded: (() => void) | null = null;
    const recordedOnce = new Promise<void>((resolve) => {
      notifyRecorded = resolve;
    });
    const fakeManagedProcesses: ManagedProcessRegistry = {
      record: async (input) => {
        const entry: ManagedProcessRecord = {
          ...input,
          id: `proc-${recorded.length + 1}`,
          metadata: input.metadata ?? {},
          identity: { commandLine: null, startedAt: null },
          createdAt: new Date().toISOString(),
        };
        recorded.push(entry);
        notifyRecorded?.();
        return entry;
      },
      remove: async (id) => {
        removed.push(id);
      },
      list: async () => [...recorded],
      reapStale: async () => ({
        checked: 0,
        dead: 0,
        mismatched: 0,
        removed: 0,
        terminated: 0,
        errors: [],
      }),
    };

    const launcher = createProcessLauncher({ mode: "proxy" });
    await launcher.start();
    setProcessSpawnBackend(launcher);

    const manager = new OpenCodeServerManager({
      logger,
      managedProcesses: fakeManagedProcesses,
      portAllocator: async () => 43_210,
      resolveCommandPrefix: async () => ({
        command: process.execPath,
        args: [
          "-e",
          "console.log('opencode listening on http://127.0.0.1:43210'); setInterval(() => {}, 10000);",
        ],
      }),
      createEventSource: () => ({
        ready: Promise.resolve(),
        subscribe: () => () => undefined,
        close: async () => undefined,
      }),
    });

    try {
      const lease = await manager.acquireCurrent();
      await recordedOnce;
      expect(recorded).toHaveLength(1);
      expect(recorded[0]?.pid).toBeGreaterThan(0);
      await lease.release();
      await manager.shutdown();
      expect(removed).toEqual(["proc-1"]);
    } finally {
      await manager.shutdown();
      setProcessSpawnBackend(null);
      await launcher.close();
    }
  },
);
