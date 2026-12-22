import { ChildProcess } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { invalidateExecutableCache } from "../../../../executable-resolution/executable-resolution.js";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { ClaudeAgentClient } from "./agent.js";
import {
  CLAUDE_DISABLED_THINKING_OPTION_ID,
  claudeManifestModelSupportsFastMode,
  formatClaudeModelLabelFromId,
  normalizeClaudeManifestModelId,
  parseClaudeCodeVersion,
  resolveClaudeDisabledThinkingForModel,
} from "./model-manifest.js";
import {
  CLAUDE_DISCOVERY_WAIT_MS,
  type ClaudeDiscoveryResult,
  discoverClaudeModels,
} from "./model-discovery.js";
import type { SDKControlInitializeResponse } from "@anthropic-ai/claude-agent-sdk";
import {
  findClaudeModel,
  getClaudeContextWindowMaxTokens,
  getClaudeModels,
  normalizeClaudeRuntimeModelId,
  resolveClaudeModelCapabilities,
  synthesizeDiscoveredClaudeCatalog,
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

describe("getClaudeModels", () => {
  it("returns all claude manifest fallback models", () => {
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
    expect(resolveClaudeDisabledThinkingForModel(modelId)).toEqual({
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

describe("ClaudeAgentClient.fetchCatalog", () => {
  it("advertises Mythos iff Claude Code returns it, with no requiresDiscovery special-casing", async () => {
    const configDir = await createClaudeConfigDir({});
    const clientWithMythos = new ClaudeAgentClient({
      logger: createTestLogger(),
      runtimeSettings: { env: { CLAUDE_CONFIG_DIR: configDir } },
      discoverModels: async () => ({
        claudeCodeVersion: "2.1.354",
        apiProvider: "firstParty",
        models: [
          {
            value: "default",
            resolvedModel: "claude-opus-5-6",
            displayName: "Default (recommended)",
            description: "Opus 5.6",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsThinkingOff: false,
          },
          {
            value: "mythos",
            resolvedModel: "claude-mythos-5-2",
            displayName: "Mythos",
            description: "Requires verified access",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsFastMode: true,
            supportsThinkingOff: false,
          },
        ],
      }),
    });
    const withMythos = await clientWithMythos.fetchCatalog({
      scope: "workspace",
      cwd: configDir,
      force: false,
    });
    expect(withMythos.models.find((m) => m.id === "claude-mythos-5-2")).toMatchObject({
      id: "claude-mythos-5-2",
      label: "Mythos 5.2",
      metadata: { supportsFastMode: true },
    });

    const clientWithoutMythos = new ClaudeAgentClient({
      logger: createTestLogger(),
      runtimeSettings: { env: { CLAUDE_CONFIG_DIR: configDir } },
      discoverModels: async () => ({
        claudeCodeVersion: "2.1.354",
        apiProvider: "firstParty",
        models: [
          {
            value: "default",
            resolvedModel: "claude-opus-5-6",
            displayName: "Default (recommended)",
            description: "Opus 5.6",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsThinkingOff: false,
          },
        ],
      }),
    });
    const withoutMythos = await clientWithoutMythos.fetchCatalog({
      scope: "workspace",
      cwd: configDir,
      force: false,
    });
    expect(withoutMythos.models.some((m) => m.id.startsWith("claude-mythos-"))).toBe(false);
  });

  it("preserves the manifest fallback and explicitly configured models after discovery failure", async () => {
    const configDir = await createClaudeConfigDir({ model: "claude-mythos-5-1" });
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      resolveVersion: async () => "2.1.293",
      runtimeSettings: { env: { CLAUDE_CONFIG_DIR: configDir } },
      discoverModels: async () => {
        throw new Error("discovery unavailable");
      },
    });
    const { models, incomplete } = await client.fetchCatalog({
      scope: "workspace",
      cwd: configDir,
      force: false,
    });
    expect(incomplete).toBe(true);
    expect(models.filter((model) => !model.id.startsWith("claude-mythos-"))).toEqual(
      getClaudeModels("2.1.293"),
    );
    expect(models.find((model) => model.id === "claude-mythos-5-1")).toMatchObject({
      id: "claude-mythos-5-1",
      label: "claude-mythos-5-1",
      description: "From Claude settings.json model",
    });
  });

  it("marks probe failure incomplete and recovers discovered models on refresh", async () => {
    const configDir = await createClaudeConfigDir({});
    let fail = true;
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      resolveVersion: async () => "2.1.354",
      runtimeSettings: { env: { CLAUDE_CONFIG_DIR: configDir } },
      discoverModels: async () => {
        if (fail) throw new Error("discovery unavailable");
        return {
          claudeCodeVersion: "2.1.354",
          apiProvider: "firstParty",
          models: [
            {
              value: "default",
              resolvedModel: "claude-opus-5-6",
              displayName: "Default (recommended)",
              description: "Opus 5.6",
              supportsEffort: true,
              supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
              supportsThinkingOff: false,
            },
            {
              value: "mythos",
              resolvedModel: "claude-mythos-5-2",
              displayName: "Mythos 5.2",
              description: "Verified access",
              supportsEffort: true,
              supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
              supportsFastMode: true,
              supportsThinkingOff: false,
            },
          ],
        };
      },
    });
    const options = { scope: "workspace" as const, cwd: configDir, force: true };
    const failed = await client.fetchCatalog(options);
    expect(failed.models.some((model) => model.id === "claude-mythos-5-2")).toBe(false);
    expect(failed.incomplete).toBe(true);
    fail = false;
    const discovered = await client.fetchCatalog(options);
    expect(discovered.models.find((model) => model.id === "claude-mythos-5-2")).toMatchObject({
      id: "claude-mythos-5-2",
      label: "Mythos 5.2",
    });
    expect(discovered.incomplete).toBeUndefined();
  });

  it("skips spawning claude --version when discovery supplies claude_code_version", async () => {
    const configDir = await createClaudeConfigDir({});
    const resolveVersion = vi.fn(async () => "2.1.354");
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      resolveVersion,
      runtimeSettings: { env: { CLAUDE_CONFIG_DIR: configDir } },
      discoverModels: async () => ({
        claudeCodeVersion: "2.1.354",
        apiProvider: "firstParty",
        models: [
          {
            value: "default",
            resolvedModel: "claude-opus-5-6",
            displayName: "Default (recommended)",
            description: "Opus 5.6",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsThinkingOff: false,
          },
        ],
      }),
    });

    await client.fetchCatalog({ scope: "global", force: false });
    expect(resolveVersion).not.toHaveBeenCalled();
  });

  it("appends concrete models from Claude settings.json with thinking options", async () => {
    const customModelThinkingOptions = [
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High", isDefault: true },
      { id: "max", label: "Max" },
    ];
    const fableThinkingOptions = [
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
        thinkingOptions: customModelThinkingOptions,
      },
      {
        provider: "claude",
        id: "openrouter/anthropic/claude-sonnet-4.5",
        label: "openrouter/anthropic/claude-sonnet-4.5",
        description: "From Claude settings.json env.ANTHROPIC_MODEL",
        thinkingOptions: customModelThinkingOptions,
      },
      {
        provider: "claude",
        id: "ollama/qwen3-coder",
        label: "ollama/qwen3-coder",
        description: "From Claude settings.json env.ANTHROPIC_SMALL_FAST_MODEL",
        thinkingOptions: customModelThinkingOptions,
      },
      {
        provider: "claude",
        id: "claude-fable-5-1[1M]",
        label: "claude-fable-5-1[1M]",
        description: "From Claude settings.json env.ANTHROPIC_DEFAULT_FABLE_MODEL",
        thinkingOptions: fableThinkingOptions,
      },
      {
        provider: "claude",
        id: "bedrock-opus-from-env",
        label: "bedrock-opus-from-env",
        description: "From Claude settings.json env.ANTHROPIC_DEFAULT_OPUS_MODEL",
        thinkingOptions: customModelThinkingOptions,
      },
      {
        provider: "claude",
        id: "glm-5.1",
        label: "glm-5.1",
        description: "From Claude settings.json env.ANTHROPIC_DEFAULT_SONNET_MODEL",
        thinkingOptions: customModelThinkingOptions,
      },
      {
        provider: "claude",
        id: "glm-5",
        label: "glm-5",
        description: "From Claude settings.json env.ANTHROPIC_DEFAULT_HAIKU_MODEL",
        thinkingOptions: customModelThinkingOptions,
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
    expect(resolveClaudeDisabledThinkingForModel("claude-opus-5[1m]")).toEqual({
      supported: true,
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
    expect(claudeManifestModelSupportsFastMode("claude-fable-5-2")).toBe(true);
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

  it("offers every effort level with medium as the default and always-on thinking", () => {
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
    expect(claudeManifestModelSupportsFastMode("claude-haiku-5-5")).toBe(false);
  });

  it("resolves suffixed and dated Haiku 5.5 IDs to the single catalog entry", () => {
    expect(findClaudeModel("claude-haiku-5-5[1m]")?.id).toBe("claude-haiku-5-5");
    expect(findClaudeModel("claude-haiku-5-5-20261007")?.id).toBe("claude-haiku-5-5");
    expect(findClaudeModel("claude-haiku-5-5-20261007[1m]")?.id).toBe("claude-haiku-5-5");
    expect(findClaudeModel("claude-haiku-5-5[1m]")?.contextWindowMaxTokens).toBe(1_000_000);
  });
});

describe("claudeManifestModelSupportsFastMode", () => {
  it("keeps fast mode strict to first-party manifest model IDs", () => {
    expect(normalizeClaudeManifestModelId("openrouter/anthropic/claude-opus-4-8")).toBeNull();
    expect(claudeManifestModelSupportsFastMode("openrouter/anthropic/claude-opus-4-8")).toBe(false);
    expect(claudeManifestModelSupportsFastMode("claude-opus-4-8-20260101")).toBe(true);
  });

  it("matches live 2.1.354 fast mode support across Claude 5 models", () => {
    expect(claudeManifestModelSupportsFastMode("claude-opus-5-6")).toBe(false);
    expect(claudeManifestModelSupportsFastMode("claude-opus-5-5")).toBe(true);
    expect(claudeManifestModelSupportsFastMode("claude-opus-5")).toBe(true);
    expect(claudeManifestModelSupportsFastMode("claude-fable-5-2")).toBe(true);
    expect(claudeManifestModelSupportsFastMode("claude-sonnet-5-6")).toBe(false);
    expect(claudeManifestModelSupportsFastMode("claude-sonnet-5-5")).toBe(false);
    expect(claudeManifestModelSupportsFastMode("claude-sonnet-5")).toBe(false);
    expect(claudeManifestModelSupportsFastMode("claude-fable-5")).toBe(false);
    expect(claudeManifestModelSupportsFastMode("claude-fable-5-1")).toBe(false);
  });
});

describe("Claude discovery-first catalog synthesis", () => {
  const xhighEfforts = ["low", "medium", "high", "xhigh", "max"] as const;
  const standardEfforts = ["low", "medium", "high", "max"] as const;
  const discoveredRow = (
    value: string,
    resolvedModel: string,
    displayName: string,
    extra: Partial<ClaudeDiscoveryResult["models"][number]> = {},
  ): ClaudeDiscoveryResult["models"][number] => ({
    value,
    resolvedModel,
    displayName,
    description: "",
    supportsEffort: true,
    supportedEffortLevels: xhighEfforts,
    supportsAdaptiveThinking: true,
    supportsAutoMode: true,
    supportsThinkingOff: false,
    ...extra,
  });

  const oauth21354Discovery: ClaudeDiscoveryResult = {
    claudeCodeVersion: "2.1.354",
    apiProvider: "firstParty",
    fastModeDisabledReason: "sdk_opt_in_required",
    models: [
      discoveredRow("default", "claude-opus-5-6", "Default (recommended)", {
        description: "Opus 5.6 · For complex work and everyday tasks",
      }),
      discoveredRow("opus", "claude-opus-5-6", "Opus 5.6", {
        description: "For complex work and everyday tasks",
      }),
      discoveredRow("fable", "claude-fable-5-2", "Fable 5.2", { supportsFastMode: true }),
      discoveredRow("sonnet", "claude-sonnet-5-6", "Sonnet 5.6"),
      discoveredRow("haiku", "claude-haiku-5-5", "Haiku 5.5"),
      discoveredRow("claude-opus-5-5", "claude-opus-5-5", "Opus 5.5", {
        overflow: true,
        supportsFastMode: true,
      }),
      discoveredRow("claude-sonnet-5-5", "claude-sonnet-5-5", "Sonnet 5.5", { overflow: true }),
      discoveredRow("claude-fable-5-1", "claude-fable-5-1", "Fable 5.1", { overflow: true }),
      {
        value: "claude-haiku-4-5-20251001",
        resolvedModel: "claude-haiku-4-5-20251001",
        displayName: "Haiku 4.5",
        description: "Fastest for quick answers",
        overflow: true,
        supportsThinkingOff: true,
      },
      discoveredRow("claude-sonnet-5", "claude-sonnet-5", "Sonnet 5", {
        overflow: true,
        supportsThinkingOff: true,
      }),
      discoveredRow("claude-opus-5", "claude-opus-5", "Opus 5", {
        overflow: true,
        supportsFastMode: true,
        supportsThinkingOff: true,
      }),
      discoveredRow("claude-fable-5", "claude-fable-5", "Fable 5", { overflow: true }),
      discoveredRow("claude-opus-4-8", "claude-opus-4-8", "Opus 4.8", {
        overflow: true,
        supportsFastMode: true,
        supportsThinkingOff: true,
      }),
      discoveredRow("claude-opus-4-7", "claude-opus-4-7", "Opus 4.7", {
        overflow: true,
        supportsThinkingOff: true,
      }),
      discoveredRow("claude-opus-4-6", "claude-opus-4-6", "Opus 4.6", {
        overflow: true,
        supportedEffortLevels: standardEfforts,
        supportsFastMode: true,
        supportsThinkingOff: true,
      }),
    ],
  };

  it("synthesizes first-party OAuth 15-row discovery with dedupe, overflow legacy, manifest overlay, and [1m] siblings", () => {
    const models = synthesizeDiscoveredClaudeCatalog({
      discovery: oauth21354Discovery,
    });
    expect(models).not.toBeNull();
    if (!models) throw new Error("Expected synthesized catalog");

    const byId = new Map(models.map((m) => [m.id, m]));
    // default + opus collapse to a single claude-opus-5-6 entry with isDefault and clean label
    expect(models.filter((m) => m.id === "claude-opus-5-6")).toHaveLength(1);
    expect(byId.get("claude-opus-5-6")).toMatchObject({
      id: "claude-opus-5-6",
      label: "Opus 5.6",
      isDefault: true,
      contextWindowMaxTokens: 1_000_000,
      defaultThinkingOptionId: "medium",
    });
    expect(byId.get("claude-opus-5-6")?.legacy).toBeUndefined();
    expect(byId.get("claude-opus-5-6")?.metadata?.supportsFastMode).toBeUndefined();

    // Non-overflow current models
    const currentIds = models
      .filter((m) => m.isSelectable !== false && m.legacy !== true)
      .map((m) => m.id);
    expect(currentIds).toEqual([
      "claude-opus-5-6",
      "claude-fable-5-2",
      "claude-sonnet-5-6",
      "claude-haiku-5-5",
    ]);

    // Overflow rows marked legacy, including exact dated Haiku 4.5 ID with alias for persisted sessions
    expect(byId.get("claude-haiku-4-5-20251001")).toMatchObject({
      id: "claude-haiku-4-5-20251001",
      label: "Haiku 4.5",
      legacy: true,
      contextWindowMaxTokens: 200_000,
      aliases: ["claude-haiku-4-5"],
    });
    expect(byId.get("claude-haiku-4-5-20251001")?.thinkingOptions).toBeUndefined();

    // First-party [1m] siblings added ONLY for present base models
    expect(byId.get("claude-opus-4-8[1m]")).toMatchObject({
      id: "claude-opus-4-8[1m]",
      legacy: true,
      contextWindowMaxTokens: 1_000_000,
      metadata: { supportsFastMode: true },
    });
    expect(byId.get("claude-sonnet-5[1m]")?.contextWindowMaxTokens).toBe(1_000_000);
    expect(byId.get("claude-opus-4-7[1m]")?.metadata?.supportsFastMode).toBeUndefined();
    expect(byId.get("claude-opus-4-6[1m]")?.metadata?.supportsFastMode).toBe(true);
    // claude-sonnet-4-6 was absent from discovery, so its [1m] sibling is NOT injected
    expect(byId.has("claude-sonnet-4-6")).toBe(false);
    expect(byId.has("claude-sonnet-4-6[1m]")).toBe(false);

    // COMPAT non-selectable claude-fable-5[1m] entry preserved
    expect(byId.get("claude-fable-5")?.aliases).toEqual(["claude-fable-5[1m]"]);
    expect(byId.get("claude-fable-5[1m]")?.isSelectable).toBe(false);
  });

  it("folds older version-filtered manifest rows as legacy on first-party 5-row API-key alias discovery", () => {
    const models = synthesizeDiscoveredClaudeCatalog({
      discovery: {
        claudeCodeVersion: "2.1.354",
        apiProvider: "firstParty",
        models: [
          {
            value: "default",
            resolvedModel: "claude-opus-5-6",
            displayName: "Default (recommended)",
            description: "Opus 5.6",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsThinkingOff: false,
          },
          {
            value: "opus",
            resolvedModel: "claude-opus-5-6",
            displayName: "Opus",
            description: "Complex work",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsThinkingOff: false,
          },
          {
            value: "fable",
            resolvedModel: "claude-fable-5-2",
            displayName: "Fable",
            description: "Hardest tasks",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsFastMode: true,
            supportsThinkingOff: false,
          },
          {
            value: "sonnet",
            resolvedModel: "claude-sonnet-5-6",
            displayName: "Sonnet",
            description: "Everyday tasks",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsThinkingOff: false,
          },
          {
            value: "haiku",
            resolvedModel: "claude-haiku-5-5",
            displayName: "Haiku",
            description: "Quick answers",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsThinkingOff: false,
          },
        ],
      },
    });
    expect(models).not.toBeNull();
    if (!models) throw new Error("Expected synthesized catalog");

    const byId = new Map(models.map((m) => [m.id, m]));
    // Bare alias display names ("Opus", "Sonnet", "Fable", "Haiku") formatted from id
    expect(byId.get("claude-opus-5-6")?.label).toBe("Opus 5.6");
    expect(byId.get("claude-fable-5-2")?.label).toBe("Fable 5.2");
    expect(byId.get("claude-sonnet-5-6")?.label).toBe("Sonnet 5.6");
    expect(byId.get("claude-haiku-5-5")?.label).toBe("Haiku 5.5");

    // Older manifest rows folded in as legacy
    expect(byId.get("claude-opus-5-5")?.legacy).toBe(true);
    expect(byId.get("claude-sonnet-5")?.legacy).toBe(true);
    expect(byId.get("claude-opus-4-8[1m]")?.legacy).toBe(true);
    expect(byId.get("claude-haiku-4-5")?.legacy).toBe(true);
    // Mythos never injected in 5-row fallback
    expect(models.some((m) => m.id.startsWith("claude-mythos-"))).toBe(false);
  });

  it("suppresses Fast Mode across 5-row legacy fallback rows when fast_mode_disabled_reason blocks the environment", () => {
    const models = synthesizeDiscoveredClaudeCatalog({
      discovery: {
        claudeCodeVersion: "2.1.354",
        apiProvider: "firstParty",
        fastModeDisabledReason: "disabled_by_env",
        models: [
          discoveredRow("default", "claude-opus-5-6", "Default (recommended)"),
          discoveredRow("opus", "claude-opus-5-6", "Opus"),
          discoveredRow("fable", "claude-fable-5-2", "Fable", { supportsFastMode: true }),
          discoveredRow("sonnet", "claude-sonnet-5-6", "Sonnet"),
          discoveredRow("haiku", "claude-haiku-5-5", "Haiku"),
        ],
      },
    });
    expect(models).not.toBeNull();
    // Neither discovered rows (Fable 5.2) nor folded legacy manifest rows (Opus 5.5, Opus 5) may expose Fast Mode.
    expect(
      models?.find((m) => m.id === "claude-fable-5-2")?.metadata?.supportsFastMode,
    ).toBeUndefined();
    expect(
      models?.find((m) => m.id === "claude-opus-5-5")?.metadata?.supportsFastMode,
    ).toBeUndefined();
    expect(
      models?.find((m) => m.id === "claude-opus-5")?.metadata?.supportsFastMode,
    ).toBeUndefined();
  });

  it("suppresses first-party enrichment independently for custom base URL and restricted settings.json", async () => {
    const fiveRowDiscovery: ClaudeDiscoveryResult = {
      claudeCodeVersion: "2.1.354",
      apiProvider: "firstParty",
      models: [
        discoveredRow("default", "claude-opus-5-6", "Default (recommended)"),
        discoveredRow("opus", "claude-opus-5-6", "Opus"),
        discoveredRow("fable", "claude-fable-5-2", "Fable"),
        discoveredRow("sonnet", "claude-sonnet-5-6", "Sonnet"),
        discoveredRow("haiku", "claude-haiku-5-5", "Haiku"),
      ],
    };

    const fetchWithSettings = async (settings: Record<string, unknown>) => {
      const configDir = await createClaudeConfigDir(settings);
      const client = new ClaudeAgentClient({
        logger: createTestLogger(),
        runtimeSettings: { env: { CLAUDE_CONFIG_DIR: configDir } },
        discoverModels: async () => fiveRowDiscovery,
      });
      return await client.fetchCatalog({ scope: "global", force: false });
    };

    const unrestricted = await fetchWithSettings({});
    expect(unrestricted.models.some((m) => m.id === "claude-opus-5-5")).toBe(true);
    expect(unrestricted.models.some((m) => m.id === "claude-opus-4-8[1m]")).toBe(true);

    const customBaseUrlOnly = await fetchWithSettings({
      env: { ANTHROPIC_BASE_URL: "https://gateway.example.com" },
    });
    expect(customBaseUrlOnly.models.map((m) => m.id)).toEqual([
      "claude-opus-5-6",
      "claude-fable-5-2",
      "claude-sonnet-5-6",
      "claude-haiku-5-5",
    ]);

    const restrictedPickerOnly = await fetchWithSettings({
      availableModels: [
        "claude-opus-5-6",
        "claude-fable-5-2",
        "claude-sonnet-5-6",
        "claude-haiku-5-5",
      ],
    });
    expect(restrictedPickerOnly.models.map((m) => m.id)).toEqual([
      "claude-opus-5-6",
      "claude-fable-5-2",
      "claude-sonnet-5-6",
      "claude-haiku-5-5",
    ]);
  });

  it("preserves Bedrock and Vertex native IDs, ranks legacy by family version, and never injects first-party rows", () => {
    const bedrockModels = synthesizeDiscoveredClaudeCatalog({
      discovery: {
        claudeCodeVersion: "2.1.354",
        apiProvider: "bedrock",
        fastModeDisabledReason: "not_first_party",
        models: [
          {
            value: "default",
            resolvedModel: "us.anthropic.claude-opus-5-6-v1:0",
            displayName: "Default (recommended)",
            description: "Opus 5.6",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsThinkingOff: false,
          },
          {
            value: "us.anthropic.claude-opus-5-5-v1:0",
            resolvedModel: "us.anthropic.claude-opus-5-5-v1:0",
            displayName: "Opus 5.5",
            description: "Previous Opus",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsThinkingOff: false,
          },
          {
            value: "sonnet",
            resolvedModel: "us.anthropic.claude-sonnet-5-6-v1:0",
            displayName: "Sonnet",
            description: "Sonnet 5.6",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsThinkingOff: false,
          },
          {
            value: "haiku",
            resolvedModel: "us.anthropic.claude-haiku-5-5-v1:0",
            displayName: "Haiku",
            description: "Haiku 5.5",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsThinkingOff: false,
          },
        ],
      },
    });
    expect(bedrockModels?.map((m) => m.id)).toEqual([
      "us.anthropic.claude-opus-5-6-v1:0",
      "us.anthropic.claude-opus-5-5-v1:0",
      "us.anthropic.claude-sonnet-5-6-v1:0",
      "us.anthropic.claude-haiku-5-5-v1:0",
    ]);
    expect(bedrockModels?.find((m) => m.id === "us.anthropic.claude-opus-5-6-v1:0")).toMatchObject({
      label: "Opus 5.6",
      isDefault: true,
      contextWindowMaxTokens: 1_000_000,
      defaultThinkingOptionId: "medium",
    });
    expect(bedrockModels?.find((m) => m.id === "us.anthropic.claude-opus-5-5-v1:0")?.legacy).toBe(
      true,
    );
    expect(bedrockModels?.find((m) => m.id === "us.anthropic.claude-sonnet-5-6-v1:0")?.label).toBe(
      "Sonnet 5.6",
    );
    expect(bedrockModels?.some((m) => m.id.endsWith("[1m]"))).toBe(false);

    const vertexModels = synthesizeDiscoveredClaudeCatalog({
      discovery: {
        claudeCodeVersion: "2.1.354",
        apiProvider: "vertex",
        fastModeDisabledReason: "not_first_party",
        models: [
          {
            value: "default",
            resolvedModel: "claude-opus-5-6@20261221",
            displayName: "Default (recommended)",
            description: "",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsThinkingOff: false,
          },
          {
            value: "claude-opus-4-8@20260101",
            resolvedModel: "claude-opus-4-8@20260101",
            displayName: "Opus 4.8",
            description: "",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsThinkingOff: true,
          },
        ],
      },
    });
    expect(vertexModels?.map((m) => m.id)).toEqual([
      "claude-opus-5-6@20261221",
      "claude-opus-4-8@20260101",
    ]);
    expect(vertexModels?.[0]).toMatchObject({
      label: "Opus 5.6",
      isDefault: true,
      contextWindowMaxTokens: 1_000_000,
    });
    expect(vertexModels?.[1]).toMatchObject({
      label: "Opus 4.8",
      legacy: true,
      contextWindowMaxTokens: 200_000,
    });
  });

  it("preserves restricted custom gateway / modelPicker.options verbatim with zero native leakage (#8321)", () => {
    const models = synthesizeDiscoveredClaudeCatalog({
      hasRestrictedSettings: true,
      isCustomGatewayEnv: true,
      discovery: {
        claudeCodeVersion: "2.1.354",
        apiProvider: "firstParty",
        models: [
          {
            value: "default",
            resolvedModel: "claude-sonnet-5",
            displayName: "Gateway Sonnet 5",
            description: "Default gateway model",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high"],
            supportsThinkingOff: false,
          },
          {
            value: "claude-sonnet-5.5",
            resolvedModel: "claude-sonnet-5.5",
            displayName: "Gateway Sonnet 5.5",
            description: "Exact gateway ID",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsThinkingOff: false,
          },
          {
            value: "claude_4_5_haiku",
            resolvedModel: "claude_4_5_haiku",
            displayName: "Gateway Haiku 4.5",
            description: "Fast gateway model",
          },
        ],
      },
    });

    expect(models?.map((m) => ({ id: m.id, label: m.label, isDefault: m.isDefault }))).toEqual([
      { id: "claude-sonnet-5", label: "Gateway Sonnet 5", isDefault: true },
      { id: "claude-sonnet-5.5", label: "Gateway Sonnet 5.5", isDefault: undefined },
      { id: "claude_4_5_haiku", label: "Gateway Haiku 4.5", isDefault: undefined },
    ]);
    // Zero native manifest rows or [1m] siblings leaked
    expect(models?.some((m) => m.id === "claude-sonnet-5[1m]")).toBe(false);
    expect(models?.some((m) => m.id === "claude-opus-5-6")).toBe(false);
    expect(models?.some((m) => m.id === "claude-fable-5-2")).toBe(false);
  });

  it("does not inject older manifest rows when a restricted alias subset omits built-in families", () => {
    const models = synthesizeDiscoveredClaudeCatalog({
      discovery: {
        claudeCodeVersion: "2.1.354",
        apiProvider: "firstParty",
        models: [
          {
            value: "default",
            resolvedModel: "claude-sonnet-5-6",
            displayName: "Default (recommended)",
            description: "Restricted to Sonnet only",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsThinkingOff: false,
          },
          {
            value: "sonnet",
            resolvedModel: "claude-sonnet-5-6",
            displayName: "Sonnet 5.6",
            description: "Restricted to Sonnet only",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsThinkingOff: false,
          },
        ],
      },
    });
    expect(models?.map((m) => m.id)).toEqual(["claude-sonnet-5-6"]);
  });

  it("demotes claude-opus-5-6 to legacy via family-version rank when a day-0 model arrives without overflow", () => {
    const models = synthesizeDiscoveredClaudeCatalog({
      discovery: {
        claudeCodeVersion: "2.1.400",
        apiProvider: "bedrock",
        models: [
          {
            value: "default",
            resolvedModel: "us.anthropic.claude-opus-5-7-v1:0",
            displayName: "Default (recommended)",
            description: "Day-0 Bedrock Opus",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsThinkingOff: false,
          },
          {
            value: "us.anthropic.claude-opus-5-6-v1:0",
            resolvedModel: "us.anthropic.claude-opus-5-6-v1:0",
            displayName: "Opus 5.6",
            description: "Previous Bedrock Opus",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsThinkingOff: false,
          },
        ],
      },
    });
    expect(models?.find((m) => m.id === "us.anthropic.claude-opus-5-7-v1:0")).toMatchObject({
      label: "Opus 5.7",
      isDefault: true,
    });
    expect(
      models?.find((m) => m.id === "us.anthropic.claude-opus-5-7-v1:0")?.legacy,
    ).toBeUndefined();
    expect(models?.find((m) => m.id === "us.anthropic.claude-opus-5-6-v1:0")?.legacy).toBe(true);
  });

  it("handles a synthetic day-0 model (claude-opus-5-7) with clean label, controls, guards, and legacy demotion", async () => {
    const configDir = await createClaudeConfigDir({});
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      runtimeSettings: { env: { CLAUDE_CONFIG_DIR: configDir } },
      resolveBinary: async () => "/test/claude",
      discoverModels: async () => ({
        claudeCodeVersion: "2.1.400",
        apiProvider: "firstParty",
        fastModeDisabledReason: "sdk_opt_in_required",
        models: [
          {
            value: "default",
            resolvedModel: "claude-opus-5-7",
            displayName: "Default (recommended)",
            description: "Next-gen flagship",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsFastMode: true,
            supportsThinkingOff: false,
          },
          {
            value: "claude-opus-5-6",
            resolvedModel: "claude-opus-5-6",
            displayName: "Opus 5.6",
            description: "Previous release",
            overflow: true,
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsThinkingOff: false,
          },
        ],
      }),
    });

    const { models } = await client.fetchCatalog({ scope: "global", force: false });
    expect(models.find((m) => m.id === "claude-opus-5-7")).toMatchObject({
      id: "claude-opus-5-7",
      label: "Opus 5.7",
      isDefault: true,
      metadata: { supportsFastMode: true },
    });
    expect(models.find((m) => m.id === "claude-opus-5-7")?.legacy).toBeUndefined();
    expect(models.find((m) => m.id === "claude-opus-5-6")?.legacy).toBe(true);

    // Composer controls automatically include Fast + Ultracode for synthetic day-0 model
    const controls = await client.listControls({
      provider: "claude",
      cwd: configDir,
      model: "claude-opus-5-7",
    });
    expect(controls.controls.map((c) => c.key)).toEqual(["fast_mode", "ultracode"]);

    // Session guards accept fast_mode & ultracode and reject thinking=off
    const session = await client.createSession({
      provider: "claude",
      cwd: configDir,
      model: "claude-opus-5-7",
      providerOptions: { fast_mode: true, ultracode: true },
    });
    try {
      expect(session.openOptionsPatch).toEqual({});
      expect(session.controls?.map((c) => c.key)).toEqual(["fast_mode", "ultracode"]);
      await expect(session.setThinkingOption?.("off")).rejects.toThrow(
        "Thinking option 'off' is not available for model 'claude-opus-5-7'",
      );
    } finally {
      await session.close();
    }
  });

  it("trusts live SDK capabilities over stale manifest flags in catalog and session guards", async () => {
    const configDir = await createClaudeConfigDir({});
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      runtimeSettings: { env: { CLAUDE_CONFIG_DIR: configDir } },
      resolveBinary: async () => "/test/claude",
      discoverModels: async () => ({
        claudeCodeVersion: "2.1.354",
        apiProvider: "firstParty",
        models: [
          // Manifest claims claude-opus-5-5 has fast mode -> live SDK omits it
          {
            value: "default",
            resolvedModel: "claude-opus-5-5",
            displayName: "Opus 5.5",
            description: "",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsThinkingOff: true,
          },
          // Manifest claims claude-sonnet-5-6 lacks fast mode -> live SDK enables it
          {
            value: "sonnet",
            resolvedModel: "claude-sonnet-5-6",
            displayName: "Sonnet 5.6",
            description: "",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high"],
            supportsFastMode: true,
            supportsThinkingOff: false,
          },
        ],
      }),
    });

    const { models } = await client.fetchCatalog({ scope: "global", force: false });

    // Opus 5.5: Fast Mode disabled by live SDK, Thinking Off enabled by live SDK
    const opus55Caps = resolveClaudeModelCapabilities("claude-opus-5-5", {
      catalogModels: models,
    });
    expect(opus55Caps.supportsFastMode).toBe(false);
    expect(opus55Caps.supportsThinkingDisabled).toBe(true);

    // Sonnet 5.6: Fast Mode enabled by live SDK, Ultracode disabled because xhigh omitted
    const sonnet56Caps = resolveClaudeModelCapabilities("claude-sonnet-5-6", {
      catalogModels: models,
    });
    expect(sonnet56Caps.supportsFastMode).toBe(true);
    expect(sonnet56Caps.supportsUltracode).toBe(false);

    // Session enforces the live SDK overrides
    const opusSession = await client.createSession({
      provider: "claude",
      cwd: configDir,
      model: "claude-opus-5-5",
      providerOptions: { fast_mode: true },
    });
    try {
      expect(opusSession.openOptionsPatch).toEqual({ fast_mode: false });
      await expect(opusSession.setThinkingOption?.("off")).resolves.toBeUndefined();
    } finally {
      await opusSession.close();
    }

    const sonnetControls = await client.listControls({
      provider: "claude",
      cwd: configDir,
      model: "claude-sonnet-5-6",
    });
    expect(sonnetControls.controls.map((c) => c.key)).toEqual(["fast_mode"]);
  });

  it("formats generic Claude model labels cleanly from IDs across providers", () => {
    expect(formatClaudeModelLabelFromId("claude-opus-5-7")).toBe("Opus 5.7");
    expect(formatClaudeModelLabelFromId("claude-opus-5-20260724")).toBe("Opus 5");
    expect(formatClaudeModelLabelFromId("claude-haiku-4-5-20251001")).toBe("Haiku 4.5");
    expect(formatClaudeModelLabelFromId("claude-opus-4-8[1m]")).toBe("Opus 4.8 1M");
    expect(formatClaudeModelLabelFromId("us.anthropic.claude-opus-5-7-20270101-v1:0")).toBe(
      "Opus 5.7",
    );
    expect(formatClaudeModelLabelFromId("claude-sonnet-5-6@20261221")).toBe("Sonnet 5.6");
    expect(formatClaudeModelLabelFromId("claude_4_5_haiku")).toBeNull();
  });

  it("returns a stable opaque fingerprint that changes independently on settings and binary edits", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-fp-"));
    createdClaudeConfigDirs.push(dir);
    const binPath = path.join(dir, "claude");
    const settingsPath = path.join(dir, "settings.json");
    await fs.writeFile(binPath, "#!/bin/sh\necho 2.1.354\n");

    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      resolveBinary: async () => binPath,
      runtimeSettings: { env: { CLAUDE_CONFIG_DIR: dir } },
    });

    const initial = await client.getCatalogBinaryFingerprint();
    expect(initial).toBeDefined();
    expect(await client.getCatalogBinaryFingerprint()).toBe(initial);

    await fs.writeFile(settingsPath, JSON.stringify({ model: "claude-sonnet-5-6" }));
    const afterSettingsCreate = await client.getCatalogBinaryFingerprint();
    expect(afterSettingsCreate).toBeDefined();
    expect(afterSettingsCreate).not.toBe(initial);
    expect(await client.getCatalogBinaryFingerprint()).toBe(afterSettingsCreate);

    await fs.writeFile(binPath, "#!/bin/sh\necho 2.1.400-longer-binary\n");
    const afterBinaryUpgrade = await client.getCatalogBinaryFingerprint();
    expect(afterBinaryUpgrade).toBeDefined();
    expect(afterBinaryUpgrade).not.toBe(afterSettingsCreate);
    expect(await client.getCatalogBinaryFingerprint()).toBe(afterBinaryUpgrade);
  });

  it("fingerprints and launches the same profile-PATH claude binary without probing on warm reads", async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-two-path-"));
    createdClaudeConfigDirs.push(rootDir);
    const daemonBinDir = path.join(rootDir, "daemon-bin");
    const profileBinDir = path.join(rootDir, "profile-bin");
    const configDir = path.join(rootDir, "config");
    const execMarkerPath = path.join(rootDir, "profile-bin-executed.txt");
    await Promise.all([
      fs.mkdir(daemonBinDir, { recursive: true }),
      fs.mkdir(profileBinDir, { recursive: true }),
      fs.mkdir(configDir, { recursive: true }),
    ]);

    const isWin = process.platform === "win32";
    const binName = isWin ? "claude.cmd" : "claude";
    const daemonBin = path.join(daemonBinDir, binName);
    const profileBin = path.join(profileBinDir, binName);
    const writeFakeBin = async (target: string, versionText: string, marker?: string) => {
      if (isWin) {
        const markerLine = marker ? `echo ran>>"${marker}"\r\n` : "";
        await fs.writeFile(target, `@echo off\r\n${markerLine}echo ${versionText}\r\n`);
      } else {
        const markerLine = marker ? `echo ran >> "${marker}"\n` : "";
        await fs.writeFile(target, `#!/bin/sh\n${markerLine}echo ${versionText}\n`);
        await fs.chmod(target, 0o755);
      }
    };
    await writeFakeBin(daemonBin, "2.1.300");
    await writeFakeBin(profileBin, "2.1.354", execMarkerPath);

    const pathKey = process.env.Path !== undefined ? "Path" : "PATH";
    const existingPath = process.env[pathKey] ?? "";
    vi.stubEnv(pathKey, `${daemonBinDir}${path.delimiter}${existingPath}`);
    invalidateExecutableCache();

    let discoveredBinary: string | undefined;
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      runtimeSettings: {
        env: {
          CLAUDE_CONFIG_DIR: configDir,
          [pathKey]: `${profileBinDir}${path.delimiter}${existingPath}`,
        },
      },
      discoverModels: async ({ resolveBinary }) => {
        discoveredBinary = await resolveBinary();
        return {
          claudeCodeVersion: "2.1.354",
          apiProvider: "firstParty",
          models: [discoveredRow("default", "claude-opus-5-6", "Default (recommended)")],
        };
      },
    });

    try {
      await client.fetchCatalog({ scope: "global", force: false });
      expect(discoveredBinary).toBeDefined();
      expect(path.resolve(discoveredBinary!)).toBe(path.resolve(profileBin));

      // Clear any marker created by discovery's initial binary probe, then verify warm
      // fingerprint reads do not execute the binary.
      await fs.rm(execMarkerPath, { force: true });
      const initialFingerprint = await client.getCatalogBinaryFingerprint();
      expect(initialFingerprint).toBeDefined();
      await expect(fs.access(execMarkerPath)).rejects.toThrow();

      // Upgrading the daemon-PATH binary (unused by this profile) must not bust the fingerprint.
      await writeFakeBin(daemonBin, "2.1.999-upgraded-daemon-binary-longer");
      expect(await client.getCatalogBinaryFingerprint()).toBe(initialFingerprint);

      // Upgrading the profile-PATH binary (actually used for discovery) must bust the fingerprint.
      await writeFakeBin(profileBin, "2.1.400-upgraded-profile-binary-longer", execMarkerPath);
      const upgradedFingerprint = await client.getCatalogBinaryFingerprint();
      expect(upgradedFingerprint).toBeDefined();
      expect(upgradedFingerprint).not.toBe(initialFingerprint);
      await expect(fs.access(execMarkerPath)).rejects.toThrow();
    } finally {
      invalidateExecutableCache();
    }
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
      const pending = discoverClaudeModels(
        { resolveBinary: async () => "/claude", env: {} },
        () => {
          markOpened();
          return {
            initializationResult: () => new Promise(() => {}),
            close: () => {
              closed = true;
            },
          };
        },
      );
      const settled = expect(pending).rejects.toThrow("Claude model discovery timed out");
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
      initializationResult: () => Promise<
        Partial<SDKControlInitializeResponse> & Record<string, unknown>
      > = () => new Promise(() => {}),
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

    async function answerAtOnce() {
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
