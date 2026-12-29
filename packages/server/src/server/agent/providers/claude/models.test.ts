import { ChildProcess } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { invalidateExecutableCache } from "../../../../executable-resolution/executable-resolution.js";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import type { ProviderProfileModel } from "@getpaseo/protocol/provider-config";
import { buildProviderRegistry } from "../../provider-registry.js";
import type { ClaudeModelRefusals } from "./model-access.js";
import { ClaudeAgentClient } from "./agent.js";
import {
  CLAUDE_DISABLED_THINKING_OPTION_ID,
  normalizeClaudeManifestModelId,
  parseClaudeCodeVersion,
} from "./model-manifest.js";
import {
  CLAUDE_DISCOVERY_WAIT_MS,
  type DiscoveredClaudeModel,
  discoverClaudeModels,
} from "./model-discovery.js";
import type { AgentModelDefinition } from "../../agent-sdk-types.js";
import {
  findClaudeModel,
  getClaudeContextWindowMaxTokens,
  getClaudeModels,
  normalizeClaudeRuntimeModelId,
  resolveClaudeCatalogRuntimeModelId,
  resolveClaudeModelCapabilities,
  resolveConfiguredClaudeModel,
  resolveDiscoveredClaudeCatalog,
} from "./models.js";

describe("getClaudeContextWindowMaxTokens", () => {
  it.each([
    ["glm-5.2[1m]", 1_000_000],
    [" glm-5.2[1M] ", 1_000_000],
    ["claude-sonnet-4-6", 200_000],
    ["claude-sonnet-4-6[1m]", 1_000_000],
    ["glm-5.2", undefined],
    ["glm-5.2[1m]-other", undefined],
    [undefined, undefined],
    [null, undefined],
  ])("resolves %s to %s without guessing unknown models", (model, expected) => {
    expect(getClaudeContextWindowMaxTokens(model)).toBe(expected);
  });
});

const createdClaudeConfigDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    createdClaudeConfigDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
  createdClaudeConfigDirs.length = 0;
});

async function createClaudeConfigDir(settings: unknown): Promise<string> {
  const configDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-models-"));
  createdClaudeConfigDirs.push(configDir);
  await fs.writeFile(path.join(configDir, "settings.json"), JSON.stringify(settings, null, 2));
  return configDir;
}

async function createClaudeConfigDirWithRawSettings(settings: string): Promise<string> {
  const configDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-models-"));
  createdClaudeConfigDirs.push(configDir);
  await fs.writeFile(path.join(configDir, "settings.json"), settings);
  return configDir;
}

function createCatalogClient(claudeCodeVersion = "2.1.354"): ClaudeAgentClient {
  return new ClaudeAgentClient({
    logger: createTestLogger(),
    resolveVersion: async () => claudeCodeVersion,
    discoverModels: async () => ({ models: [] }),
  });
}

const FULL_EFFORT = {
  supportsEffort: true,
  supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] as const,
};

function discoveredRow(
  value: string,
  resolvedModel: string | undefined,
  displayName: string,
  extra: Partial<DiscoveredClaudeModel> = {},
): DiscoveredClaudeModel {
  return {
    value,
    ...(resolvedModel !== undefined ? { resolvedModel } : {}),
    displayName,
    description: extra.description ?? "",
    ...extra,
  };
}

describe("getClaudeModels", () => {
  it("returns all claude models", () => {
    const models = getClaudeModels();
    expect(models.map((m) => m.id)).toEqual([
      "claude-opus-5-6",
      "claude-opus-5-5",
      "claude-opus-5",
      "claude-fable-5-2",
      "claude-fable-5-1",
      "claude-fable-5",
      "claude-fable-5[1m]",
      "claude-opus-4-8[1m]",
      "claude-opus-4-8",
      "claude-sonnet-5-6",
      "claude-sonnet-5-5",
      "claude-sonnet-5",
      "claude-sonnet-5[1m]",
      "claude-opus-4-7[1m]",
      "claude-opus-4-7",
      "claude-opus-4-6[1m]",
      "claude-opus-4-6",
      "claude-sonnet-4-6[1m]",
      "claude-sonnet-4-6",
      "claude-haiku-5-5",
      "claude-haiku-4-5",
    ]);
  });

  it("marks exactly one model as default", () => {
    const models = getClaudeModels();
    const defaults = models.filter((m) => m.isDefault);
    expect(defaults).toHaveLength(1);
    expect(defaults[0].id).toBe("claude-opus-5-6");
  });

  it("defines context window sizes in the catalog", () => {
    const contextWindows = new Map(
      getClaudeModels().map((model) => [model.id, model.contextWindowMaxTokens]),
    );

    expect(contextWindows).toEqual(
      new Map([
        ["claude-opus-5-6", 1_000_000],
        ["claude-opus-5-5", 1_000_000],
        ["claude-opus-5", 1_000_000],
        ["claude-fable-5-2", 1_000_000],
        ["claude-fable-5-1", 1_000_000],
        ["claude-fable-5", 1_000_000],
        ["claude-fable-5[1m]", 1_000_000],
        ["claude-opus-4-8[1m]", 1_000_000],
        ["claude-opus-4-8", 200_000],
        ["claude-sonnet-5-6", 1_000_000],
        ["claude-sonnet-5-5", 1_000_000],
        ["claude-sonnet-5", 200_000],
        ["claude-sonnet-5[1m]", 1_000_000],
        ["claude-opus-4-7[1m]", 1_000_000],
        ["claude-opus-4-7", 200_000],
        ["claude-opus-4-6[1m]", 1_000_000],
        ["claude-opus-4-6", 200_000],
        ["claude-sonnet-4-6[1m]", 1_000_000],
        ["claude-sonnet-4-6", 200_000],
        ["claude-haiku-5-5", 1_000_000],
        ["claude-haiku-4-5", 200_000],
      ]),
    );
  });

  it("filters models by their minimum Claude Code version", () => {
    const oldVersionModels = getClaudeModels("2.1.218");
    expect(oldVersionModels.map((model) => model.id)).not.toContain("claude-opus-5");
    expect(oldVersionModels.find((model) => model.isDefault)?.id).toBe("claude-opus-4-8");
    expect(getClaudeModels("2.1.219").map((model) => model.id)).toContain("claude-opus-5");

    expect(getClaudeModels("2.1.168").map((model) => model.id)).not.toContain("claude-fable-5");
    expect(getClaudeModels("2.1.169").map((model) => model.id)).toContain("claude-fable-5");

    expect(getClaudeModels("2.1.279").map((model) => model.id)).not.toContain("claude-opus-5-5");
    expect(getClaudeModels("2.1.279").find((model) => model.isDefault)?.id).toBe("claude-opus-5");
    expect(getClaudeModels("2.1.280").map((model) => model.id)).toContain("claude-opus-5-5");
    expect(getClaudeModels("2.1.280").find((model) => model.isDefault)?.id).toBe("claude-opus-5-5");

    expect(getClaudeModels("2.1.283").map((model) => model.id)).not.toContain("claude-sonnet-5-5");
    expect(getClaudeModels("2.1.284").map((model) => model.id)).toContain("claude-sonnet-5-5");

    expect(getClaudeModels("2.1.353").map((model) => model.id)).not.toContain("claude-opus-5-6");
    expect(getClaudeModels("2.1.353").map((model) => model.id)).not.toContain("claude-sonnet-5-6");
    expect(getClaudeModels("2.1.353").find((model) => model.isDefault)?.id).toBe("claude-opus-5-5");
    expect(getClaudeModels("2.1.354").map((model) => model.id)).toContain("claude-opus-5-6");
    expect(getClaudeModels("2.1.354").map((model) => model.id)).toContain("claude-sonnet-5-6");
    expect(getClaudeModels("2.1.354").find((model) => model.isDefault)?.id).toBe("claude-opus-5-6");
  });

  it("folds previous releases as legacy and keeps the current flagships", () => {
    const current = getClaudeModels()
      .filter((model) => model.isSelectable !== false && model.legacy !== true)
      .map((model) => model.id);
    expect(current).toEqual([
      "claude-opus-5-6",
      "claude-fable-5-2",
      "claude-sonnet-5-6",
      "claude-haiku-5-5",
    ]);
    expect(
      getClaudeModels().filter((model) => model.isSelectable !== false && model.legacy === true),
    ).toHaveLength(16);
  });

  it("never marks the default model legacy on an older Claude Code", () => {
    const opus55Default = getClaudeModels("2.1.353").find((model) => model.isDefault);
    expect(opus55Default?.id).toBe("claude-opus-5-5");
    expect(opus55Default?.legacy).toBeUndefined();
    const defaultModel = getClaudeModels("2.1.279").find((model) => model.isDefault);
    expect(defaultModel?.id).toBe("claude-opus-5");
    expect(defaultModel?.legacy).toBeUndefined();
    expect(getClaudeModels("2.1.218").find((model) => model.isDefault)?.legacy).toBeUndefined();
  });

  it("gates Haiku 5.5 on Claude Code 2.1.293 without changing the default", () => {
    expect(getClaudeModels("2.1.292").map((model) => model.id)).not.toContain("claude-haiku-5-5");
    expect(getClaudeModels("2.1.293").map((model) => model.id)).toContain("claude-haiku-5-5");
    expect(getClaudeModels("2.1.293").find((model) => model.isDefault)?.id).toBe("claude-opus-5-5");
  });

  it("gates Fable 5.2 on Claude Code 2.1.321 without changing the default", () => {
    expect(getClaudeModels("2.1.320").map((model) => model.id)).not.toContain("claude-fable-5-2");
    expect(getClaudeModels("2.1.321").map((model) => model.id)).toContain("claude-fable-5-2");
    expect(getClaudeModels("2.1.321").find((model) => model.isDefault)?.id).toBe("claude-opus-5-5");
  });

  it("derives thinking options from model effort capabilities", () => {
    const models = new Map(getClaudeModels().map((model) => [model.id, model]));

    expect(models.get("claude-opus-5")?.thinkingOptions?.map((option) => option.id)).toEqual([
      CLAUDE_DISABLED_THINKING_OPTION_ID,
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(models.get("claude-sonnet-5")?.thinkingOptions?.map((option) => option.id)).toEqual([
      CLAUDE_DISABLED_THINKING_OPTION_ID,
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(models.get("claude-sonnet-5")?.defaultThinkingOptionId).toBe("high");
    expect(models.get("claude-sonnet-5[1m]")?.thinkingOptions).toEqual(
      models.get("claude-sonnet-5")?.thinkingOptions,
    );

    expect(models.get("claude-opus-4-7")?.thinkingOptions?.map((option) => option.id)).toEqual([
      CLAUDE_DISABLED_THINKING_OPTION_ID,
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(models.get("claude-sonnet-4-6")?.thinkingOptions?.map((option) => option.id)).toEqual([
      CLAUDE_DISABLED_THINKING_OPTION_ID,
      "low",
      "medium",
      "high",
      "max",
    ]);
    expect(models.get("claude-fable-5")?.thinkingOptions?.map((option) => option.id)).not.toContain(
      CLAUDE_DISABLED_THINKING_OPTION_ID,
    );
    expect(
      models.get("claude-fable-5-1")?.thinkingOptions?.map((option) => option.id),
    ).not.toContain(CLAUDE_DISABLED_THINKING_OPTION_ID);
    expect(models.get("claude-haiku-4-5")?.thinkingOptions).toBeUndefined();
  });

  it.each([
    ["claude-opus-5-6", false, "medium"],
    ["claude-opus-5-6-20261221", false, "medium"],
    ["claude-sonnet-5-6", false, "medium"],
    ["claude-sonnet-5-6-20261221", false, "medium"],
    ["claude-opus-5-5", false, "medium"],
    ["claude-opus-5-5-20260401", false, "medium"],
    ["claude-sonnet-5-5", false, "medium"],
    ["claude-sonnet-5-5-20260928", false, "medium"],
    ["claude-opus-5", true, "high"],
    ["claude-opus-5-20260724", true, "high"],
    ["claude-sonnet-5", true, "high"],
    ["claude-sonnet-5[1m]", true, "high"],
    ["claude-sonnet-5-20260101", true, "high"],
    ["claude-fable-5", false, "high"],
    ["claude-fable-5-1", false, "high"],
    ["claude-fable-5-2", false, "medium"],
    ["claude-haiku-5-5", false, "medium"],
    ["claude-haiku-5-5-20261007", false, "medium"],
    ["claude-haiku-4-5", false, undefined],
    ["openrouter/anthropic/claude-opus-4-8", false, undefined],
    [null, false, undefined],
  ])("resolves disabled thinking for model %s", (modelId, supported, fallbackThinkingOptionId) => {
    const capabilities = resolveClaudeModelCapabilities(modelId);
    expect({
      supported: capabilities.supportsThinkingDisabled,
      fallbackThinkingOptionId: capabilities.fallbackThinkingOptionId,
    }).toEqual({
      supported,
      fallbackThinkingOptionId,
    });
  });

  it("returns fresh copies each call", () => {
    const a = getClaudeModels();
    const b = getClaudeModels();
    expect(a).not.toBe(b);
    expect(a[0]).not.toBe(b[0]);
  });
});

const customModelThinkingOptions = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High", isDefault: true },
  { id: "max", label: "Max" },
];
const xhighThinkingOptions = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High", isDefault: true },
  {
    id: "xhigh",
    label: "Extra High",
    metadata: { replacesThinkingOptionId: "ultracode" },
  },
  { id: "max", label: "Max" },
];
const unlistedModelThinkingOptions = [{ id: "off", label: "Off" }, ...xhighThinkingOptions];

describe("ClaudeAgentClient.fetchCatalog", () => {
  beforeEach(() => {
    // Isolate first-party discovery tests from any custom ANTHROPIC_BASE_URL in the host shell.
    vi.stubEnv("ANTHROPIC_BASE_URL", "");
  });
  it("synthesizes live discovered models, skips --version when init reports it, and surfaces Mythos only when advertised", async () => {
    const configDir = await createClaudeConfigDir({});
    let versionCalls = 0;
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      resolveVersion: async () => {
        versionCalls += 1;
        return "2.1.293";
      },
      runtimeSettings: { env: { CLAUDE_CONFIG_DIR: configDir } },
      discoverModels: async () => ({
        claudeCodeVersion: "2.1.354",
        apiProvider: "firstParty",
        models: [
          discoveredRow("default", "claude-opus-5-6", "Default (recommended)", {
            ...FULL_EFFORT,
            overflow: false,
            supportsFastMode: false,
            supportsThinkingOff: false,
          }),
          discoveredRow("mythos", "claude-mythos-5-2", "Mythos", {
            ...FULL_EFFORT,
            overflow: false,
            supportsFastMode: true,
            supportsThinkingOff: false,
          }),
          discoveredRow("claude-opus-4-8", undefined, "Opus 4.8", {
            ...FULL_EFFORT,
            overflow: true,
            supportsFastMode: true,
            supportsThinkingOff: true,
          }),
        ],
      }),
    });

    const result = await client.fetchCatalog({ scope: "workspace", cwd: configDir, force: false });
    expect(result.incomplete).toBeUndefined();
    expect(versionCalls).toBe(0);
    expect(result.models.map((m) => m.id)).toEqual([
      "claude-opus-5-6",
      "claude-mythos-5-2",
      "claude-opus-4-8",
      "claude-opus-4-8[1m]",
    ]);

    const opus56 = result.models.find((m) => m.id === "claude-opus-5-6");
    expect(opus56).toMatchObject({
      label: "Opus 5.6",
      isDefault: true,
      contextWindowMaxTokens: 1_000_000,
      defaultThinkingOptionId: "medium",
    });
    expect(opus56?.metadata?.supportsFastMode).toBeUndefined();

    const mythos = result.models.find((m) => m.id === "claude-mythos-5-2");
    expect(mythos).toMatchObject({ label: "Mythos 5.2", metadata: { supportsFastMode: true } });
    expect(mythos?.legacy).toBeUndefined();
    expect(mythos?.contextWindowMaxTokens).toBeUndefined();

    const opus481m = result.models.find((m) => m.id === "claude-opus-4-8[1m]");
    expect(opus481m).toMatchObject({
      label: "Opus 4.8 1M",
      legacy: true,
      contextWindowMaxTokens: 1_000_000,
      metadata: { supportsFastMode: true },
    });
    expect(opus481m?.thinkingOptions?.map((o) => o.id)).toContain(
      CLAUDE_DISABLED_THINKING_OPTION_ID,
    );
  });

  it("offers only the models Vertex AI accepts, and all of them when the check fails", async () => {
    const configDir = await createClaudeConfigDir({});
    const forced: boolean[] = [];
    let apiProvider = "vertex";
    let check = async (): Promise<ClaudeModelRefusals> => ({
      refused: new Set(["claude-opus-5-6"]),
      stepIns: new Map(),
    });
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      resolveVersion: async () => "2.1.358",
      runtimeSettings: { env: { CLAUDE_CONFIG_DIR: configDir } },
      discoverModels: async () => ({
        claudeCodeVersion: "2.1.358",
        apiProvider,
        models: [
          discoveredRow("default", "claude-opus-5-6", "Default", FULL_EFFORT),
          discoveredRow("claude-opus-5-6", "claude-opus-5-6", "Opus", FULL_EFFORT),
          discoveredRow("claude-opus-5-5", "claude-opus-5-5", "Opus 5.5", FULL_EFFORT),
        ],
      }),
      modelAccess: {
        refusedModels: (_ids, _options, { force }) => {
          forced.push(force);
          return check();
        },
      },
    });
    const ids = async (force: boolean) =>
      (await client.fetchCatalog({ scope: "global", force })).models.map((model) => model.id);

    expect(await ids(false)).toEqual(["claude-opus-5-5"]);
    expect(await ids(true)).toEqual(["claude-opus-5-5"]);
    expect(forced).toEqual([false, true]);

    check = async () => {
      throw new Error("Claude model discovery timed out");
    };
    expect(await ids(false)).toEqual(["claude-opus-5-6", "claude-opus-5-5"]);

    // Other services aren't asked: their list is their own, or their checks aren't known.
    apiProvider = "bedrock";
    expect(await ids(false)).toEqual(["claude-opus-5-6", "claude-opus-5-5"]);
    expect(forced).toHaveLength(3);
  });

  it("asks Vertex AI nothing once the check is turned off", async () => {
    const configDir = await createClaudeConfigDir({});
    const listed = async (env: Record<string, string>) => {
      const client = new ClaudeAgentClient({
        logger: createTestLogger(),
        resolveVersion: async () => "2.1.358",
        runtimeSettings: { env: { CLAUDE_CONFIG_DIR: configDir, ...env } },
        discoverModels: async () => ({
          claudeCodeVersion: "2.1.358",
          apiProvider: "vertex",
          models: [
            discoveredRow("claude-opus-5-6", "claude-opus-5-6", "Opus", FULL_EFFORT),
            discoveredRow("claude-opus-5-5", "claude-opus-5-5", "Opus 5.5", FULL_EFFORT),
          ],
        }),
        modelAccess: {
          refusedModels: async () => {
            asked += 1;
            return { refused: new Set(["claude-opus-5-6"]), stepIns: new Map() };
          },
        },
      });
      const { models } = await client.fetchCatalog({ scope: "global", force: true });
      return models.map((model) => model.id);
    };
    let asked = 0;

    expect(await listed({ PASEO_CLAUDE_CHECK_VERTEX_MODELS: "0" })).toEqual([
      "claude-opus-5-6",
      "claude-opus-5-5",
    ]);
    expect(asked).toBe(0);

    expect(await listed({ PASEO_CLAUDE_CHECK_VERTEX_MODELS: "1" })).toEqual(["claude-opus-5-5"]);
    expect(asked).toBe(1);
  });

  it("falls back to version-filtered manifest + settings on discovery failure and keeps ready catalog and version on incomplete background refresh", async () => {
    const configDir = await createClaudeConfigDir({ model: "claude-opus-6-0" });
    let fail = false;
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      // Below 2.1.284 (independent Ultracode threshold) to prove a failed background refresh
      // does not overwrite the accepted CLI version while keeping the ready catalog.
      resolveVersion: async () => "2.1.280",
      runtimeSettings: { env: { CLAUDE_CONFIG_DIR: configDir } },
      discoverModels: async () => {
        if (fail) throw new Error("discovery unavailable");
        return {
          claudeCodeVersion: "2.1.354",
          apiProvider: "firstParty",
          models: [
            discoveredRow("default", "claude-opus-6-0", "Opus 6.0", {
              ...FULL_EFFORT,
              overflow: false,
              supportsFastMode: true,
              supportsThinkingOff: false,
            }),
          ],
        };
      },
    });

    const ready = await client.fetchCatalog({ scope: "global", force: false });
    expect(ready.incomplete).toBeUndefined();
    expect(
      (
        await client.listControls({ provider: "claude", cwd: configDir, model: "claude-opus-6-0" })
      ).controls.map((c) => c.key),
    ).toEqual(["fast_mode", "ultracode"]);

    // Incomplete background refresh returns manifest fallback but keeps active discovered controls
    // AND accepted CLI version (Ultracode remains enabled despite 2.1.280 fallback version).
    fail = true;
    const failedBg = await client.fetchCatalog({ scope: "global", force: false });
    expect(failedBg.incomplete).toBe(true);
    expect(failedBg.models.some((m) => m.id === "claude-opus-5-5")).toBe(true);
    expect(failedBg.models.some((m) => m.id === "claude-opus-6-0")).toBe(true);
    expect(
      (
        await client.listControls({ provider: "claude", cwd: configDir, model: "claude-opus-6-0" })
      ).controls.map((c) => c.key),
    ).toEqual(["fast_mode", "ultracode"]);

    // Manual forced refresh updates both the active catalog and accepted version (2.1.280 < 2.1.284
    // hides independent Ultracode even on xhigh-capable fallback model claude-opus-5-5).
    const failedForce = await client.fetchCatalog({ scope: "global", force: true });
    expect(failedForce.incomplete).toBe(true);
    expect(
      (
        await client.listControls({ provider: "claude", cwd: configDir, model: "claude-opus-6-0" })
      ).controls.map((c) => c.key),
    ).toEqual([]);
    expect(
      (
        await client.listControls({ provider: "claude", cwd: configDir, model: "claude-opus-5-5" })
      ).controls.map((c) => c.key),
    ).toEqual(["fast_mode"]);
  });

  it.skipIf(process.platform === "win32")(
    "fingerprints the installation a profile would launch, and settings.json, without running it",
    async () => {
      const configDir = await createClaudeConfigDir({});
      const daemonBin = await createClaudeConfigDir({});
      const profileBin = await createClaudeConfigDir({});
      const ran = path.join(configDir, "ran");
      const install = (dir: string, release: string) =>
        fs.writeFile(path.join(dir, "claude"), `#!/bin/sh\n: > "${ran}" # ${release}\n`, {
          mode: 0o755,
        });
      await install(daemonBin, "1");
      await install(profileBin, "1");
      vi.stubEnv("PATH", daemonBin);
      const client = new ClaudeAgentClient({
        logger: createTestLogger(),
        runtimeSettings: { env: { PATH: profileBin, CLAUDE_CONFIG_DIR: configDir } },
      });
      const read = () => client.getCatalogBinaryFingerprint();

      const first = await read();
      expect(first).toBeDefined();
      await install(daemonBin, "2 on the daemon PATH");
      expect(await read()).toBe(first);

      await install(profileBin, "2 on the profile PATH");
      const upgraded = await read();
      expect(upgraded).not.toBe(first);

      await fs.writeFile(path.join(configDir, "settings.json"), '{"theme":"dark"}');
      expect(await read()).not.toBe(upgraded);
      await expect(fs.stat(ran)).rejects.toThrow("ENOENT");
    },
  );

  it("ignores stale overlapping discovery probes when resolving version and active catalog", async () => {
    const configDir = await createClaudeConfigDir({});
    let resolveFirst!: (value: Awaited<ReturnType<typeof discoverClaudeModels>>) => void;
    let call = 0;
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      runtimeSettings: { env: { CLAUDE_CONFIG_DIR: configDir } },
      discoverModels: () => {
        call += 1;
        if (call === 1) {
          return new Promise((resolve) => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve({
          claudeCodeVersion: "2.1.354",
          apiProvider: "firstParty",
          models: [
            discoveredRow("default", "claude-opus-5-6", "Opus 5.6", {
              ...FULL_EFFORT,
              overflow: false,
              supportsFastMode: false,
            }),
          ],
        });
      },
    });

    const firstPromise = client.fetchCatalog({ scope: "global", force: false });
    const second = await client.fetchCatalog({ scope: "global", force: true });
    expect(second.models.map((m) => m.id)).toEqual(["claude-opus-5-6"]);

    resolveFirst({
      claudeCodeVersion: "2.1.280",
      apiProvider: "firstParty",
      models: [
        discoveredRow("default", "claude-opus-5-6", "Opus 5.6", {
          overflow: false,
          supportsFastMode: true,
        }),
      ],
    });
    await firstPromise;

    // Newer probe's version (2.1.354 -> independent Ultracode) and Fast Mode=false must survive.
    expect(
      (
        await client.listControls({ provider: "claude", cwd: configDir, model: "claude-opus-5-6" })
      ).controls.map((c) => c.key),
    ).toEqual(["ultracode"]);
  });

  it("passes profile PATH through availability, version, and binary resolution without letting daemon PATH shadow or block it", async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-two-path-"));
    createdClaudeConfigDirs.push(rootDir);
    const emptyDaemonBinDir = path.join(rootDir, "empty-daemon-bin");
    const daemonBinDir = path.join(rootDir, "daemon-bin");
    const profileBinDir = path.join(rootDir, "profile-bin");
    const configDir = path.join(rootDir, "config");
    await Promise.all([
      fs.mkdir(emptyDaemonBinDir, { recursive: true }),
      fs.mkdir(daemonBinDir, { recursive: true }),
      fs.mkdir(profileBinDir, { recursive: true }),
      fs.mkdir(configDir, { recursive: true }),
    ]);

    const isWin = process.platform === "win32";
    const binName = isWin ? "claude.cmd" : "claude";
    const daemonBin = path.join(daemonBinDir, binName);
    const profileBin = path.join(profileBinDir, binName);
    const writeFakeBin = async (target: string, versionText: string) => {
      if (isWin) {
        await fs.writeFile(target, `@echo off\r\necho ${versionText}\r\n`);
      } else {
        await fs.writeFile(target, `#!/bin/sh\necho "${versionText}"\n`);
        await fs.chmod(target, 0o755);
      }
    };
    // Profile binary is 2.1.280 (< 2.1.284 -> independent Ultracode off); daemon binary is 2.1.354.
    // Because supportsIndependentClaudeUltracode(undefined) is true, asserting Ultracode is absent
    // fails both when the version probe fails AND when the daemon binary is mistakenly executed.
    await writeFakeBin(daemonBin, "2.1.354 (Claude Code)");
    await writeFakeBin(profileBin, "2.1.280 (Claude Code)");

    // On Windows use mismatched spellings (`PATH` on daemon vs `Path` on profile) so the
    // end-to-end `createProviderEnv` -> `executable-resolution` case-insensitive merge is exercised.
    const daemonPathKey = "PATH";
    const profilePathKey = isWin ? "Path" : "PATH";
    const normalize = (p: string) => (isWin ? path.resolve(p).toLowerCase() : path.resolve(p));

    let discoveredBinary: string | undefined;
    const createProfileClient = () =>
      new ClaudeAgentClient({
        logger: createTestLogger(),
        runtimeSettings: {
          env: {
            CLAUDE_CONFIG_DIR: configDir,
            [profilePathKey]: `${profileBinDir}${path.delimiter}${emptyDaemonBinDir}`,
          },
        },
        discoverModels: async ({ resolveBinary }) => {
          discoveredBinary = await resolveBinary();
          // Omit claudeCodeVersion so fetchCatalog runs the real `--version` fallback.
          return {
            apiProvider: "firstParty",
            models: [
              discoveredRow("default", "claude-opus-5-6", "Default (recommended)", {
                ...FULL_EFFORT,
                overflow: false,
              }),
            ],
          };
        },
      });

    // Profile-only installation: daemon PATH has no `claude` binary, only profile PATH does.
    vi.stubEnv(daemonPathKey, emptyDaemonBinDir);
    invalidateExecutableCache();

    try {
      const profileOnlyClient = createProfileClient();
      await expect(profileOnlyClient.isAvailable()).resolves.toBe(true);
      await profileOnlyClient.fetchCatalog({ scope: "global", force: false });
      expect(discoveredBinary).toBeDefined();
      expect(normalize(discoveredBinary!)).toBe(normalize(profileBin));

      // Fresh client with competing installations: profile `Path` (2.1.280) wins over daemon `PATH`
      // (2.1.354) for both binary resolution and `--version` fallback (Ultracode stays absent).
      const existingPath = process.env[daemonPathKey] ?? "";
      vi.stubEnv(daemonPathKey, `${daemonBinDir}${path.delimiter}${existingPath}`);
      invalidateExecutableCache();
      discoveredBinary = undefined;
      const competingClient = createProfileClient();
      await expect(competingClient.isAvailable()).resolves.toBe(true);
      await competingClient.fetchCatalog({ scope: "global", force: true });
      expect(discoveredBinary).toBeDefined();
      expect(normalize(discoveredBinary!)).toBe(normalize(profileBin));
      expect(
        (
          await competingClient.listControls({
            provider: "claude",
            cwd: configDir,
            model: "claude-opus-5-6",
          })
        ).controls.map((c) => c.key),
      ).toEqual([]);
    } finally {
      invalidateExecutableCache();
    }
  });

  it("enforces settings.json picker restrictions and ANTHROPIC_BASE_URL through fetchCatalog without leaking native manifest rows", async () => {
    const aliasOnlyRows = [
      discoveredRow("default", "claude-opus-5-5", "Default (recommended)"),
      discoveredRow("opus", "claude-opus-5-5", "Opus"),
      discoveredRow("sonnet", "claude-sonnet-5-5", "Sonnet"),
      discoveredRow("haiku", "claude-haiku-5-5", "Haiku"),
    ];
    const overflowRows = [
      discoveredRow("default", "claude-opus-4-8", "Opus 4.8", { overflow: false }),
      discoveredRow("claude-sonnet-4-6", undefined, "Sonnet 4.6", { overflow: true }),
    ];
    const fetchIds = async (
      configDir: string,
      models: DiscoveredClaudeModel[],
      extraEnv?: Record<string, string>,
    ) => {
      const client = new ClaudeAgentClient({
        logger: createTestLogger(),
        runtimeSettings: { env: { CLAUDE_CONFIG_DIR: configDir, ...extraEnv } },
        discoverModels: async () => ({
          claudeCodeVersion: "2.1.354",
          apiProvider: "firstParty",
          models,
        }),
      });
      return (await client.fetchCatalog({ scope: "global", force: false })).models.map((m) => m.id);
    };

    const unrestrictedDir = await createClaudeConfigDir({});
    const restrictedDir = await createClaudeConfigDir({
      availableModels: ["claude-opus-4-8", "claude-sonnet-4-6"],
    });
    const settingsGatewayDir = await createClaudeConfigDir({
      env: { ANTHROPIC_BASE_URL: "https://openrouter.example.com/api" },
    });

    // Control: unrestricted first-party settings fold in manifest legacy rows and [1m] siblings.
    expect(await fetchIds(unrestrictedDir, aliasOnlyRows)).toContain("claude-opus-4-8[1m]");
    // settings.json `availableModels` blocks [1m] sibling injection.
    expect(await fetchIds(restrictedDir, overflowRows)).toEqual([
      "claude-opus-4-8",
      "claude-sonnet-4-6",
    ]);
    // Profile and settings.json `ANTHROPIC_BASE_URL` both block built-in alias manifest fallback.
    expect(
      await fetchIds(unrestrictedDir, aliasOnlyRows, {
        ANTHROPIC_BASE_URL: "https://gateway.example.com/anthropic",
      }),
    ).toEqual(["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]);
    expect(await fetchIds(settingsGatewayDir, aliasOnlyRows)).toEqual([
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
    ]);
  });

  it("appends concrete models from Claude settings.json with thinking options", async () => {
    const configDir = await createClaudeConfigDir({
      model: "us.anthropic.claude-opus-4-7[1m]",
      env: {
        ANTHROPIC_MODEL: "openrouter/anthropic/claude-sonnet-4.5",
        ANTHROPIC_SMALL_FAST_MODEL: "ollama/qwen3-coder",
        ANTHROPIC_DEFAULT_FABLE_MODEL: "claude-fable-5-1[1M]",
        ANTHROPIC_DEFAULT_OPUS_MODEL: "bedrock-opus-from-env",
        ANTHROPIC_DEFAULT_SONNET_MODEL: "glm-5.1",
        ANTHROPIC_DEFAULT_HAIKU_MODEL: "glm-5",
      },
    });
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    const client = createCatalogClient();

    const { models } = await client.fetchCatalog({
      scope: "workspace",
      cwd: os.tmpdir(),
      force: true,
    });

    expect(models).toEqual([
      ...getClaudeModels(),
      {
        provider: "claude",
        id: "us.anthropic.claude-opus-4-7[1m]",
        label: "us.anthropic.claude-opus-4-7[1m]",
        description: "From Claude settings.json model",
        thinkingOptions: xhighThinkingOptions,
      },
      {
        provider: "claude",
        id: "openrouter/anthropic/claude-sonnet-4.5",
        label: "openrouter/anthropic/claude-sonnet-4.5",
        description: "From Claude settings.json env.ANTHROPIC_MODEL",
        thinkingOptions: unlistedModelThinkingOptions,
      },
      {
        provider: "claude",
        id: "ollama/qwen3-coder",
        label: "ollama/qwen3-coder",
        description: "From Claude settings.json env.ANTHROPIC_SMALL_FAST_MODEL",
        thinkingOptions: unlistedModelThinkingOptions,
      },
      {
        provider: "claude",
        id: "claude-fable-5-1[1M]",
        label: "claude-fable-5-1[1M]",
        description: "From Claude settings.json env.ANTHROPIC_DEFAULT_FABLE_MODEL",
        thinkingOptions: xhighThinkingOptions,
      },
      {
        provider: "claude",
        id: "bedrock-opus-from-env",
        label: "bedrock-opus-from-env",
        description: "From Claude settings.json env.ANTHROPIC_DEFAULT_OPUS_MODEL",
        thinkingOptions: unlistedModelThinkingOptions,
      },
      {
        provider: "claude",
        id: "glm-5.1",
        label: "glm-5.1",
        description: "From Claude settings.json env.ANTHROPIC_DEFAULT_SONNET_MODEL",
        thinkingOptions: unlistedModelThinkingOptions,
      },
      {
        provider: "claude",
        id: "glm-5",
        label: "glm-5",
        description: "From Claude settings.json env.ANTHROPIC_DEFAULT_HAIKU_MODEL",
        thinkingOptions: unlistedModelThinkingOptions,
      },
    ]);
    expect(models.filter((model) => model.id === "claude-fable-5-1[1M]")).toHaveLength(1);
    expect(models.some((model) => model.id === "claude-fable-5-1")).toBe(true);
  });

  it("reads settings.json from the provider's own CLAUDE_CONFIG_DIR", async () => {
    const daemonConfigDir = await createClaudeConfigDir({});
    const providerConfigDir = await createClaudeConfigDir({ model: "glm-5.1" });
    vi.stubEnv("CLAUDE_CONFIG_DIR", daemonConfigDir);
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      resolveVersion: async () => "2.1.280",
      discoverModels: async () => ({ models: [] }),
      runtimeSettings: { env: { CLAUDE_CONFIG_DIR: providerConfigDir } },
    });

    const { models } = await client.fetchCatalog({
      scope: "workspace",
      cwd: os.tmpdir(),
      force: true,
    });

    expect(models.map((model) => model.id)).toContain("glm-5.1");
  });

  it("falls back to hardcoded models when settings.json is missing", async () => {
    const configDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-models-"));
    createdClaudeConfigDirs.push(configDir);
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    const client = createCatalogClient();

    const { models } = await client.fetchCatalog({
      scope: "workspace",
      cwd: os.tmpdir(),
      force: true,
    });

    expect(models).toEqual(getClaudeModels());
  });

  it("falls back to hardcoded models when settings.json is malformed", async () => {
    const configDir = await createClaudeConfigDirWithRawSettings("{ nope");
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    const client = createCatalogClient();

    const { models } = await client.fetchCatalog({
      scope: "workspace",
      cwd: os.tmpdir(),
      force: true,
    });

    expect(models).toEqual(getClaudeModels());
  });

  it("ignores empty env blocks and unexpected settings shapes", async () => {
    const configDir = await createClaudeConfigDir({
      model: " ",
      env: {
        ANTHROPIC_MODEL: "",
        ANTHROPIC_DEFAULT_OPUS_MODEL: 42,
      },
    });
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    const client = createCatalogClient();

    const { models } = await client.fetchCatalog({
      scope: "workspace",
      cwd: os.tmpdir(),
      force: true,
    });

    expect(models).toEqual(getClaudeModels());
  });

  it("deduplicates discovered settings models by ID", async () => {
    const configDir = await createClaudeConfigDir({
      model: "glm-5.1",
      env: {
        ANTHROPIC_MODEL: "glm-5.1",
        ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-opus-4-6",
      },
    });
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    const client = createCatalogClient();

    const { models } = await client.fetchCatalog({
      scope: "workspace",
      cwd: os.tmpdir(),
      force: true,
    });

    expect(models.map((model) => model.id)).toEqual([
      ...getClaudeModels().map((model) => model.id),
      "glm-5.1",
    ]);
  });

  it("lets an exact settings model override the hidden Fable compatibility entry", async () => {
    const configDir = await createClaudeConfigDir({ model: "claude-fable-5[1m]" });
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    const client = createCatalogClient();

    const { models } = await client.fetchCatalog({
      scope: "workspace",
      cwd: os.tmpdir(),
      force: true,
    });

    const configured = models.filter((model) => model.id === "claude-fable-5[1m]");
    expect(configured).toHaveLength(1);
    expect(configured[0]).toMatchObject({
      id: "claude-fable-5[1m]",
      isSelectable: true,
      defaultThinkingOptionId: "high",
    });
  });

  it("omits models that require a newer Claude Code version", async () => {
    const client = createCatalogClient("2.1.218");

    const { models } = await client.fetchCatalog({
      scope: "workspace",
      cwd: os.tmpdir(),
      force: true,
    });

    expect(models.map((model) => model.id)).not.toContain("claude-opus-5[1m]");
    expect(models.map((model) => model.id)).not.toContain("claude-opus-5");
  });

  it("keeps version-gated models when the probe command cannot identify Claude Code", async () => {
    const configDir = await createClaudeConfigDir({});
    const wrapperDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-wrapper-"));
    const wrapperPath = path.join(wrapperDir, "wrapper");
    await fs.writeFile(wrapperPath, 'console.log("cux 0.4.1");\n');
    try {
      const client = new ClaudeAgentClient({
        logger: createTestLogger(),
        runtimeSettings: {
          command: { mode: "replace", argv: [process.execPath, wrapperPath] },
          env: { CLAUDE_CONFIG_DIR: configDir },
        },
        discoverModels: async () => ({ models: [] }),
      });

      const { models } = await client.fetchCatalog({
        scope: "workspace",
        cwd: configDir,
        force: false,
      });

      expect(models.map((model) => model.id)).toContain("claude-opus-5-5");
    } finally {
      await fs.rm(wrapperDir, { recursive: true, force: true });
    }
  });
});

describe("resolveConfiguredClaudeModel", () => {
  it.each([
    ["gateway/claude-opus-5-5[1m]", xhighThinkingOptions],
    ["proxy/claude-opus-5-5", xhighThinkingOptions],
    ["gateway/claude-haiku-4-5", customModelThinkingOptions],
  ] as const)(
    "keeps High as the default and offers supported effort levels for %s",
    (id, expected) => {
      expect(
        resolveConfiguredClaudeModel({ provider: "claude", id, label: id }).thinkingOptions,
      ).toEqual(expected);
    },
  );
});

describe("configured Claude models in the provider registry", () => {
  const ALL_OPTION_IDS = ["off", "low", "medium", "high", "xhigh", "max"];
  const liveOpus = discoveredRow("default", "claude-opus-5-6", "Opus 5.6", {
    ...FULL_EFFORT,
    supportsThinkingOff: true,
  });

  async function buildCatalogs(
    additionalModels: ProviderProfileModel[],
    rows: DiscoveredClaudeModel[],
    claudeCodeVersion = "2.1.354",
  ) {
    const configDir = await createClaudeConfigDir({});
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      runtimeSettings: { env: { CLAUDE_CONFIG_DIR: configDir } },
      discoverModels: async () => ({ claudeCodeVersion, apiProvider: "firstParty", models: rows }),
    });
    const discovered = await client.fetchCatalog({ scope: "global", force: false });
    const registry = buildProviderRegistry(createTestLogger(), {
      providerOverrides: { claude: { additionalModels } },
    });
    return { discovered, configured: registry.claude.applyCatalogConfig!(discovered) };
  }

  function optionIds(catalog: { models: AgentModelDefinition[] }, modelId: string) {
    return catalog.models
      .find((model) => model.id === modelId)
      ?.thinkingOptions?.map((option) => option.id);
  }

  it("leaves a discovered model untouched when the added entry only repeats its ID", async () => {
    const { discovered, configured } = await buildCatalogs(
      [{ id: "claude-opus-5-6", label: "claude-opus-5-6" }],
      [liveOpus],
    );

    expect(configured.models).toEqual(discovered.models);
    expect(optionIds(configured, "claude-opus-5-6")).toEqual(ALL_OPTION_IDS);
  });

  it("applies the label and thinking options the user wrote over a discovered model", async () => {
    const thinkingOptions = [
      { id: "low", label: "Low" },
      { id: "high", label: "High", isDefault: true },
    ];
    const { configured } = await buildCatalogs(
      [{ id: "claude-opus-5-6", label: "My Opus", thinkingOptions }],
      [liveOpus],
    );

    expect(configured.models.find((model) => model.id === "claude-opus-5-6")).toMatchObject({
      label: "My Opus",
      thinkingOptions,
      defaultThinkingOptionId: "high",
    });
  });

  it.each([
    ["2.1.354", "claude-opus-5-7", ALL_OPTION_IDS],
    ["2.1.354", "my-gateway/coder", ALL_OPTION_IDS],
    ["2.1.280", "claude-opus-5-7", [...ALL_OPTION_IDS, "ultracode"]],
    ["2.1.280", "my-gateway/coder", [...ALL_OPTION_IDS, "ultracode"]],
  ])(
    "offers every option Claude Code %s takes for the unknown model %s",
    async (claudeCodeVersion, id, expected) => {
      const { configured } = await buildCatalogs(
        [{ id, label: id }],
        [liveOpus],
        claudeCodeVersion,
      );

      expect(optionIds(configured, id)).toEqual(expected);
    },
  );

  it("offers every option for an unknown discovery row that reports no capabilities", async () => {
    const { discovered } = await buildCatalogs(
      [],
      [
        liveOpus,
        discoveredRow("day0", "claude-opus-5-7", "Opus 5.7"),
        discoveredRow("haiku", "claude-haiku-4-5", "Haiku 4.5"),
      ],
    );

    expect(optionIds(discovered, "claude-opus-5-7")).toEqual(ALL_OPTION_IDS);
    // A model Paseo knows keeps what Claude Code reports next to other rows' capabilities.
    expect(optionIds(discovered, "claude-haiku-4-5")).toBeUndefined();
  });

  it.each([
    ["effort levels", { supportsEffort: true, supportedEffortLevels: ["high"] as const }, ["high"]],
    ["Thinking Off", { supportsThinkingOff: false }, undefined],
  ])(
    "adds nothing to an unknown discovery row that reports only its %s",
    async (_reported, capabilities, expected) => {
      const { discovered } = await buildCatalogs(
        [],
        [liveOpus, discoveredRow("day0", "claude-opus-5-7", "Opus 5.7", capabilities)],
      );

      expect(optionIds(discovered, "claude-opus-5-7")).toEqual(expected);
    },
  );

  it("lets a configured model override or disable inferred thinking options", async () => {
    const thinkingOptions = [{ id: "bespoke", label: "Bespoke", isDefault: true }];
    const { configured } = await buildCatalogs(
      [
        { id: "claude-sonnet-5", label: "Known" },
        { id: "claude-opus-5", label: "Disabled", thinkingOptions: [] },
        { id: "custom-explicit", label: "Explicit", thinkingOptions },
      ],
      [liveOpus],
    );

    expect(optionIds(configured, "claude-sonnet-5")).toEqual(ALL_OPTION_IDS);
    expect(optionIds(configured, "claude-opus-5")).toEqual([]);
    expect(configured.models.find((model) => model.id === "custom-explicit")).toMatchObject({
      thinkingOptions,
      defaultThinkingOptionId: "bespoke",
    });
  });

  // Opus 4.6 has no Extra High in Paseo's manifest.
  function opus46(effort: string): ProviderProfileModel {
    return {
      id: "claude-opus-4-6",
      label: "Opus 4.6",
      thinkingOptions: [{ id: effort, label: effort }],
    };
  }

  async function configureOpus46(
    claudeCodeVersion: string,
    lists: { models?: ProviderProfileModel[]; additionalModels?: ProviderProfileModel[] },
  ) {
    const configDir = await createClaudeConfigDir({});
    const fakeClaude = path.join(configDir, "claude.js");
    await fs.writeFile(fakeClaude, `console.log("${claudeCodeVersion} (Claude Code)");\n`);
    const registry = buildProviderRegistry(createTestLogger(), {
      providerOverrides: {
        claude: {
          command: [process.execPath, fakeClaude],
          env: { CLAUDE_CONFIG_DIR: configDir },
          ...lists,
        },
      },
    });
    const { controls } = await registry.claude.createClient(createTestLogger()).listControls!({
      provider: "claude",
      cwd: configDir,
      model: "claude-opus-4-6",
    });
    return { registry, hasUltracode: controls.some((control) => control.key === "ultracode") };
  }

  it.each([
    [
      "a later additionalModels entry",
      { models: [opus46("xhigh")], additionalModels: [opus46("high")] },
    ],
    ["a repeated ID in models", { models: [opus46("high"), opus46("xhigh")] }],
  ])("ignores the thinking options discarded by %s", async (_case, lists) => {
    const { registry, hasUltracode } = await configureOpus46("2.1.354", lists);
    const catalog = registry.claude.applyCatalogConfig!({ models: [], modes: [] });

    expect(optionIds(catalog, "claude-opus-4-6")).toEqual(["high"]);
    expect(hasUltracode).toBe(false);
  });

  it.each([
    ["2.1.354", "xhigh", true],
    ["2.1.354", "max", false],
    ["2.1.280", "xhigh", false],
  ])(
    "on Claude Code %s, a configured %s thinking option gives the Ultracode toggle: %s",
    async (claudeCodeVersion, topEffort, expected) => {
      const { hasUltracode } = await configureOpus46(claudeCodeVersion, {
        additionalModels: [opus46(topEffort)],
      });

      expect(hasUltracode).toBe(expected);
    },
  );
});

describe("normalizeClaudeRuntimeModelId", () => {
  it("does not map an unknown minor version to the major release", () => {
    expect(normalizeClaudeRuntimeModelId("claude-opus-5-99")).toBeNull();
    expect(normalizeClaudeRuntimeModelId("us.anthropic.claude-opus-5.20260724-v1:0")).toBeNull();
    expect(normalizeClaudeRuntimeModelId("us.anthropic.claude-opus-5-99-v1:0")).toBeNull();
    expect(normalizeClaudeRuntimeModelId("claude-sonnet-5.99[1m]")).toBeNull();
  });

  it("returns exact match for known model IDs", () => {
    expect(normalizeClaudeRuntimeModelId("claude-opus-5")).toBe("claude-opus-5");
    expect(normalizeClaudeRuntimeModelId("claude-fable-5")).toBe("claude-fable-5");
    expect(normalizeClaudeRuntimeModelId("claude-fable-5[1m]")).toBe("claude-fable-5");
    expect(normalizeClaudeRuntimeModelId("claude-sonnet-5")).toBe("claude-sonnet-5");
    expect(normalizeClaudeRuntimeModelId("claude-sonnet-5[1m]")).toBe("claude-sonnet-5[1m]");
    expect(normalizeClaudeRuntimeModelId("claude-opus-4-6")).toBe("claude-opus-4-6");
    expect(normalizeClaudeRuntimeModelId("claude-opus-4-6[1m]")).toBe("claude-opus-4-6[1m]");
    expect(normalizeClaudeRuntimeModelId("claude-sonnet-4-6")).toBe("claude-sonnet-4-6");
    expect(normalizeClaudeRuntimeModelId("claude-haiku-4-5")).toBe("claude-haiku-4-5");
  });

  it("normalizes dated model IDs to base model", () => {
    expect(normalizeClaudeRuntimeModelId("claude-opus-5-20260724")).toBe("claude-opus-5");
    expect(normalizeClaudeRuntimeModelId("claude-fable-5-20260301")).toBe("claude-fable-5");
    expect(normalizeClaudeRuntimeModelId("claude-sonnet-5-20260101")).toBe("claude-sonnet-5");
    expect(normalizeClaudeRuntimeModelId("claude-opus-4-6-20260101")).toBe("claude-opus-4-6");
    expect(normalizeClaudeRuntimeModelId("claude-sonnet-4-6-20260101")).toBe("claude-sonnet-4-6");
    expect(normalizeClaudeRuntimeModelId("claude-haiku-4-5-20251001")).toBe("claude-haiku-4-5");
    expect(normalizeClaudeRuntimeModelId("claude-fable-5-20260301[1m]")).toBe("claude-fable-5");
    expect(normalizeClaudeRuntimeModelId("claude-sonnet-5-20260101[1m]")).toBe(
      "claude-sonnet-5[1m]",
    );
  });

  it("preserves [1m] only when it identifies a distinct catalog entry", () => {
    expect(normalizeClaudeRuntimeModelId("claude-fable-5[1m]")).toBe("claude-fable-5");
    expect(normalizeClaudeRuntimeModelId("claude-sonnet-5[1m]")).toBe("claude-sonnet-5[1m]");
    expect(normalizeClaudeRuntimeModelId("claude-opus-4-6[1m]")).toBe("claude-opus-4-6[1m]");
  });

  it("returns null for empty/null/undefined", () => {
    expect(normalizeClaudeRuntimeModelId(null)).toBeNull();
    expect(normalizeClaudeRuntimeModelId(undefined)).toBeNull();
    expect(normalizeClaudeRuntimeModelId("")).toBeNull();
    expect(normalizeClaudeRuntimeModelId("  ")).toBeNull();
  });

  it("returns null for unrecognized strings", () => {
    expect(normalizeClaudeRuntimeModelId("gpt-5")).toBeNull();
    expect(normalizeClaudeRuntimeModelId("random")).toBeNull();
  });

  it("normalizes provider-form runtime model strings", () => {
    expect(normalizeClaudeRuntimeModelId("openrouter/anthropic/claude-opus-4-8")).toBe(
      "claude-opus-4-8",
    );
    expect(normalizeClaudeRuntimeModelId("us.anthropic.claude-opus-4-8[1m]")).toBe(
      "claude-opus-4-8[1m]",
    );
    expect(normalizeClaudeRuntimeModelId("us.anthropic.claude-opus-4-8-20260101")).toBe(
      "claude-opus-4-8",
    );
  });

  it("does not collapse a prefixed minor release onto the major it extends", () => {
    expect(normalizeClaudeRuntimeModelId("anthropic/claude-opus-5-5")).toBe("claude-opus-5-5");
    expect(normalizeClaudeRuntimeModelId("us.anthropic.claude-opus-5-5-20260401-v1:0")).toBe(
      "claude-opus-5-5",
    );
    expect(normalizeClaudeRuntimeModelId("openrouter/anthropic/claude-fable-5-1")).toBe(
      "claude-fable-5-1",
    );
    expect(normalizeClaudeRuntimeModelId("us.anthropic.claude-opus-5-20260724-v1:0")).toBe(
      "claude-opus-5",
    );
  });

  it("does not collapse a prefixed Sonnet 5.5 onto Sonnet 5", () => {
    expect(normalizeClaudeRuntimeModelId("anthropic/claude-sonnet-5-5")).toBe("claude-sonnet-5-5");
    expect(normalizeClaudeRuntimeModelId("us.anthropic.claude-sonnet-5-5-20260928-v1:0")).toBe(
      "claude-sonnet-5-5",
    );
    expect(normalizeClaudeRuntimeModelId("us.anthropic.claude-sonnet-5-20260101-v1:0")).toBe(
      "claude-sonnet-5",
    );
  });
});

describe("parseClaudeCodeVersion", () => {
  it("prefers the Claude Code version over a wrapper banner", () => {
    expect(parseClaudeCodeVersion("wrapper 1.0.0\n2.1.219 (Claude Code)")).toEqual([2, 1, 219]);
  });
});

describe("findClaudeModel", () => {
  it("resolves runtime model IDs to catalog entries", () => {
    expect(findClaudeModel("claude-sonnet-5-20260101")?.id).toBe("claude-sonnet-5");
    expect(findClaudeModel("claude-sonnet-5[1m]")?.contextWindowMaxTokens).toBe(1_000_000);
    expect(findClaudeModel("us.anthropic.claude-opus-4-8[1m]")?.contextWindowMaxTokens).toBe(
      1_000_000,
    );
  });
});

describe("Claude Opus 5 catalog", () => {
  it("offers a single Opus 5 entry with a 1M context window", () => {
    const opus5Models = getClaudeModels()
      .filter((model) => /^claude-opus-5(\[1m\])?$/.test(model.id))
      .map(({ id, label, contextWindowMaxTokens }) => ({ id, label, contextWindowMaxTokens }));

    expect(opus5Models).toEqual([
      { id: "claude-opus-5", label: "Opus 5", contextWindowMaxTokens: 1_000_000 },
    ]);
  });

  it("resolves retired and dated Opus 5 IDs to the single catalog entry", () => {
    expect(findClaudeModel("claude-opus-5[1m]")?.id).toBe("claude-opus-5");
    expect(findClaudeModel("claude-opus-5-20260724")?.id).toBe("claude-opus-5");
    expect(findClaudeModel("claude-opus-5-20260724[1m]")?.id).toBe("claude-opus-5");
    expect(findClaudeModel("claude-opus-5[1m]")?.contextWindowMaxTokens).toBe(1_000_000);
  });

  it("keeps disabled thinking available for agents persisted on the retired 1M ID", () => {
    expect(resolveClaudeModelCapabilities("claude-opus-5[1m]")).toMatchObject({
      supportsThinkingDisabled: true,
      fallbackThinkingOptionId: "high",
    });
  });
});

describe("Claude Fable 5 catalog", () => {
  it("offers one selectable Fable 5 entry and a compatibility entry for old apps", () => {
    const fable5Models = getClaudeModels()
      .filter((model) => model.id === "claude-fable-5" || model.id === "claude-fable-5[1m]")
      .map(({ id, aliases, isSelectable, label, contextWindowMaxTokens }) => ({
        id,
        aliases,
        isSelectable,
        label,
        contextWindowMaxTokens,
      }));

    expect(fable5Models).toEqual([
      {
        id: "claude-fable-5",
        aliases: ["claude-fable-5[1m]"],
        isSelectable: undefined,
        label: "Fable 5",
        contextWindowMaxTokens: 1_000_000,
      },
      {
        id: "claude-fable-5[1m]",
        aliases: undefined,
        isSelectable: false,
        label: "Fable 5",
        contextWindowMaxTokens: 1_000_000,
      },
    ]);
  });

  it("resolves retired Fable 5 IDs to the canonical catalog entry", () => {
    expect(findClaudeModel("claude-fable-5[1m]")?.id).toBe("claude-fable-5");
    expect(findClaudeModel("claude-fable-5-20260301[1m]")?.id).toBe("claude-fable-5");
  });
});

describe("Claude Fable 5.1 catalog", () => {
  it("offers one Fable 5.1 entry with a 1M context window", () => {
    const fable51Models = getClaudeModels()
      .filter((model) => model.id.startsWith("claude-fable-5-1"))
      .map(({ id, label, contextWindowMaxTokens }) => ({ id, label, contextWindowMaxTokens }));

    expect(fable51Models).toEqual([
      { id: "claude-fable-5-1", label: "Fable 5.1", contextWindowMaxTokens: 1_000_000 },
    ]);
  });

  it("resolves suffixed and dated Fable 5.1 IDs to the catalog entry", () => {
    expect(findClaudeModel("claude-fable-5-1[1m]")?.id).toBe("claude-fable-5-1");
    expect(findClaudeModel("claude-fable-5-1-20260901")?.id).toBe("claude-fable-5-1");
    expect(findClaudeModel("claude-fable-5-1-20260901[1m]")?.id).toBe("claude-fable-5-1");
  });
});

describe("Claude Fable 5.2 catalog", () => {
  it("offers one 1M model with medium default effort, always-on thinking, and fast mode", () => {
    const models = getClaudeModels().filter((model) => model.id.startsWith("claude-fable-5-2"));
    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({
      id: "claude-fable-5-2",
      label: "Fable 5.2",
      contextWindowMaxTokens: 1_000_000,
      defaultThinkingOptionId: "medium",
    });
    expect(models[0].thinkingOptions?.map((option) => option.id)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(resolveClaudeModelCapabilities("claude-fable-5-2").supportsFastMode).toBe(true);
  });

  it.each([
    "claude-fable-5-2[1m]",
    "claude-fable-5-2-20261110",
    "claude-fable-5-2-20261110[1m]",
    "Fable 5.2",
  ])("resolves %s to the single catalog entry", (id) => {
    expect(findClaudeModel(id)?.id).toBe("claude-fable-5-2");
  });

  it.each(["claude-fable-5-2", "anthropic/claude-fable-5-2", "us.anthropic.claude-fable-5-2-v1:0"])(
    "keeps runtime model %s from collapsing onto Fable 5",
    (id) => {
      expect(normalizeClaudeRuntimeModelId(id)).toBe("claude-fable-5-2");
    },
  );
});

describe.each([
  { label: "Opus 5.6", id: "claude-opus-5-6", releaseDate: "20261221" },
  { label: "Sonnet 5.6", id: "claude-sonnet-5-6", releaseDate: "20261221" },
  { label: "Opus 5.5", id: "claude-opus-5-5", releaseDate: "20260401" },
  { label: "Sonnet 5.5", id: "claude-sonnet-5-5", releaseDate: "20260928" },
])("Claude $label catalog", ({ label, id, releaseDate }) => {
  it("offers one entry with medium default effort and always-on thinking", () => {
    const models = getClaudeModels().filter((model) => model.id.startsWith(id));
    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({
      id,
      label,
      defaultThinkingOptionId: "medium",
    });
    expect(models[0].thinkingOptions?.map((option) => option.id)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(
      models[0].thinkingOptions?.filter((option) => option.isDefault).map((option) => option.id),
    ).toEqual(["medium"]);
  });

  it("resolves suffixed, dated, and provider-prefixed IDs without collapsing onto the major release", () => {
    expect(findClaudeModel(`${id}[1m]`)?.id).toBe(id);
    expect(findClaudeModel(`${id}-${releaseDate}`)?.id).toBe(id);
    expect(findClaudeModel(`${id}-${releaseDate}[1m]`)?.id).toBe(id);
    expect(normalizeClaudeRuntimeModelId(`anthropic/${id}`)).toBe(id);
    expect(normalizeClaudeRuntimeModelId(`us.anthropic.${id}-v1:0`)).toBe(id);
  });
});

describe("Claude Haiku 5.5 catalog", () => {
  it("offers one Haiku 5.5 entry with a 1M context window", () => {
    const haiku55Models = getClaudeModels()
      .filter((model) => model.id.startsWith("claude-haiku-5-5"))
      .map(({ id, label, contextWindowMaxTokens }) => ({ id, label, contextWindowMaxTokens }));

    expect(haiku55Models).toEqual([
      { id: "claude-haiku-5-5", label: "Haiku 5.5", contextWindowMaxTokens: 1_000_000 },
    ]);
  });

  it("offers every effort level without Off and with medium as the default", () => {
    const haiku55 = getClaudeModels().find((model) => model.id === "claude-haiku-5-5");

    expect(haiku55?.thinkingOptions?.map((option) => option.id)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(haiku55?.defaultThinkingOptionId).toBe("medium");
    expect(
      haiku55?.thinkingOptions?.filter((option) => option.isDefault).map((option) => option.id),
    ).toEqual(["medium"]);
  });

  it("normalizes provider-prefixed runtime IDs", () => {
    expect(normalizeClaudeRuntimeModelId("anthropic/claude-haiku-5-5")).toBe("claude-haiku-5-5");
    expect(normalizeClaudeRuntimeModelId("us.anthropic.claude-haiku-5-5-v1:0")).toBe(
      "claude-haiku-5-5",
    );
    expect(resolveClaudeModelCapabilities("claude-haiku-5-5").supportsFastMode).toBe(false);
  });

  it("resolves suffixed and dated Haiku 5.5 IDs to the single catalog entry", () => {
    expect(findClaudeModel("claude-haiku-5-5[1m]")?.id).toBe("claude-haiku-5-5");
    expect(findClaudeModel("claude-haiku-5-5-20261007")?.id).toBe("claude-haiku-5-5");
    expect(findClaudeModel("claude-haiku-5-5-20261007[1m]")?.id).toBe("claude-haiku-5-5");
    expect(findClaudeModel("claude-haiku-5-5[1m]")?.contextWindowMaxTokens).toBe(1_000_000);
  });
});

describe("resolveClaudeModelCapabilities (manifest fallback)", () => {
  it("keeps fast mode strict to first-party manifest model IDs", () => {
    expect(normalizeClaudeManifestModelId("openrouter/anthropic/claude-opus-4-8")).toBeNull();
    expect(
      resolveClaudeModelCapabilities("openrouter/anthropic/claude-opus-4-8").supportsFastMode,
    ).toBe(false);
    expect(resolveClaudeModelCapabilities("claude-opus-4-8-20260101").supportsFastMode).toBe(true);
  });

  it("supports fast mode on Opus 5 and 5.5 but not on Opus 5.6 or other Claude 5 models", () => {
    expect(resolveClaudeModelCapabilities("claude-opus-5-6").supportsFastMode).toBe(false);
    expect(resolveClaudeModelCapabilities("claude-opus-5-5").supportsFastMode).toBe(true);
    expect(resolveClaudeModelCapabilities("claude-opus-5").supportsFastMode).toBe(true);
    expect(resolveClaudeModelCapabilities("claude-sonnet-5-6").supportsFastMode).toBe(false);
    expect(resolveClaudeModelCapabilities("claude-sonnet-5-5").supportsFastMode).toBe(false);
    expect(resolveClaudeModelCapabilities("claude-sonnet-5").supportsFastMode).toBe(false);
    expect(resolveClaudeModelCapabilities("claude-fable-5").supportsFastMode).toBe(false);
    expect(resolveClaudeModelCapabilities("claude-fable-5-1").supportsFastMode).toBe(false);
  });
});

describe("resolveDiscoveredClaudeCatalog", () => {
  it("folds version-filtered manifest rows as legacy on unrestricted built-in alias fallback and respects fast_mode_disabled_reason", () => {
    const rows = [
      discoveredRow("default", "claude-opus-5-5", "Default (recommended)", {
        ...FULL_EFFORT,
        supportsFastMode: true,
      }),
      discoveredRow("opus", "claude-opus-5-5", "Opus", { ...FULL_EFFORT, supportsFastMode: true }),
      discoveredRow("sonnet", "claude-sonnet-5-5", "Sonnet", FULL_EFFORT),
      discoveredRow("haiku", "claude-haiku-5-5", "Haiku", FULL_EFFORT),
    ];

    const unrestricted = resolveDiscoveredClaudeCatalog({
      discovery: { claudeCodeVersion: "2.1.354", apiProvider: "firstParty", models: rows },
    })!.models;
    const unrestrictedIds = unrestricted.map((m) => m.id);
    // Does not leak newer Opus 5.6 or Sonnet 5.6 above discovered family max (5.5).
    expect(unrestrictedIds).not.toContain("claude-opus-5-6");
    expect(unrestrictedIds).not.toContain("claude-sonnet-5-6");
    // Folds in older manifest rows as legacy plus COMPAT entry for Fable 5.
    expect(unrestrictedIds).toEqual(
      expect.arrayContaining([
        "claude-opus-5-5",
        "claude-sonnet-5-5",
        "claude-haiku-5-5",
        "claude-opus-5",
        "claude-opus-4-8",
        "claude-opus-4-8[1m]",
        "claude-fable-5",
        "claude-fable-5[1m]",
      ]),
    );
    expect(unrestricted.find((m) => m.id === "claude-opus-5-5")?.isDefault).toBe(true);
    expect(unrestricted.find((m) => m.id === "claude-opus-5")?.legacy).toBe(true);
    expect(unrestricted.find((m) => m.id === "claude-opus-5")?.metadata?.supportsFastMode).toBe(
      true,
    );
    expect(unrestricted.find((m) => m.id === "claude-fable-5[1m]")?.isSelectable).toBe(false);

    // Environment Fast Mode block disables Fast Mode on BOTH discovered and legacy fallback rows.
    const blocked = resolveDiscoveredClaudeCatalog({
      discovery: {
        claudeCodeVersion: "2.1.354",
        apiProvider: "firstParty",
        fastModeDisabledReason: "disabled_by_env",
        models: rows,
      },
    })!.models;
    const blockedIds = blocked.map((m) => m.id);
    expect(blockedIds).toEqual(
      expect.arrayContaining(["claude-opus-5-5", "claude-opus-5", "claude-opus-4-8"]),
    );
    for (const id of ["claude-opus-5-5", "claude-opus-5", "claude-opus-4-8"]) {
      expect(blocked.find((m) => m.id === id)?.metadata?.supportsFastMode).toBeUndefined();
    }
  });

  it("never leaks native manifest rows or [1m] siblings onto Bedrock or Vertex and ranks legacy by family when overflow is absent", () => {
    const bedrock = resolveDiscoveredClaudeCatalog({
      discovery: {
        claudeCodeVersion: "2.1.354",
        apiProvider: "bedrock",
        models: [
          discoveredRow(
            "default",
            "us.anthropic.claude-opus-5-5-v1:0",
            "Default (recommended)",
            FULL_EFFORT,
          ),
          discoveredRow("us.anthropic.claude-opus-4-8-v1:0", undefined, "Opus 4.8", FULL_EFFORT),
          discoveredRow("us.anthropic.claude-haiku-4-5-20251001-v1:0", undefined, "Haiku 4.5", {
            supportsEffort: false,
          }),
        ],
      },
    })!.models;
    expect(bedrock.map((m) => m.id)).toEqual([
      "us.anthropic.claude-opus-5-5-v1:0",
      "us.anthropic.claude-opus-4-8-v1:0",
      "us.anthropic.claude-haiku-4-5-20251001-v1:0",
    ]);
    expect(bedrock[0]).toMatchObject({ isDefault: true, contextWindowMaxTokens: 1_000_000 });
    expect(bedrock[0]?.legacy).toBeUndefined();
    expect(bedrock[1]).toMatchObject({ legacy: true, contextWindowMaxTokens: 200_000 });
    expect(bedrock[2]?.thinkingOptions).toBeUndefined();

    const vertex = resolveDiscoveredClaudeCatalog({
      discovery: {
        claudeCodeVersion: "2.1.354",
        apiProvider: "vertex",
        models: [
          discoveredRow(
            "default",
            "claude-opus-5-5@20260401",
            "Default (recommended)",
            FULL_EFFORT,
          ),
          discoveredRow("claude-opus-4-8@20260101", undefined, "Opus 4.8", FULL_EFFORT),
        ],
      },
    })!.models;
    expect(vertex.map((m) => m.id)).toEqual([
      "claude-opus-5-5@20260401",
      "claude-opus-4-8@20260101",
    ]);
    expect(vertex[0]?.isDefault).toBe(true);
    expect(vertex[0]?.legacy).toBeUndefined();
    expect(vertex[1]?.legacy).toBe(true);
  });

  it("attaches canonical alias for dated first-party rows and resolves capabilities & runtime IDs from active catalog", () => {
    const resolved = resolveDiscoveredClaudeCatalog({
      discovery: {
        claudeCodeVersion: "2.1.354",
        apiProvider: "firstParty",
        models: [
          discoveredRow("default", "claude-opus-5-6-20261221", "Default", {
            overflow: false,
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsFastMode: true,
            supportsThinkingOff: true,
          }),
          discoveredRow("day0", "claude-opus-6-0", "Opus 6.0", {
            overflow: false,
            supportsEffort: true,
            supportedEffortLevels: ["medium", "high", "xhigh"],
            supportsFastMode: true,
            supportsThinkingOff: false,
          }),
        ],
      },
    })!;

    expect(resolved.models[0]?.aliases).toEqual(["claude-opus-5-6"]);
    // Live SDK capabilities override manifest defaults (manifest has Fast Mode=false, Thinking Off=false on Opus 5.6).
    expect(resolveClaudeModelCapabilities("claude-opus-5-6", resolved)).toMatchObject({
      supportsFastMode: true,
      supportsUltracode: true,
      supportsThinkingDisabled: true,
      fallbackThinkingOptionId: "medium",
      contextWindowMaxTokens: 1_000_000,
    });
    // Day-0 model inherits live capabilities with undefined pre-turn-1 context window.
    expect(resolveClaudeModelCapabilities("claude-opus-6-0", resolved)).toMatchObject({
      supportsFastMode: true,
      supportsUltracode: true,
      supportsThinkingDisabled: false,
      fallbackThinkingOptionId: "high",
      contextWindowMaxTokens: undefined,
    });
    expect(resolveClaudeCatalogRuntimeModelId("claude-opus-6-0", resolved.models)).toBe(
      "claude-opus-6-0",
    );
    expect(resolveClaudeCatalogRuntimeModelId("claude-opus-5-6", resolved.models)).toBe(
      "claude-opus-5-6-20261221",
    );
  });
});

describe("Claude model discovery process", () => {
  it("does not send a prompt or persist a session and closes after discovery", async () => {
    let closed = false;
    let promptEnded: Promise<IteratorResult<unknown>> | undefined;
    const discovery = await discoverClaudeModels(
      { resolveBinary: async () => "/claude", env: { CLAUDE_CONFIG_DIR: "/provider-config" } },
      (input) => {
        expect(input.options).toMatchObject({
          pathToClaudeCodeExecutable: "/claude",
          env: { CLAUDE_CONFIG_DIR: "/provider-config" },
          persistSession: false,
          tools: [],
          mcpServers: {},
          strictMcpConfig: true,
          settingSources: ["user"],
          settings: { disableAllHooks: true },
        });
        if (typeof input.prompt === "string") throw new Error("unexpected inference prompt");
        promptEnded = input.prompt[Symbol.asyncIterator]().next();
        return {
          initializationResult: async () => ({
            claude_code_version: "2.1.354",
            account: { apiProvider: "firstParty" as const },
            models: [
              {
                value: "mythos",
                resolvedModel: "claude-mythos-5-2",
                displayName: "Mythos",
                description: "",
              },
            ],
          }),
          close: () => {
            closed = true;
          },
        };
      },
    );
    expect(discovery).toEqual({
      claudeCodeVersion: "2.1.354",
      apiProvider: "firstParty",
      models: [
        {
          value: "mythos",
          resolvedModel: "claude-mythos-5-2",
          displayName: "Mythos",
          description: "",
        },
      ],
    });
    expect(closed).toBe(true);
    await expect(promptEnded).resolves.toEqual({ done: true, value: undefined });
  });

  it("times out and closes an unresponsive discovery process", async () => {
    vi.useFakeTimers();
    let closed = false;
    let markOpened!: () => void;
    const opened = new Promise<void>((resolve) => {
      markOpened = resolve;
    });
    try {
      const result = discoverClaudeModels({ resolveBinary: async () => "/claude", env: {} }, () => {
        markOpened();
        return {
          initializationResult: () => new Promise(() => {}),
          close: () => {
            closed = true;
          },
        };
      });
      const settled = expect(result).rejects.toThrow("Claude model discovery timed out");
      await opened;
      await vi.advanceTimersByTimeAsync(CLAUDE_DISCOVERY_WAIT_MS);
      await settled;
      expect(closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes a stalled probe when its refresh is canceled", async () => {
    const controller = new AbortController();
    const failure = new Error("refresh canceled");
    let closed = false;
    const result = discoverClaudeModels(
      { resolveBinary: async () => "/claude", env: {}, signal: controller.signal },
      () => ({
        initializationResult: () => {
          controller.abort(failure);
          return new Promise(() => {});
        },
        close: () => {
          closed = true;
        },
      }),
    );
    await expect(result).rejects.toBe(failure);
    expect(closed).toBe(true);
  });

  describe("when the CLI is still starting up at the deadline", () => {
    // Without a pid, terminateWithTreeKill signals the child directly instead of a real tree.
    class StartingClaudeProcess extends ChildProcess {
      readonly signals: string[] = [];
      override kill(signal?: NodeJS.Signals | number): boolean {
        this.signals.push(String(signal));
        this.emit("exit", null, signal);
        return true;
      }
      exitOnItsOwn(): void {
        this.emit("exit", 0, null);
      }
    }

    interface StalledDiscoveryState {
      closed: boolean;
      inputEnded: boolean;
    }

    async function recordInputEnd(
      prompt: AsyncIterable<unknown>,
      state: StalledDiscoveryState,
    ): Promise<void> {
      await prompt[Symbol.asyncIterator]().next();
      state.inputEnded = true;
    }

    // By default the CLI never answers: an expired OAuth token is refreshed first.
    function startStalledDiscovery(
      initializationResult: () => Promise<Record<string, unknown>> = () =>
        new Promise<Record<string, unknown>>(() => {}),
    ) {
      const child = new StartingClaudeProcess();
      const state: StalledDiscoveryState = { closed: false, inputEnded: false };
      let markOpened!: () => void;
      const opened = new Promise<void>((resolve) => {
        markOpened = resolve;
      });
      const result = discoverClaudeModels(
        { resolveBinary: async () => "/claude", env: {} },
        (input, context) => {
          markOpened();
          if (typeof input.prompt === "string") throw new Error("unexpected inference prompt");
          void recordInputEnd(input.prompt, state);
          context.onChildProcess?.(child);
          return {
            initializationResult,
            close: () => {
              state.closed = true;
            },
          };
        },
      );
      return { child, opened, state, result };
    }

    afterEach(() => {
      vi.useRealTimers();
    });

    it("stops waiting at the limit but lets the CLI finish instead of killing it", async () => {
      vi.useFakeTimers();
      const { child, opened, state, result } = startStalledDiscovery();
      const settled = expect(result).rejects.toThrow("Claude model discovery timed out");
      await opened;

      await vi.advanceTimersByTimeAsync(CLAUDE_DISCOVERY_WAIT_MS);
      await settled;
      expect(state.inputEnded).toBe(true);
      expect(child.signals).toEqual([]);
      expect(state.closed).toBe(false);

      await vi.advanceTimersByTimeAsync(59_999);
      expect(child.signals).toEqual([]);

      await vi.advanceTimersByTimeAsync(1);
      expect(child.signals).toEqual(["SIGTERM"]);
      expect(state.closed).toBe(true);
    });

    async function answerAtOnce(): Promise<Record<string, unknown>> {
      return { models: [] };
    }

    it("lets the CLI finish after it answers instead of killing it", async () => {
      // The CLI answers initializationResult() before its startup token refresh has saved the
      // rotated refresh token, so a kill right after the answer also logs the user out.
      vi.useFakeTimers();
      const { child, state, result } = startStalledDiscovery(answerAtOnce);
      await expect(result).resolves.toEqual({ models: [] });
      await vi.advanceTimersByTimeAsync(0);
      expect(state.inputEnded).toBe(true);
      expect(child.signals).toEqual([]);

      await vi.advanceTimersByTimeAsync(1_000);
      child.exitOnItsOwn();
      expect(state.closed).toBe(true);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(child.signals).toEqual([]);
    });

    it("never signals a CLI that exits on its own during the grace period", async () => {
      vi.useFakeTimers();
      const { child, opened, state, result } = startStalledDiscovery();
      const settled = expect(result).rejects.toThrow("Claude model discovery timed out");
      await opened;
      await vi.advanceTimersByTimeAsync(CLAUDE_DISCOVERY_WAIT_MS);
      await settled;

      await vi.advanceTimersByTimeAsync(2_000);
      child.exitOnItsOwn();
      expect(state.closed).toBe(true);

      await vi.advanceTimersByTimeAsync(120_000);
      expect(child.signals).toEqual([]);
    });

    it("tree-kills a still-running CLI when the daemon shuts down", async () => {
      vi.useFakeTimers();
      const { child, opened, state, result } = startStalledDiscovery();
      const settled = expect(result).rejects.toThrow("Claude model discovery timed out");
      await opened;
      await vi.advanceTimersByTimeAsync(CLAUDE_DISCOVERY_WAIT_MS);
      await settled;
      expect(child.signals).toEqual([]);

      await new ClaudeAgentClient({ logger: createTestLogger() }).shutdown();
      expect(child.signals).toEqual(["SIGTERM"]);
      expect(state.closed).toBe(true);
    });
  });
});
