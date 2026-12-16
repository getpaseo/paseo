import pino from "pino";
import { beforeEach, expect, test, vi } from "vitest";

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
