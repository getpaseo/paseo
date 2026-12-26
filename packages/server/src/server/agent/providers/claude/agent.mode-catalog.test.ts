import { expect, test, vi } from "vitest";

import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { buildProviderRegistry } from "../../provider-registry.js";
import { ClaudeAgentClient } from "./agent.js";

const hostedEnvironments = [
  { transport: "Bedrock", env: { CLAUDE_CODE_USE_BEDROCK: "1" } },
  { transport: "Vertex", env: { CLAUDE_CODE_USE_VERTEX: "true" } },
];

test.skipIf(typeof process.getuid !== "function").each(hostedEnvironments)(
  "uses the hosted default when root creation requests bypass on $transport",
  ({ env }) => {
    const uid = vi.spyOn(process, "getuid").mockReturnValue(0);
    try {
      const { claude } = buildProviderRegistry(createTestLogger(), {
        runtimeSettings: { claude: { env } },
      });
      const resolved = claude.resolveCreateConfig({
        provider: "claude",
        requestedMode: "bypassPermissions",
        providerOptions: undefined,
        parent: null,
        unattended: false,
        availableModes: [
          { id: "default", label: "Default" },
          { id: "auto", label: "Auto" },
        ],
      });

      expect(resolved.modeId).toBe("default");
    } finally {
      uid.mockRestore();
    }
  },
);

test.skipIf(typeof process.getuid !== "function").each([
  {
    uid: 1000,
    requestedMode: "bypassPermissions",
    modes: ["bypassPermissions"],
    expected: "bypassPermissions",
  },
  {
    uid: 0,
    requestedMode: "bypassPermissions",
    modes: ["default", "acceptEdits", "auto"],
    expected: "auto",
  },
  { uid: 0, requestedMode: "bypass", modes: ["default", "acceptEdits"], expected: "acceptEdits" },
])("uses $expected for $requestedMode at UID $uid", ({ uid, requestedMode, modes, expected }) => {
  const getuid = vi.spyOn(process, "getuid").mockReturnValue(uid);
  try {
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      runtimeSettings: { env: { CLAUDE_CODE_USE_BEDROCK: "0", CLAUDE_CODE_USE_VERTEX: "0" } },
    });
    const resolved = client.resolveCreateConfig({
      provider: "claude",
      requestedMode,
      providerOptions: undefined,
      parent: null,
      unattended: false,
      availableModes: modes.map((id) => ({ id, label: id })),
    });

    expect(resolved.modeId).toBe(expected);
  } finally {
    getuid.mockRestore();
  }
});

test.each(hostedEnvironments)(
  "offers Auto mode on $transport while preserving its default mode",
  async ({ env }) => {
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      runtimeSettings: { env },
      resolveVersion: async () => "2.1.263",
      discoverModels: async () => ({ models: [] }),
    });

    const catalog = await client.fetchCatalog({ cwd: process.cwd() });

    expect(catalog.modes?.map((mode) => mode.id)).toContain("auto");
    expect(catalog.defaultModeId).toBe("default");
  },
);

test.each(hostedEnvironments)(
  "passes an explicit Auto selection on $transport to Claude Code",
  async ({ env }) => {
    const sdkError = new Error("Claude Code rejected this request");
    let requestedMode: string | undefined;
    let requestedEnv: NodeJS.ProcessEnv | undefined;
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      runtimeSettings: { env },
      resolveBinary: async () => "/test/claude",
      queryFactory: ({ options }) => {
        requestedMode = options.permissionMode;
        requestedEnv = options.env;
        throw sdkError;
      },
    });
    const session = await client.createSession({ provider: "claude", cwd: process.cwd() });

    try {
      await expect(session.setMode("auto")).rejects.toBe(sdkError);
      expect(requestedMode).toBe("auto");
      expect(requestedEnv).toMatchObject(env);
    } finally {
      await session.close();
    }
  },
);
