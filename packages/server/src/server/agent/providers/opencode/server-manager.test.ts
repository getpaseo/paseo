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
  // Give each test an empty provider registry.
  vi.resetModules();
});

test("shares legacy servers only for equivalent provider settings", async () => {
  const { OpenCodeServerManager } = await import("./server-manager.js");
  const { logger } = createCapturingLogger();
  const first = OpenCodeServerManager.getInstance(logger, { env: { PATH: "first", HOME: "home" } });
  const second = OpenCodeServerManager.getInstance(logger, {
    env: { PATH: "second", HOME: "home" },
  });
  expect(second).not.toBe(first);
  expect(OpenCodeServerManager.getInstance(logger, { env: { HOME: "home", PATH: "first" } })).toBe(
    first,
  );
  await first.shutdown();
  await second.shutdown();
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
