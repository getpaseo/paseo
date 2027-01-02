import { describe, expect, it } from "vitest";

import {
  ClaudeModelAccess,
  findRefusedClaudeModels,
  withoutRefusedModels,
} from "./model-access.js";
import type { DiscoveredClaudeModel, OpenDiscoveryQuery } from "./model-discovery.js";
import { resolveDiscoveredClaudeCatalog } from "./models.js";

const OPTIONS = { resolveBinary: async () => "/claude", env: { CLAUDE_CODE_USE_VERTEX: "1" } };

/** Answers `set_model` as Claude Code does; `verdicts` holds the refusals by model ID. */
function fakeClaude(verdicts: Record<string, string>) {
  const checked: string[] = [];
  const envs: NodeJS.ProcessEnv[] = [];
  const openQuery: OpenDiscoveryQuery = (input) => {
    envs.push(input.options.env ?? {});
    return {
      initializationResult: async () => ({}),
      setModel: async (id) => {
        checked.push(id!);
        const verdict = verdicts[id!];
        if (verdict) throw new Error(verdict);
      },
      close: () => {},
    };
  };
  return { openQuery, checked, envs };
}

const notFound = (id: string) => `Model '${id}' not found`;

function row(value: string, resolvedModel = value, overflow?: boolean): DiscoveredClaudeModel {
  return {
    value,
    resolvedModel,
    displayName: value === "default" ? "Default" : "",
    description: value === "default" ? "Use the default model (currently Opus 5.6)" : "",
    ...(overflow === undefined ? {} : { overflow }),
  };
}

const VERTEX_ROWS = [
  row("default", "claude-opus-5-6"),
  row("claude-fable-5-2"),
  row("claude-sonnet-5-6"),
  row("claude-sonnet-5-5"),
  row("claude-sonnet-5"),
  row("claude-opus-5-6"),
  row("claude-opus-5-5"),
  row("claude-opus-5"),
  row("haiku", "claude-haiku-4-5@20251001"),
];

function catalogWithout(
  rows: DiscoveredClaudeModel[],
  refused: string[],
  stepIns: Record<string, string> = {},
) {
  return resolveDiscoveredClaudeCatalog({
    discovery: {
      claudeCodeVersion: "2.1.358",
      apiProvider: "vertex",
      models: withoutRefusedModels(rows, {
        refused: new Set(refused),
        stepIns: new Map(Object.entries(stepIns)),
      }),
    },
  })!.models;
}

describe("findRefusedClaudeModels", () => {
  it("finds the models that are missing, denied or blocked by an organization policy", async () => {
    const claude = fakeClaude({
      "claude-opus-5-6": notFound("claude-opus-5-6"),
      "claude-sonnet-5-6": 'API error: 403 [{"error":{"code":403}}] · model not changed',
      "claude-fable-5-2":
        "API error: 400 Organization Policy constraint constraints/vertexai.allowedModels violated for projects/p attempting to use a disallowed Gen AI model claude-fable-5-2.",
    });
    const { refused } = await findRefusedClaudeModels(
      ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2", "claude-opus-5-5"],
      OPTIONS,
      claude.openQuery,
    );
    expect([...refused]).toEqual(["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2"]);
  });

  it.each([
    "API error: 429 [] · model not changed",
    "API error: 500 [] · model not changed",
    "Authentication failed. Please check your API credentials.",
  ])("keeps a model whose check failed for another reason: %s", async (message) => {
    const claude = fakeClaude({ "claude-opus-5-6": message });
    const ids = ["claude-opus-5-6", "claude-opus-5-5"];
    const { refused, stepIns } = await findRefusedClaudeModels(ids, OPTIONS, claude.openQuery);
    expect([refused.size, stepIns.size]).toEqual([0, 0]);
  });

  it("keeps every model when the account is offered none", async () => {
    const ids = ["claude-opus-5-6", "claude-opus-5-5"];
    const claude = fakeClaude(Object.fromEntries(ids.map((id) => [id, notFound(id)])));
    const { refused, stepIns } = await findRefusedClaudeModels(ids, OPTIONS, claude.openQuery);
    expect([refused.size, stepIns.size]).toEqual([0, 0]);
  });

  it("checks a model once for both context sizes, and the default Opus too", async () => {
    const claude = fakeClaude({ "claude-opus-4-6": notFound("claude-opus-4-6") });
    const ids = ["claude-opus-4-6", "claude-opus-4-6[1m]", "claude-opus-5-6"];
    const { refused } = await findRefusedClaudeModels(ids, OPTIONS, claude.openQuery);
    expect(claude.checked).toEqual(["claude-opus-4-6", "claude-opus-5-6"]);
    expect([...refused]).toEqual(["claude-opus-4-6", "claude-opus-4-6[1m]"]);
    // Claude Code accepts the model this variable names, or its own default Opus, unchecked.
    expect(ids).not.toContain(claude.envs[0]?.ANTHROPIC_DEFAULT_OPUS_MODEL);
    expect(claude.envs[0]?.ANTHROPIC_DEFAULT_OPUS_MODEL).toBeTruthy();
    expect(claude.envs[0]?.CLAUDE_CODE_USE_VERTEX).toBe("1");
  });
});

describe("models Claude Code suggests without listing them", () => {
  const suggest = (id: string, instead: string) =>
    `Model '${id}' not found. Try '${instead}' instead`;

  it("checks them in turn until one is accepted", async () => {
    const claude = fakeClaude({
      "claude-fable-5-2": suggest("claude-fable-5-2", "claude-fable-5-1"),
      "claude-fable-5-1": suggest("claude-fable-5-1", "claude-fable-5"),
      "claude-sonnet-5-6": suggest("claude-sonnet-5-6", "claude-sonnet-5-5"),
      "claude-opus-5-6": suggest("claude-opus-5-6", "paseo-model-check"),
    });
    const { refused, stepIns } = await findRefusedClaudeModels(
      ["claude-fable-5-2", "claude-sonnet-5-6", "claude-sonnet-5-5", "claude-opus-5-6"],
      OPTIONS,
      claude.openQuery,
    );
    expect([...stepIns]).toEqual([["claude-fable-5-2", "claude-fable-5"]]);
    expect([...refused]).toEqual(["claude-fable-5-2", "claude-sonnet-5-6", "claude-opus-5-6"]);
    expect(claude.checked).toHaveLength(6);
  });

  it("lists one in the place of the refused model, with its effort levels", () => {
    const rows = [
      row("default", "claude-opus-5-5"),
      { ...row("claude-fable-5-2"), supportsEffort: true, supportedEffortLevels: ["low"] as const },
      row("claude-opus-5"),
    ];
    const models = catalogWithout(rows, ["claude-fable-5-2"], {
      "claude-fable-5-2": "claude-fable-5-1",
    });
    expect(models.map((model) => model.id)).toEqual([
      "claude-opus-5-5",
      "claude-fable-5-1",
      "claude-opus-5",
    ]);
    expect(models[1]).toMatchObject({ label: "Fable 5.1" });
    expect(models[1]?.legacy).toBeUndefined();
    expect(models[1]?.thinkingOptions?.map((option) => option.id)).toContain("xhigh");
  });
});

describe("ClaudeModelAccess", () => {
  it("asks again only when forced, when the settings change or after six hours", async () => {
    const claude = fakeClaude({ "claude-opus-5-6": notFound("claude-opus-5-6") });
    let now = 0;
    const access = new ClaudeModelAccess(claude.openQuery, () => now);
    const ask = async (fingerprint: string, force = false) => {
      const before = claude.checked.length;
      const ids = ["claude-opus-5-6", "claude-opus-5-5"];
      const { refused } = await access.refusedModels(ids, OPTIONS, { fingerprint, force });
      expect([...refused]).toEqual(["claude-opus-5-6"]);
      return claude.checked.length - before;
    };
    expect(await Promise.all([ask("a"), ask("a")])).toEqual([2, 2]);
    expect(claude.checked).toHaveLength(2);
    expect(await ask("a")).toBe(0);
    expect(await ask("a", true)).toBe(2);
    expect(await ask("b")).toBe(2);
    now = 6 * 60 * 60_000;
    expect(await ask("b")).toBe(2);
  });

  it("asks again after a check that failed", async () => {
    let opened = 0;
    const access = new ClaudeModelAccess(() => {
      opened += 1;
      throw new Error("no such file");
    });
    const ask = () =>
      access.refusedModels(["claude-opus-5-5"], OPTIONS, { fingerprint: "a", force: false });
    await expect(ask()).rejects.toThrow("no such file");
    await expect(ask()).rejects.toThrow("no such file");
    expect(opened).toBe(2);
  });
});

describe("withoutRefusedModels", () => {
  it("makes the previous release current and the default when the latest is refused", () => {
    const models = catalogWithout(VERTEX_ROWS, ["claude-opus-5-6", "claude-sonnet-5-6"]);
    expect(
      models.map(({ id, label, isDefault, legacy }) => [id, label, !!isDefault, !!legacy]),
    ).toEqual([
      ["claude-opus-5-5", "Opus 5.5", true, false],
      ["claude-fable-5-2", "Fable 5.2", false, false],
      ["claude-sonnet-5-5", "Sonnet 5.5", false, false],
      ["claude-sonnet-5", "Sonnet 5", false, true],
      ["claude-opus-5", "Opus 5", false, true],
      ["claude-haiku-4-5@20251001", "Haiku 4.5", false, false],
    ]);
    expect(models[0]?.description).not.toContain("5.6");
  });

  it("ranks by version when the rows were marked as previous releases", () => {
    const rows = [
      row("default", "claude-opus-5-5", false),
      row("claude-sonnet-5-6", undefined, false),
      row("claude-sonnet-5-5", undefined, true),
      row("claude-sonnet-5", undefined, true),
    ];
    const models = catalogWithout(rows, ["claude-sonnet-5-6"]);
    expect(models.filter((model) => model.legacy).map((model) => model.id)).toEqual([
      "claude-sonnet-5",
    ]);
  });

  it("moves the default to Sonnet, not to the costlier Fable, without any Opus", () => {
    const models = catalogWithout(VERTEX_ROWS, [
      "claude-opus-5-6",
      "claude-opus-5-5",
      "claude-opus-5",
    ]);
    expect(models.filter((model) => model.isDefault).map((model) => model.id)).toEqual([
      "claude-sonnet-5-6",
    ]);
  });
});
