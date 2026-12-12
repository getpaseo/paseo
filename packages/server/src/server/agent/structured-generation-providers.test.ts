import { describe, expect, test } from "vitest";

import { resolveStructuredGenerationProviders } from "./structured-generation-providers.js";
import type { ProviderSnapshotEntry } from "./agent-sdk-types.js";

const READY = "ready" as const;
const ERROR = "error" as const;

class ProviderSnapshots {
  readonly calls: Array<{ cwd?: string; wait?: boolean }> = [];

  constructor(private readonly entries: ProviderSnapshotEntry[]) {}

  async listProviders(input: { cwd?: string; wait?: boolean } = {}) {
    this.calls.push({ cwd: input.cwd, wait: input.wait });
    return this.entries;
  }
}

describe("resolveStructuredGenerationProviders", () => {
  test("tries only the configured models when metadata generation is manual", async () => {
    const snapshots = new ProviderSnapshots([
      {
        provider: "work-claude",
        status: READY,
        enabled: true,
        models: [
          { provider: "work-claude", id: "claude-haiku-2026", label: "Haiku", isDefault: true },
        ],
      },
      {
        provider: "opencode",
        status: READY,
        enabled: true,
        models: [{ provider: "opencode", id: "minimax-m3", label: "MiniMax M3", isDefault: true }],
      },
    ]);

    const providers = await resolveStructuredGenerationProviders({
      cwd: "/tmp/repo",
      providerSnapshotManager: snapshots,
      daemonConfig: {
        metadataGeneration: {
          providers: [
            { provider: "local-llm", model: "qwen-local" },
            { provider: "mock", model: "ten-second-stream" },
          ],
        },
      },
      currentSelection: { provider: "opencode", model: "minimax-m3" },
    });

    expect(providers).toEqual([
      { provider: "local-llm", model: "qwen-local" },
      { provider: "mock", model: "ten-second-stream" },
    ]);
    expect(snapshots.calls).toEqual([{ cwd: "/tmp/repo", wait: true }]);
  });

  test("falls back to dynamic defaults and current selection when no provider is configured", async () => {
    const snapshots = new ProviderSnapshots([
      {
        provider: "work-claude",
        status: READY,
        enabled: true,
        models: [
          { provider: "work-claude", id: "claude-haiku-2026", label: "Haiku", isDefault: true },
        ],
      },
      {
        provider: "work-codex",
        status: READY,
        enabled: true,
        models: [
          {
            provider: "work-codex",
            id: "gpt-5.4-mini-2026",
            label: "GPT 5.4 Mini",
            isDefault: true,
            thinkingOptions: [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium", isDefault: true },
            ],
            defaultThinkingOptionId: "medium",
          },
        ],
      },
      {
        provider: "router",
        status: READY,
        enabled: true,
        models: [
          { provider: "router", id: "minimax-m3-free", label: "MiniMax M3", isDefault: true },
          { provider: "router", id: "nemotron-3-super-free", label: "Nemotron 3 Super" },
        ],
      },
    ]);

    const providers = await resolveStructuredGenerationProviders({
      cwd: "/tmp/repo",
      providerSnapshotManager: snapshots,
      currentSelection: {
        provider: "focused-provider",
        model: "focused-model",
        thinkingOptionId: "high",
      },
    });

    expect(providers).toEqual([
      { provider: "work-claude", model: "claude-haiku-2026" },
      { provider: "work-codex", model: "gpt-5.4-mini-2026", thinkingOptionId: "low" },
      { provider: "router", model: "minimax-m3-free" },
      { provider: "router", model: "nemotron-3-super-free" },
      { provider: "focused-provider", model: "focused-model", thinkingOptionId: "high" },
    ]);
    expect(snapshots.calls).toEqual([{ cwd: "/tmp/repo", wait: true }]);
  });

  test.each([
    ["codex", "gpt-6-luna", "gpt-6.3-astra"],
    ["antigravity", "gemini-4-hydrogen", "gemini-4-neon"],
  ])(
    "tries the lightweight %s model after built-ins and before the draft",
    async (provider, light, model) => {
      const snapshots = new ProviderSnapshots([
        {
          provider: "other",
          status: READY,
          enabled: true,
          models: [
            { provider: "other", id: light, label: light },
            { provider: "other", id: "haiku", label: "Haiku" },
          ],
        },
        {
          provider,
          status: READY,
          enabled: true,
          models: [
            { provider, id: model, label: model, isDefault: true },
            {
              provider,
              id: light,
              label: light,
              thinkingOptions: [
                { id: "low", label: "Low" },
                { id: "high", label: "High" },
              ],
              defaultThinkingOptionId: "high",
            },
          ],
        },
      ]);
      const currentSelection = { provider, model, thinkingOptionId: "high" };

      const providers = await resolveStructuredGenerationProviders({
        cwd: "/tmp/repo",
        providerSnapshotManager: snapshots,
        currentSelection,
      });

      expect(providers).toEqual([
        { provider: "other", model: "haiku" },
        { provider, model: light, thinkingOptionId: "low" },
        currentSelection,
      ]);
    },
  );

  test("does not retry the selected lightweight model at a higher effort", async () => {
    const provider = "codex";
    const model = "gpt-6-luna";
    const snapshots = new ProviderSnapshots([
      {
        provider,
        enabled: true,
        status: READY,
        models: [
          { provider, id: model, label: model, thinkingOptions: [{ id: "low", label: "Low" }] },
        ],
      },
    ]);
    const options = {
      cwd: "/tmp/repo",
      providerSnapshotManager: snapshots,
      currentSelection: { provider, model, thinkingOptionId: "high" },
    };

    expect(await resolveStructuredGenerationProviders(options)).toEqual([
      { provider, model, thinkingOptionId: "low" },
    ]);
    expect(
      await resolveStructuredGenerationProviders({
        ...options,
        daemonConfig: { metadataGeneration: { providers: [options.currentSelection] } },
      }),
    ).toEqual([options.currentSelection]);
  });

  test("keeps the selected model when the local catalog has no selectable match", async () => {
    const snapshots = new ProviderSnapshots([
      {
        provider: "codex",
        status: READY,
        enabled: true,
        models: [
          { provider: "codex", id: "gpt-6-luna-pro", label: "gpt-6-luna-pro" },
          { provider: "codex", id: "gpt-6-luna", label: "Luna", isSelectable: false },
        ],
      },
      {
        provider: "antigravity",
        status: READY,
        enabled: true,
        models: [{ provider: "antigravity", id: "gemini-4-hydrogen", label: "Hydrogen" }],
      },
    ]);
    const options = { cwd: "/tmp/repo", providerSnapshotManager: snapshots };
    const currentSelection = {
      provider: "codex",
      model: "gpt-6.3-astra",
      thinkingOptionId: "high",
    };

    expect(await resolveStructuredGenerationProviders(options)).toEqual([]);
    expect(await resolveStructuredGenerationProviders({ ...options, currentSelection })).toEqual([
      currentSelection,
    ]);
  });

  test("falls back to the current selection when defaults do not match", async () => {
    const snapshots = new ProviderSnapshots([
      {
        provider: "current-provider",
        status: READY,
        enabled: true,
        models: [
          {
            provider: "current-provider",
            id: "selected-model",
            label: "Selected Model",
            isDefault: true,
          },
        ],
      },
    ]);

    const providers = await resolveStructuredGenerationProviders({
      cwd: "/tmp/repo",
      providerSnapshotManager: snapshots,
      currentSelection: {
        provider: "current-provider",
        model: "selected-model",
        thinkingOptionId: "medium",
      },
    });

    expect(providers).toEqual([
      { provider: "current-provider", model: "selected-model", thinkingOptionId: "medium" },
    ]);
  });

  test("resolves a provider-only current selection to that provider's default model", async () => {
    const snapshots = new ProviderSnapshots([
      {
        provider: "focused-provider",
        status: READY,
        enabled: true,
        models: [
          {
            provider: "focused-provider",
            id: "focused-default",
            label: "Focused Default",
            isDefault: true,
            defaultThinkingOptionId: "balanced",
          },
        ],
      },
    ]);

    const providers = await resolveStructuredGenerationProviders({
      cwd: "/tmp/repo",
      providerSnapshotManager: snapshots,
      currentSelection: { provider: "focused-provider" },
    });

    expect(providers).toEqual([
      { provider: "focused-provider", model: "focused-default", thinkingOptionId: "balanced" },
    ]);
  });

  test("normalizes configured nested-provider aliases from the provider snapshot", async () => {
    const snapshots = new ProviderSnapshots([
      {
        provider: "opencode",
        status: READY,
        enabled: true,
        models: [
          {
            provider: "opencode",
            id: "plexus/small-fast",
            label: "Small Fast",
            isDefault: true,
            metadata: {
              providerId: "plexus",
              modelId: "small-fast",
            },
          },
        ],
      },
    ]);

    const providers = await resolveStructuredGenerationProviders({
      cwd: "/tmp/repo",
      providerSnapshotManager: snapshots,
      daemonConfig: {
        metadataGeneration: {
          providers: [{ provider: "plexus", model: "small-fast" }],
        },
      },
    });

    expect(providers).toEqual([{ provider: "opencode", model: "plexus/small-fast" }]);
    expect(snapshots.calls).toEqual([{ cwd: "/tmp/repo", wait: true }]);
  });

  test("keeps explicit candidates when provider snapshots are in error state", async () => {
    const snapshots = new ProviderSnapshots([
      {
        provider: "current-provider",
        status: ERROR,
        enabled: true,
        error: "timed out",
      },
    ]);

    const providers = await resolveStructuredGenerationProviders({
      cwd: "/tmp/repo",
      providerSnapshotManager: snapshots,
      daemonConfig: {
        metadataGeneration: {
          providers: [{ provider: "current-provider", model: "configured-model" }],
        },
      },
      currentSelection: {
        provider: "current-provider",
        model: "selected-model",
        thinkingOptionId: "medium",
      },
    });

    expect(providers).toEqual([{ provider: "current-provider", model: "configured-model" }]);
    expect(snapshots.calls).toEqual([{ cwd: "/tmp/repo", wait: true }]);
  });
});
