import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import { createTempDir } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { openDaemonDatabase } from "../database/index.js";
import { providerInstancesSchema } from "./provider-instances/index.js";
import { createAgentProviderRuntime } from "./provider-runtime.js";
import { OpenCodeBridge } from "./providers/opencode/bridge.js";
import type { PaseoToolCatalog } from "./tools/types.js";

function openTestDatabase() {
  return openDaemonDatabase({
    path: ":memory:",
    modules: [providerInstancesSchema],
    logger: createTestLogger(),
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("agent provider runtime", () => {
  test("owns bridge injection, catalog forwarding, and idempotent shutdown", async () => {
    vi.spyOn(OpenCodeBridge.prototype, "start").mockResolvedValue();
    const setManifestCatalogFactory = vi
      .spyOn(OpenCodeBridge.prototype, "setManifestCatalogFactory")
      .mockImplementation(() => undefined);
    const close = vi.spyOn(OpenCodeBridge.prototype, "close").mockResolvedValue();
    const database = openTestDatabase();
    const runtime = await createAgentProviderRuntime({
      paseoHome: "/tmp/paseo-provider-runtime-test",
      database,
      logger: createTestLogger(),
      snapshotManager: {},
    });
    const factory = () => emptyCatalog();

    try {
      expect(
        runtime.snapshotManager.getAgentManagerProviderState().clients.opencode?.capabilities
          .supportsNativePaseoTools,
      ).toBe(true);
      runtime.setPaseoToolCatalogFactory(factory);
      await Promise.all([runtime.shutdown(), runtime.shutdown()]);
    } finally {
      database.close();
    }

    expect(setManifestCatalogFactory).toHaveBeenCalledOnce();
    expect(setManifestCatalogFactory).toHaveBeenCalledWith(factory);
    expect(close).toHaveBeenCalledOnce();
  });

  test("gives the built-in Claude and Codex providers their instance settings", async () => {
    const disabled = ["claude", "codex", "copilot", "opencode", "pi", "omp"];
    const paseoHome = await createTempDir("provider-runtime-");
    const database = openTestDatabase();
    const runtime = await createAgentProviderRuntime({
      paseoHome,
      database,
      logger: createTestLogger(),
      snapshotManager: {
        providerOverrides: Object.fromEntries(disabled.map((id) => [id, { enabled: false }])),
      },
    });

    try {
      const listed = await runtime.snapshotManager.listProviders({ wait: true });
      const configurable = listed.filter((entry) => entry.instanceSettings);
      expect(configurable.map((entry) => entry.provider)).toEqual(
        expect.arrayContaining(["claude", "codex"]),
      );
    } finally {
      await runtime.shutdown();
      database.close();
    }
  });

  test("ignores a corrupt leftover provider-secrets.json when starting Claude and Codex", async () => {
    const disabled = ["claude", "codex", "copilot", "opencode", "pi", "omp"];
    const paseoHome = await createTempDir("provider-runtime-legacy-");
    await writeFile(path.join(paseoHome, "provider-secrets.json"), "{ not valid json");
    const database = openTestDatabase();
    const runtime = await createAgentProviderRuntime({
      paseoHome,
      database,
      logger: createTestLogger(),
      snapshotManager: {
        providerOverrides: Object.fromEntries(disabled.map((id) => [id, { enabled: false }])),
      },
    });

    try {
      const listed = await runtime.snapshotManager.listProviders({ wait: true });
      expect(
        listed.filter((entry) => entry.instanceSettings).map((entry) => entry.provider),
      ).toEqual(expect.arrayContaining(["claude", "codex"]));
    } finally {
      await runtime.shutdown();
      database.close();
    }
  });

  test("closes the bridge when startup fails", async () => {
    vi.spyOn(OpenCodeBridge.prototype, "start").mockRejectedValue(new Error("startup failed"));
    const close = vi.spyOn(OpenCodeBridge.prototype, "close").mockResolvedValue();
    const database = openTestDatabase();

    try {
      await expect(
        createAgentProviderRuntime({
          paseoHome: "/tmp/paseo-provider-runtime-test",
          database,
          logger: createTestLogger(),
          snapshotManager: {},
        }),
      ).rejects.toThrow("startup failed");
      expect(close).toHaveBeenCalledOnce();
    } finally {
      database.close();
    }
  });
});

function emptyCatalog(): PaseoToolCatalog {
  return {
    tools: new Map(),
    getTool: () => undefined,
    executeTool: async () => {
      throw new Error("Unknown tool");
    },
  };
}
