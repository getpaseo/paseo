import { afterEach, describe, expect, test, vi } from "vitest";

import { createTempDir } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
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

  test("gives the built-in Claude and Codex providers their instance settings", async () => {
    vi.spyOn(OpenCodeBridge.prototype, "start").mockResolvedValue();
    vi.spyOn(OpenCodeBridge.prototype, "close").mockResolvedValue();
    const disabled = ["claude", "codex", "copilot", "opencode", "pi", "omp"];
    const runtime = await createAgentProviderRuntime({
      paseoHome: await createTempDir("provider-runtime-"),
      logger: createTestLogger(),
      snapshotManager: {
        providerOverrides: Object.fromEntries(disabled.map((id) => [id, { enabled: false }])),
      },
    });

    const listed = await runtime.snapshotManager.listProviders({ wait: true });
    await runtime.shutdown();

    const configurable = listed.filter((entry) => entry.instanceSettings);
    expect(configurable.map((entry) => entry.provider).sort()).toEqual(["claude", "codex"]);
  });

  test("closes the bridge when startup fails", async () => {
    vi.spyOn(OpenCodeBridge.prototype, "start").mockRejectedValue(new Error("startup failed"));
    const close = vi.spyOn(OpenCodeBridge.prototype, "close").mockResolvedValue();

    await expect(
      createAgentProviderRuntime({
        paseoHome: "/tmp/paseo-provider-runtime-test",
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
