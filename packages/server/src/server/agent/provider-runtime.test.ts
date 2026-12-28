import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import { createTempDir } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { openProviderInstanceTestDatabase } from "../test-utils/provider-instance.js";
import { createAgentProviderRuntime } from "./provider-runtime.js";
import { OpenCodeBridge } from "./providers/opencode/bridge.js";
import type { PaseoToolCatalog } from "./tools/types.js";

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
    const runtime = await createAgentProviderRuntime({
      paseoHome: "/tmp/paseo-provider-runtime-test",
      database: openProviderInstanceTestDatabase(),
      logger: createTestLogger(),
      snapshotManager: {},
    });
    const factory = () => emptyCatalog();

    expect(
      runtime.snapshotManager.getAgentManagerProviderState().clients.opencode?.capabilities
        .supportsNativePaseoTools,
    ).toBe(true);
    runtime.setPaseoToolCatalogFactory(factory);
    await Promise.all([runtime.shutdown(), runtime.shutdown()]);

    expect(setManifestCatalogFactory).toHaveBeenCalledOnce();
    expect(setManifestCatalogFactory).toHaveBeenCalledWith(factory);
    expect(close).toHaveBeenCalledOnce();
  });

  test.each([
    { name: "a clean home", legacyFile: undefined },
    { name: "a corrupt leftover provider-secrets.json", legacyFile: "{ not valid json" },
  ])(
    "gives built-in Claude and Codex their instance settings with $name",
    async ({ legacyFile }) => {
      const disabled = ["claude", "codex", "copilot", "opencode", "pi", "omp"];
      const paseoHome = await createTempDir("provider-runtime-");
      if (legacyFile !== undefined) {
        await writeFile(path.join(paseoHome, "provider-secrets.json"), legacyFile);
      }
      const runtime = await createAgentProviderRuntime({
        paseoHome,
        database: openProviderInstanceTestDatabase(),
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
      }
    },
  );

  test("closes the bridge when startup fails", async () => {
    vi.spyOn(OpenCodeBridge.prototype, "start").mockRejectedValue(new Error("startup failed"));
    const close = vi.spyOn(OpenCodeBridge.prototype, "close").mockResolvedValue();

    await expect(
      createAgentProviderRuntime({
        paseoHome: "/tmp/paseo-provider-runtime-test",
        database: openProviderInstanceTestDatabase(),
        logger: createTestLogger(),
        snapshotManager: {},
      }),
    ).rejects.toThrow("startup failed");
    expect(close).toHaveBeenCalledOnce();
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
