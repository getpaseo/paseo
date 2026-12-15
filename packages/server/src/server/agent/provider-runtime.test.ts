import { afterEach, describe, expect, test, vi } from "vitest";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { createAgentProviderRuntime } from "./provider-runtime.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("agent provider runtime", () => {
  test("owns idempotent shutdown", async () => {
    const runtime = await createAgentProviderRuntime({
      paseoHome: "/tmp/paseo-provider-runtime-test",
      logger: createTestLogger(),
      snapshotManager: {},
    });
    runtime.setPaseoToolCatalogFactory(() => ({ tools: new Map() }) as never);
    await Promise.all([runtime.shutdown(), runtime.shutdown()]);
    expect(runtime.snapshotManager.getAgentManagerProviderState().clients).not.toHaveProperty(
      "opencode",
    );
  });
});
