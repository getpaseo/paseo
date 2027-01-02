import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect, vi } from "vitest";
import { createTempDirSync, removeTempDirSync } from "../../test-utils/temp-dir.js";
import { z } from "zod";
import { resolveStructuredGenerationProviders } from "./structured-generation-providers.js";
import {
  clearRejectedStructuredGenerationModels,
  getStructuredAgentResponse,
  generateStructuredAgentResponse,
  generateStructuredAgentResponseWithFallback,
  isStructuredGenerationModelRejected,
  resolveStructuredGenerationCooldownScope,
  StructuredAgentFallbackError,
  StructuredAgentResponseError,
  StructuredAgentTimeoutError,
  type AgentCaller,
} from "./agent-response-loop.js";
import type { AgentManager } from "./agent-manager.js";

function createScriptedCaller(responses: string[]) {
  const prompts: string[] = [];
  const caller: AgentCaller = async (prompt) => {
    prompts.push(prompt);
    const index = prompts.length - 1;
    return responses[index] ?? responses[responses.length - 1] ?? "";
  };
  return { caller, prompts };
}

describe("getStructuredAgentResponse", () => {
  it("retries on invalid JSON and succeeds", async () => {
    const schema = z.object({ title: z.string() });
    const { caller, prompts } = createScriptedCaller(["not json", '{"title":"ok"}']);

    const result = await getStructuredAgentResponse({
      caller,
      prompt: "Provide a title",
      schema,
      maxRetries: 2,
    });

    expect(result).toEqual({ title: "ok" });
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("Previous response was invalid");
    expect(prompts[1]).toContain("Invalid JSON");
  });

  it("retries on schema mismatch with validation errors", async () => {
    const schema = z.object({ count: z.number() });
    const { caller, prompts } = createScriptedCaller(['{"count":"nope"}', '{"count":2}']);

    const result = await getStructuredAgentResponse({
      caller,
      prompt: "Provide a count",
      schema,
      maxRetries: 2,
    });

    expect(result).toEqual({ count: 2 });
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("validation errors");
    expect(prompts[1]).toContain("count");
  });

  it("fails after maxRetries with last response and validation errors", async () => {
    const schema = z.object({ count: z.number() });
    const { caller } = createScriptedCaller(['{"count":"nope"}', '{"count":"still"}']);

    try {
      await getStructuredAgentResponse({
        caller,
        prompt: "Provide a count",
        schema,
        maxRetries: 1,
      });
      throw new Error("Expected getStructuredAgentResponse to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(StructuredAgentResponseError);
      expect(error).toEqual(
        expect.objectContaining({
          name: "StructuredAgentResponseError",
          lastResponse: '{"count":"still"}',
          validationErrors: expect.arrayContaining([expect.stringContaining("count")]),
        }),
      );
    }
  });

  it("retries on raw JSON Schema validation errors and succeeds", async () => {
    const schema = {
      type: "object",
      properties: {
        name: { type: "string" },
      },
      required: ["name"],
      additionalProperties: false,
    };
    const { caller, prompts } = createScriptedCaller(['{"name": 123}', '{"name": "ok"}']);

    const result = await getStructuredAgentResponse({
      caller,
      prompt: "Provide a name",
      schema,
      maxRetries: 2,
    });

    expect(result).toEqual({ name: "ok" });
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("validation errors");
  });

  it("extracts JSON from markdown code fences", async () => {
    const schema = z.object({ message: z.string() });
    const { caller } = createScriptedCaller(['```json\n{"message": "hello"}\n```']);

    const result = await getStructuredAgentResponse({
      caller,
      prompt: "Provide a message",
      schema,
      maxRetries: 0,
    });

    expect(result).toEqual({ message: "hello" });
  });

  it("extracts JSON from plain code fences", async () => {
    const schema = z.object({ value: z.number() });
    const { caller } = createScriptedCaller(['```\n{"value": 42}\n```']);

    const result = await getStructuredAgentResponse({
      caller,
      prompt: "Provide a value",
      schema,
      maxRetries: 0,
    });

    expect(result).toEqual({ value: 42 });
  });
});

describe("generateStructuredAgentResponse", () => {
  const schema = z.object({ summary: z.string() });

  function createRunnerManager(runAgent: () => Promise<{ finalText: string }>) {
    const created: string[] = [];
    const closed: string[] = [];
    const deleted: string[] = [];
    const manager = {
      createAgent: async () => {
        created.push("generator");
        return { id: "generator" };
      },
      runAgent,
      closeAgent: async (id: string) => {
        closed.push(id);
      },
      deleteAgentState: async (id: string) => {
        deleted.push(id);
      },
    } as unknown as AgentManager;
    return { manager, created, closed, deleted };
  }

  it("closes and deletes the ephemeral agent after a successful run", async () => {
    const { manager, closed, deleted } = createRunnerManager(async () => ({
      finalText: '{"summary":"ok"}',
    }));

    const result = await generateStructuredAgentResponse({
      manager,
      agentConfig: { provider: "claude", cwd: "/tmp/project" },
      prompt: "Return JSON",
      schema,
      maxRetries: 0,
    });

    expect(result).toEqual({ summary: "ok" });
    expect(closed).toEqual(["generator"]);
    expect(deleted).toEqual(["generator"]);
  });

  // Regression: a metadata-generation run that never terminates (e.g. an internal
  // agent's permission prompt has no UI to answer it) left the provider CLI
  // child process alive forever.
  it("closes the ephemeral agent when the run never finishes", async () => {
    vi.useFakeTimers();
    try {
      const { manager, closed, deleted } = createRunnerManager(() => new Promise<never>(() => {}));

      const generation = generateStructuredAgentResponse({
        manager,
        agentConfig: { provider: "claude", cwd: "/tmp/project" },
        prompt: "Return JSON",
        schema,
        timeoutMs: 25,
      });
      const settled = expect(generation).rejects.toBeInstanceOf(StructuredAgentTimeoutError);
      await vi.advanceTimersByTimeAsync(25);
      await settled;

      expect(closed).toEqual(["generator"]);
      expect(deleted).toEqual(["generator"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds the whole generation, not each retry", async () => {
    vi.useFakeTimers();
    try {
      let attempts = 0;
      const { manager, closed } = createRunnerManager(async () => {
        attempts += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { finalText: "not json" };
      });

      const generation = generateStructuredAgentResponse({
        manager,
        agentConfig: { provider: "claude", cwd: "/tmp/project" },
        prompt: "Return JSON",
        schema,
        maxRetries: 100,
        timeoutMs: 60,
      });
      const settled = expect(generation).rejects.toBeInstanceOf(StructuredAgentTimeoutError);
      await vi.advanceTimersByTimeAsync(60);
      await settled;

      // A per-retry bound would have let all 101 attempts through; one shared
      // 60ms budget stops after 3 attempts and refuses any further attempt after expiry.
      expect(attempts).toBe(3);
      expect(closed).toEqual(["generator"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("generateStructuredAgentResponseWithFallback", () => {
  const schema = z.object({ summary: z.string() });

  function createManager(
    availability: Array<{ provider: string; available: boolean; error: string | null }>,
  ): AgentManager & { checkedProviders: string[] } {
    const checkedProviders: string[] = [];
    const availabilityByProvider = new Map(availability.map((entry) => [entry.provider, entry]));
    return {
      checkedProviders,
      getProviderAvailability: async (provider: string) => {
        checkedProviders.push(provider);
        return (
          availabilityByProvider.get(provider) ?? {
            provider,
            available: false,
            error: `No client registered for provider '${provider}'`,
          }
        );
      },
    } as unknown as AgentManager & { checkedProviders: string[] };
  }

  it("uses the first available provider in the waterfall", async () => {
    const calls: Array<{ provider: string; model?: string; persistSession?: boolean }> = [];
    const manager = createManager([
      { provider: "claude", available: true, error: null },
      { provider: "codex", available: true, error: null },
      { provider: "opencode", available: true, error: null },
    ]);

    const result = await generateStructuredAgentResponseWithFallback({
      manager,
      cwd: "/tmp/project",
      prompt: "Return JSON",
      schema,
      providers: [
        { provider: "claude", model: "haiku" },
        { provider: "codex", model: "gpt-5.4-mini" },
      ],
      persistSession: false,
      runner: async (options) => {
        calls.push({
          provider: options.agentConfig.provider,
          model: options.agentConfig.model ?? undefined,
          persistSession: options.persistSession,
        });
        return { summary: "ok" };
      },
    });

    expect(result).toEqual({ summary: "ok" });
    expect(calls).toEqual([{ provider: "claude", model: "haiku", persistSession: false }]);
    expect(manager.checkedProviders).toEqual(["claude"]);
  });

  it("skips unavailable providers and uses the next available one", async () => {
    const calls: Array<{ provider: string; model?: string }> = [];
    const manager = createManager([
      { provider: "claude", available: false, error: "missing auth" },
      { provider: "codex", available: true, error: null },
      { provider: "opencode", available: true, error: null },
    ]);

    const result = await generateStructuredAgentResponseWithFallback({
      manager,
      cwd: "/tmp/project",
      prompt: "Return JSON",
      schema,
      providers: [
        { provider: "claude", model: "haiku" },
        { provider: "codex", model: "gpt-5.4-mini" },
      ],
      runner: async (options) => {
        calls.push({
          provider: options.agentConfig.provider,
          model: options.agentConfig.model ?? undefined,
        });
        return { summary: "ok" };
      },
    });

    expect(result).toEqual({ summary: "ok" });
    expect(calls).toEqual([{ provider: "codex", model: "gpt-5.4-mini" }]);
    expect(manager.checkedProviders).toEqual(["claude", "codex"]);
  });

  it("falls back when an available provider fails", async () => {
    const calls: Array<{ provider: string; model?: string }> = [];
    const manager = createManager([
      { provider: "claude", available: true, error: null },
      { provider: "codex", available: true, error: null },
      { provider: "opencode", available: true, error: null },
    ]);

    const result = await generateStructuredAgentResponseWithFallback({
      manager,
      cwd: "/tmp/project",
      prompt: "Return JSON",
      schema,
      providers: [
        { provider: "claude", model: "haiku" },
        { provider: "codex", model: "gpt-5.4-mini" },
      ],
      runner: async (options) => {
        calls.push({
          provider: options.agentConfig.provider,
          model: options.agentConfig.model ?? undefined,
        });
        if (options.agentConfig.provider === "claude") {
          throw new Error("claude failed");
        }
        return { summary: "ok" };
      },
    });

    expect(result).toEqual({ summary: "ok" });
    expect(calls).toEqual([
      { provider: "claude", model: "haiku" },
      { provider: "codex", model: "gpt-5.4-mini" },
    ]);
    expect(manager.checkedProviders).toEqual(["claude", "codex"]);
  });

  it("spends one shared deadline across the waterfall and skips remaining providers without probing", async () => {
    vi.useFakeTimers();
    try {
      const timeouts: Array<number | undefined> = [];
      const manager = createManager([
        { provider: "claude", available: true, error: null },
        { provider: "codex", available: true, error: null },
        { provider: "opencode", available: true, error: null },
      ]);

      const generation = generateStructuredAgentResponseWithFallback({
        manager,
        cwd: "/tmp/project",
        prompt: "Return JSON",
        schema,
        providers: [
          { provider: "claude", model: "haiku" },
          { provider: "codex", model: "gpt-5.4-mini" },
          { provider: "opencode", model: "opencode/gpt-5-nano" },
        ],
        timeoutMs: 50,
        runner: async (options) => {
          timeouts.push(options.timeoutMs);
          await new Promise((resolve) => setTimeout(resolve, 30));
          throw new Error("failed");
        },
      });
      const settled = generation.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(100);
      const error = await settled;

      // Each candidate gets what is left of the budget, not a fresh copy of it,
      // and once it is spent the rest are skipped instead of probed or run.
      expect(error).toBeInstanceOf(StructuredAgentFallbackError);
      expect(timeouts).toEqual([50, 20]);
      expect(manager.checkedProviders).toEqual(["claude", "codex"]);
      expect((error as Error).message).toContain(
        "opencode (opencode/gpt-5-nano): skipped (structured generation deadline exceeded)",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs the provider, model and error of every failed attempt", async () => {
    const warnings: Array<{ obj: object; msg?: string }> = [];
    const runnerError = new Error("connection refused");
    const manager = createManager([
      { provider: "local-llm", available: true, error: null },
      { provider: "opencode", available: false, error: "not installed" },
    ]);

    await expect(
      generateStructuredAgentResponseWithFallback({
        manager,
        cwd: "/tmp/project",
        prompt: "Return JSON",
        schema,
        schemaName: "BranchName",
        providers: [
          { provider: "local-llm", model: "qwen-local" },
          { provider: "opencode", model: "minimax-m3" },
        ],
        logger: {
          info: () => undefined,
          warn: (obj, msg) => warnings.push({ obj, msg }),
        },
        runner: async () => {
          throw runnerError;
        },
      }),
    ).rejects.toBeInstanceOf(StructuredAgentFallbackError);

    expect(warnings).toEqual([
      {
        obj: {
          err: runnerError,
          provider: "local-llm",
          model: "qwen-local",
          schemaName: "BranchName",
        },
        msg: "Structured generation: provider failed",
      },
      {
        obj: {
          provider: "opencode",
          model: "minimax-m3",
          schemaName: "BranchName",
          reason: "not installed",
        },
        msg: "Structured generation: skipping unavailable provider",
      },
    ]);
  });

  it("throws a fallback error when all providers are unavailable or fail", async () => {
    const manager = createManager([
      { provider: "claude", available: false, error: "missing auth" },
      { provider: "codex", available: true, error: null },
      { provider: "opencode", available: false, error: "not installed" },
    ]);

    await expect(
      generateStructuredAgentResponseWithFallback({
        manager,
        cwd: "/tmp/project",
        prompt: "Return JSON",
        schema,
        providers: [
          { provider: "claude", model: "haiku" },
          { provider: "codex", model: "gpt-5.4-mini" },
          { provider: "opencode", model: "opencode/gpt-5-nano" },
        ],
        runner: async () => {
          throw new Error("failed");
        },
      }),
    ).rejects.toBeInstanceOf(StructuredAgentFallbackError);
  });

  it("cools down 403/disabled models per manager in Automatic mode and retries after cooldown expires", async () => {
    let nowMs = 1_000_000;
    let haikuEnabled = false;
    const calls: Array<{ provider: string; model?: string }> = [];
    const warnings: Array<{ obj: object; msg?: string }> = [];
    const infos: Array<{ obj: object; msg?: string }> = [];
    const manager = createManager([
      { provider: "opencode", available: true, error: null },
      { provider: "antigravity", available: true, error: null },
    ]);

    const runOnce = () =>
      generateStructuredAgentResponseWithFallback({
        manager,
        cwd: "/tmp/project",
        prompt: "Return JSON",
        schema,
        schemaName: "BranchName",
        rememberRejectedModels: true,
        rejectedModelCooldownMs: 60_000,
        now: () => nowMs,
        providers: [
          { provider: "opencode", model: "opencode-go/claude-haiku-5-5" },
          { provider: "opencode", model: "opencode-go/minimax-m3.1-flash" },
          { provider: "antigravity", model: "gemini-4-neon" },
        ],
        logger: {
          info: (obj, msg) => infos.push({ obj, msg }),
          warn: (obj, msg) => warnings.push({ obj, msg }),
        },
        runner: async (options) => {
          calls.push({
            provider: options.agentConfig.provider,
            model: options.agentConfig.model ?? undefined,
          });
          if (
            options.agentConfig.provider === "opencode" &&
            options.agentConfig.model === "opencode-go/claude-haiku-5-5" &&
            !haikuEnabled
          ) {
            throw new Error(
              "Model access is disabled for claude-haiku-5-5 in this workspace.\n\ncode: 403",
            );
          }
          if (
            options.agentConfig.provider === "opencode" &&
            options.agentConfig.model === "opencode-go/minimax-m3.1-flash"
          ) {
            throw new Error(
              "Model access is disabled for minimax-m3.1-flash in this workspace.\n\ncode: 403",
            );
          }
          return { summary: `${options.agentConfig.provider}:${options.agentConfig.model}` };
        },
      });

    // Run 1 probes the disabled models, records their rejections, and succeeds on fallback.
    await expect(runOnce()).resolves.toEqual({ summary: "antigravity:gemini-4-neon" });
    expect(calls).toEqual([
      { provider: "opencode", model: "opencode-go/claude-haiku-5-5" },
      { provider: "opencode", model: "opencode-go/minimax-m3.1-flash" },
      { provider: "antigravity", model: "gemini-4-neon" },
    ]);
    expect(warnings).toHaveLength(2);
    expect(infos).toHaveLength(1);

    // Run 2 within cooldown skips both rejected models without probing opencode or logging warns.
    calls.length = 0;
    warnings.length = 0;
    infos.length = 0;
    manager.checkedProviders.length = 0;
    nowMs += 30_000;

    await expect(runOnce()).resolves.toEqual({ summary: "antigravity:gemini-4-neon" });
    expect(calls).toEqual([{ provider: "antigravity", model: "gemini-4-neon" }]);
    expect(manager.checkedProviders).toEqual(["antigravity"]);
    expect(warnings).toEqual([]);
    expect(infos).toEqual([]);

    // Run 3 after cooldown expires retries the first candidate and recovers when access is re-enabled.
    calls.length = 0;
    haikuEnabled = true;
    nowMs += 31_000;

    await expect(runOnce()).resolves.toEqual({
      summary: "opencode:opencode-go/claude-haiku-5-5",
    });
    expect(calls).toEqual([{ provider: "opencode", model: "opencode-go/claude-haiku-5-5" }]);
  });

  it("scopes model rejection cooldown to (provider, model) and ignores transient errors", async () => {
    let nowMs = 2_000_000;
    const calls: Array<{ provider: string; model?: string }> = [];
    const manager = createManager([
      { provider: "opencode", available: true, error: null },
      { provider: "claude", available: true, error: null },
    ]);

    const runWithTransient = (transientError: Error) =>
      generateStructuredAgentResponseWithFallback({
        manager,
        cwd: "/tmp/project",
        prompt: "Return JSON",
        schema,
        rememberRejectedModels: true,
        rejectedModelCooldownMs: 60_000,
        now: () => nowMs,
        providers: [
          { provider: "opencode", model: "opencode-go/claude-haiku-5-5" },
          { provider: "claude", model: "claude-haiku-4-5" },
          { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash" },
        ],
        runner: async (options) => {
          calls.push({
            provider: options.agentConfig.provider,
            model: options.agentConfig.model ?? undefined,
          });
          if (options.agentConfig.model === "opencode-go/claude-haiku-5-5") {
            throw new Error("Model access is disabled for claude-haiku-5-5.\n\ncode: 403");
          }
          if (options.agentConfig.model === "claude-haiku-4-5") {
            throw transientError;
          }
          return { summary: "deepseek-ok" };
        },
      });

    await expect(runWithTransient(new Error("rate limited\n\ncode: 429"))).resolves.toEqual({
      summary: "deepseek-ok",
    });
    calls.length = 0;
    nowMs += 1_000;

    // 403-rejected opencode model is skipped, transient 429 claude model is retried,
    // and working model on the same opencode provider still runs and succeeds.
    await expect(runWithTransient(new StructuredAgentTimeoutError(500))).resolves.toEqual({
      summary: "deepseek-ok",
    });
    expect(calls).toEqual([
      { provider: "claude", model: "claude-haiku-4-5" },
      { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash" },
    ]);

    calls.length = 0;
    nowMs += 1_000;

    await expect(
      runWithTransient(
        new StructuredAgentResponseError("bad json", {
          lastResponse: "nope",
          validationErrors: ["Invalid JSON"],
        }),
      ),
    ).resolves.toEqual({ summary: "deepseek-ok" });
    expect(calls).toEqual([
      { provider: "claude", model: "claude-haiku-4-5" },
      { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash" },
    ]);
  });

  it("does not skip cooled-down models when rememberRejectedModels is false (Manual mode)", async () => {
    const calls: Array<{ provider: string; model?: string }> = [];
    const manager = createManager([
      { provider: "opencode", available: true, error: null },
      { provider: "antigravity", available: true, error: null },
    ]);

    await generateStructuredAgentResponseWithFallback({
      manager,
      cwd: "/tmp/project",
      prompt: "Return JSON",
      schema,
      rememberRejectedModels: true,
      providers: [
        { provider: "opencode", model: "opencode-go/claude-haiku-5-5" },
        { provider: "antigravity", model: "gemini-4-neon" },
      ],
      runner: async (options) => {
        if (options.agentConfig.model === "opencode-go/claude-haiku-5-5") {
          throw new Error("Model access is disabled.\n\ncode: 403");
        }
        return { summary: "ok" };
      },
    });

    await expect(
      generateStructuredAgentResponseWithFallback({
        manager,
        cwd: "/tmp/project",
        prompt: "Return JSON",
        schema,
        rememberRejectedModels: false,
        providers: [{ provider: "opencode", model: "opencode-go/claude-haiku-5-5" }],
        runner: async (options) => {
          calls.push({
            provider: options.agentConfig.provider,
            model: options.agentConfig.model ?? undefined,
          });
          return { summary: "manual-ok" };
        },
      }),
    ).resolves.toEqual({ summary: "manual-ok" });
    expect(calls).toEqual([{ provider: "opencode", model: "opencode-go/claude-haiku-5-5" }]);
  });

  it("does not cool down transient, auth-expiry, or option errors and isolates thinkingOptionId", async () => {
    let nowMs = 3_000_000;
    const calls: Array<{ provider: string; model?: string; thinking?: string }> = [];
    const manager = createManager([
      { provider: "codex", available: true, error: null },
      { provider: "antigravity", available: true, error: null },
    ]);

    const nonRejectionErrors = [
      new Error("Token expired code: 401"),
      new Error("Model is not available right now. Retry later. code: 503"),
      new Error('rate limit code: 429 (partial="HTTP 403")'),
      new Error('unexpected status 429 (partial="HTTP 403")'),
      new Error('Pi turn failed (stopReason=error, model=pi/foo, partial="HTTP 403")'),
      new Error('unexpected status 503 Service Unavailable (partial="HTTP 403")'),
      new Error("Tools are not allowed in this workspace"),
      new Error("Tools are not allowed in this workspace.\n\ncode: 403"),
      new Error("HTTP 403 Forbidden: invalid session"),
      new Error("Feature is not supported when using tools"),
    ];

    for (const err of nonRejectionErrors) {
      calls.length = 0;
      await expect(
        generateStructuredAgentResponseWithFallback({
          manager,
          cwd: "/tmp/project",
          prompt: "Return JSON",
          schema,
          rememberRejectedModels: true,
          rejectedModelCooldownMs: 60_000,
          now: () => nowMs,
          providers: [
            { provider: "codex", model: "gpt-5.4-mini", thinkingOptionId: "low" },
            { provider: "antigravity", model: "gemini-4-neon" },
          ],
          runner: (async (options) => {
            calls.push({
              provider: options.agentConfig.provider,
              model: options.agentConfig.model ?? undefined,
              thinking: options.agentConfig.thinkingOptionId ?? undefined,
            });
            if (options.agentConfig.provider === "codex") {
              throw err;
            }
            return { summary: "fallback-ok" };
          }) as typeof generateStructuredAgentResponse,
        }),
      ).resolves.toEqual({ summary: "fallback-ok" });
      expect(calls[0]).toEqual({
        provider: "codex",
        model: "gpt-5.4-mini",
        thinking: "low",
      });
      nowMs += 1_000;
    }

    // Reasoning-effort option failure on low must not block medium fallback for the same model.
    calls.length = 0;
    await expect(
      generateStructuredAgentResponseWithFallback({
        manager,
        cwd: "/tmp/project",
        prompt: "Return JSON",
        schema,
        rememberRejectedModels: true,
        rejectedModelCooldownMs: 60_000,
        now: () => nowMs,
        providers: [
          { provider: "codex", model: "gpt-5.4-mini", thinkingOptionId: "low" },
          { provider: "codex", model: "gpt-5.4-mini", thinkingOptionId: "medium" },
        ],
        runner: (async (options) => {
          calls.push({
            provider: options.agentConfig.provider,
            model: options.agentConfig.model ?? undefined,
            thinking: options.agentConfig.thinkingOptionId ?? undefined,
          });
          if (options.agentConfig.thinkingOptionId === "low") {
            throw new Error(
              "Reasoning effort low is not supported when using this configuration. code: 400",
            );
          }
          return { summary: "medium-ok" };
        }) as typeof generateStructuredAgentResponse,
      }),
    ).resolves.toEqual({ summary: "medium-ok" });
    expect(calls).toEqual([
      { provider: "codex", model: "gpt-5.4-mini", thinking: "low" },
      { provider: "codex", model: "gpt-5.4-mini", thinking: "medium" },
    ]);
  });

  it("enforces exact cooldown expiry, supports provider-scoped clearing, and reports all-skipped fallback errors", async () => {
    let nowMs = 4_000_000;
    const calls: Array<{ provider: string; model?: string }> = [];
    const manager = createManager([
      { provider: "opencode", available: true, error: null },
      { provider: "claude", available: true, error: null },
    ]);

    const run = (failOpencode: boolean, failClaude: boolean) =>
      generateStructuredAgentResponseWithFallback({
        manager,
        cwd: "/tmp/project",
        prompt: "Return JSON",
        schema,
        rememberRejectedModels: true,
        rejectedModelCooldownMs: 900_000,
        now: () => nowMs,
        providers: [
          { provider: "opencode", model: "opencode-go/claude-haiku-5-5" },
          { provider: "claude", model: "claude-haiku-4-5" },
        ],
        runner: (async (options) => {
          calls.push({
            provider: options.agentConfig.provider,
            model: options.agentConfig.model ?? undefined,
          });
          if (options.agentConfig.provider === "opencode" && failOpencode) {
            throw new Error("unexpected status 403 Forbidden");
          }
          if (options.agentConfig.provider === "claude" && failClaude) {
            throw new Error('Model "claude-haiku-4-5" not found');
          }
          return { summary: `${options.agentConfig.provider}-ok` };
        }) as typeof generateStructuredAgentResponse,
      });

    // Both candidates reject and enter cooldown.
    await expect(run(true, true)).rejects.toBeInstanceOf(StructuredAgentFallbackError);
    expect(calls).toEqual([
      { provider: "opencode", model: "opencode-go/claude-haiku-5-5" },
      { provider: "claude", model: "claude-haiku-4-5" },
    ]);

    // At 899,999ms both are still skipped without spawning sessions.
    calls.length = 0;
    nowMs += 899_999;
    let fallbackErr: unknown;
    try {
      await run(false, false);
    } catch (err) {
      fallbackErr = err;
    }
    expect(fallbackErr).toBeInstanceOf(StructuredAgentFallbackError);
    expect(calls).toEqual([]);
    expect((fallbackErr as StructuredAgentFallbackError).attempts).toEqual([
      {
        provider: "opencode",
        model: "opencode-go/claude-haiku-5-5",
        available: true,
        error: "Skipped recently rejected model (cooldown active)",
        skipped: true,
      },
      {
        provider: "claude",
        model: "claude-haiku-4-5",
        available: true,
        error: "Skipped recently rejected model (cooldown active)",
        skipped: true,
      },
    ]);

    // Clearing only opencode re-enables opencode while keeping claude cooled down.
    clearRejectedStructuredGenerationModels(manager, "opencode");
    calls.length = 0;
    await expect(run(false, false)).resolves.toEqual({ summary: "opencode-ok" });
    expect(calls).toEqual([{ provider: "opencode", model: "opencode-go/claude-haiku-5-5" }]);

    // At exact 900,000ms boundary claude expires and is retried.
    nowMs += 1;
    calls.length = 0;
    await expect(run(true, false)).resolves.toEqual({ summary: "claude-ok" });
    expect(calls).toEqual([
      { provider: "opencode", model: "opencode-go/claude-haiku-5-5" },
      { provider: "claude", model: "claude-haiku-4-5" },
    ]);
  });

  it("ignores stale in-flight rejections after provider invalidation without dropping unrelated providers", async () => {
    const manager = createManager([
      { provider: "pi", available: true, error: null },
      { provider: "antigravity", available: true, error: null },
    ]);
    const calls: string[] = [];

    // Invalidating pi while a pi call is in flight prevents its stale 403 from re-poisoning pi.
    await expect(
      generateStructuredAgentResponseWithFallback({
        manager,
        cwd: "/tmp/project",
        prompt: "Return JSON",
        schema,
        rememberRejectedModels: true,
        providers: [
          { provider: "pi", model: "pi-model" },
          { provider: "antigravity", model: "gemini-4-neon" },
        ],
        runner: (async (options) => {
          calls.push(options.agentConfig.provider);
          if (options.agentConfig.provider === "pi") {
            clearRejectedStructuredGenerationModels(manager, "pi");
            throw new Error("Model access is disabled.\n\ncode: 403");
          }
          return { summary: "ok" };
        }) as typeof generateStructuredAgentResponse,
      }),
    ).resolves.toEqual({ summary: "ok" });

    calls.length = 0;
    await expect(
      generateStructuredAgentResponseWithFallback({
        manager,
        cwd: "/tmp/project",
        prompt: "Return JSON",
        schema,
        rememberRejectedModels: true,
        providers: [{ provider: "pi", model: "pi-model" }],
        runner: (async (options) => {
          calls.push(options.agentConfig.provider);
          return { summary: "pi-retried" };
        }) as typeof generateStructuredAgentResponse,
      }),
    ).resolves.toEqual({ summary: "pi-retried" });
    expect(calls).toEqual(["pi"]);

    // Invalidating an unrelated provider while pi is in flight does not drop pi's 403 cooldown.
    calls.length = 0;
    await expect(
      generateStructuredAgentResponseWithFallback({
        manager,
        cwd: "/tmp/project",
        prompt: "Return JSON",
        schema,
        rememberRejectedModels: true,
        providers: [
          { provider: "pi", model: "pi-model" },
          { provider: "antigravity", model: "gemini-4-neon" },
        ],
        runner: (async (options) => {
          calls.push(options.agentConfig.provider);
          if (options.agentConfig.provider === "pi") {
            clearRejectedStructuredGenerationModels(manager, "claude");
            throw new Error("Model access is disabled.\n\ncode: 403");
          }
          return { summary: "ok" };
        }) as typeof generateStructuredAgentResponse,
      }),
    ).resolves.toEqual({ summary: "ok" });

    calls.length = 0;
    await expect(
      generateStructuredAgentResponseWithFallback({
        manager,
        cwd: "/tmp/project",
        prompt: "Return JSON",
        schema,
        rememberRejectedModels: true,
        providers: [
          { provider: "pi", model: "pi-model" },
          { provider: "antigravity", model: "gemini-4-neon" },
        ],
        runner: (async (options) => {
          calls.push(options.agentConfig.provider);
          return { summary: "fallback-ok" };
        }) as typeof generateStructuredAgentResponse,
      }),
    ).resolves.toEqual({ summary: "fallback-ok" });
    expect(calls).toEqual(["antigravity"]);

    // A stale in-flight success from an earlier generation must not clear a newer generation's 403.
    clearRejectedStructuredGenerationModels(manager, "pi");
    let resolveStaleSuccess!: (value: { summary: string }) => void;
    const staleInFlight = generateStructuredAgentResponseWithFallback({
      manager,
      cwd: "/tmp/project",
      prompt: "Return JSON",
      schema,
      rememberRejectedModels: true,
      providers: [{ provider: "pi", model: "pi-model" }],
      runner: (async () =>
        new Promise<{ summary: string }>((resolve) => {
          resolveStaleSuccess = resolve;
        })) as typeof generateStructuredAgentResponse,
    });

    await vi.waitFor(() => expect(resolveStaleSuccess).toBeDefined());
    clearRejectedStructuredGenerationModels(manager, "pi");

    await expect(
      generateStructuredAgentResponseWithFallback({
        manager,
        cwd: "/tmp/project",
        prompt: "Return JSON",
        schema,
        rememberRejectedModels: true,
        providers: [
          { provider: "pi", model: "pi-model" },
          { provider: "antigravity", model: "gemini-4-neon" },
        ],
        runner: (async (options) => {
          if (options.agentConfig.provider === "pi") {
            throw new Error("Model access is disabled.\n\ncode: 403");
          }
          return { summary: "new-gen-fallback" };
        }) as typeof generateStructuredAgentResponse,
      }),
    ).resolves.toEqual({ summary: "new-gen-fallback" });

    resolveStaleSuccess({ summary: "stale-ok" });
    await expect(staleInFlight).resolves.toEqual({ summary: "stale-ok" });

    calls.length = 0;
    await expect(
      generateStructuredAgentResponseWithFallback({
        manager,
        cwd: "/tmp/project",
        prompt: "Return JSON",
        schema,
        rememberRejectedModels: true,
        providers: [
          { provider: "pi", model: "pi-model" },
          { provider: "antigravity", model: "gemini-4-neon" },
        ],
        runner: (async (options) => {
          calls.push(options.agentConfig.provider);
          return { summary: "still-cooled-down" };
        }) as typeof generateStructuredAgentResponse,
      }),
    ).resolves.toEqual({ summary: "still-cooled-down" });
    expect(calls).toEqual(["antigravity"]);
  });

  it.each(["haiku", "custom-selection"])(
    "scopes a derived OpenCode provider by project for %s",
    async (model) => {
      const root = createTempDirSync("paseo-derived-scope-");
      const provider = "work-profile";
      const manager = createManager([{ provider, available: true, error: null }]);
      const calls: string[] = [];
      try {
        const a = join(root, "a");
        const b = join(root, "b");
        for (const cwd of [a, b]) {
          mkdirSync(cwd);
          writeFileSync(join(cwd, "opencode.jsonc"), "{}");
        }
        const run = async (cwd: string) => {
          const providers = await resolveStructuredGenerationProviders({
            cwd,
            currentSelection: { provider, model },
            providerSnapshotManager: {
              listProviders: async () => [
                {
                  provider,
                  extends: "opencode",
                  enabled: true,
                  status: "ready",
                  models: [{ provider, id: model, label: model }],
                },
              ],
            },
          });
          return generateStructuredAgentResponseWithFallback({
            manager,
            cwd,
            schema,
            prompt: "Return JSON",
            rememberRejectedModels: true,
            providers,
            runner: async ({ agentConfig }) => {
              calls.push(agentConfig.cwd);
              if (cwd === a) throw new Error("Model access is disabled");
              return { summary: "available" };
            },
          });
        };
        await expect(run(a)).rejects.toBeInstanceOf(StructuredAgentFallbackError);
        await expect(run(a)).rejects.toBeInstanceOf(StructuredAgentFallbackError);
        await expect(run(b)).resolves.toEqual({ summary: "available" });
        expect(calls).toEqual([a, b]);
      } finally {
        removeTempDirSync(root);
      }
    },
  );

  it("isolates OpenCode cooldowns across repositories with distinct project-local opencode.json files while sharing global scope", async () => {
    const tempRoot = createTempDirSync("paseo-opencode-cooldown-scope-");
    const repoA = join(tempRoot, "repo-a");
    const repoB = join(tempRoot, "repo-b");
    const repoGlobal1 = join(tempRoot, "repo-global-1");
    const repoGlobal2 = join(tempRoot, "repo-global-2");
    try {
      mkdirSync(repoA, { recursive: true });
      mkdirSync(repoB, { recursive: true });
      mkdirSync(repoGlobal1, { recursive: true });
      mkdirSync(repoGlobal2, { recursive: true });
      writeFileSync(join(repoA, "opencode.json"), '{"provider":{"opencode-go":{}}}');
      writeFileSync(join(repoB, "opencode.json"), '{"provider":{"opencode-go":{}}}');

      const manager = createManager([
        { provider: "opencode", available: true, error: null },
        { provider: "antigravity", available: true, error: null },
      ]);
      const candidate = { provider: "opencode", model: "opencode-go/claude-haiku-5-5" } as const;
      const calls: Array<{ cwd: string; provider: string }> = [];

      // Repo A hits 403 -> cooled down for Repo A, NOT for Repo B or global repos.
      await expect(
        generateStructuredAgentResponseWithFallback({
          manager,
          cwd: repoA,
          prompt: "Return JSON",
          schema,
          rememberRejectedModels: true,
          providers: [candidate, { provider: "antigravity", model: "gemini-4-neon" }],
          runner: (async (options) => {
            calls.push({ cwd: options.agentConfig.cwd, provider: options.agentConfig.provider });
            if (options.agentConfig.provider === "opencode") {
              throw new Error("Model access is disabled.\n\ncode: 403");
            }
            return { summary: "a-fallback" };
          }) as typeof generateStructuredAgentResponse,
        }),
      ).resolves.toEqual({ summary: "a-fallback" });

      expect(
        isStructuredGenerationModelRejected(manager, candidate, {
          scopeKey: await resolveStructuredGenerationCooldownScope(repoA),
        }),
      ).toBe(true);
      expect(
        isStructuredGenerationModelRejected(manager, candidate, {
          scopeKey: await resolveStructuredGenerationCooldownScope(repoB),
        }),
      ).toBe(false);
      expect(
        isStructuredGenerationModelRejected(manager, candidate, {
          scopeKey: await resolveStructuredGenerationCooldownScope(repoGlobal1),
        }),
      ).toBe(false);

      // Repo B still tries OpenCode and succeeds.
      calls.length = 0;
      await expect(
        generateStructuredAgentResponseWithFallback({
          manager,
          cwd: repoB,
          prompt: "Return JSON",
          schema,
          rememberRejectedModels: true,
          providers: [candidate, { provider: "antigravity", model: "gemini-4-neon" }],
          runner: (async (options) => {
            calls.push({ cwd: options.agentConfig.cwd, provider: options.agentConfig.provider });
            return { summary: "b-opencode-ok" };
          }) as typeof generateStructuredAgentResponse,
        }),
      ).resolves.toEqual({ summary: "b-opencode-ok" });
      expect(calls).toEqual([{ cwd: repoB, provider: "opencode" }]);

      // Global workspace 1 hits 403 -> global workspace 2 shares global scope and skips OpenCode.
      calls.length = 0;
      await expect(
        generateStructuredAgentResponseWithFallback({
          manager,
          cwd: repoGlobal1,
          prompt: "Return JSON",
          schema,
          rememberRejectedModels: true,
          providers: [candidate, { provider: "antigravity", model: "gemini-4-neon" }],
          runner: (async (options) => {
            calls.push({ cwd: options.agentConfig.cwd, provider: options.agentConfig.provider });
            if (options.agentConfig.provider === "opencode") {
              throw new Error("Model access is disabled.\n\ncode: 403");
            }
            return { summary: "g1-fallback" };
          }) as typeof generateStructuredAgentResponse,
        }),
      ).resolves.toEqual({ summary: "g1-fallback" });

      calls.length = 0;
      await expect(
        generateStructuredAgentResponseWithFallback({
          manager,
          cwd: repoGlobal2,
          prompt: "Return JSON",
          schema,
          rememberRejectedModels: true,
          providers: [candidate, { provider: "antigravity", model: "gemini-4-neon" }],
          runner: (async (options) => {
            calls.push({ cwd: options.agentConfig.cwd, provider: options.agentConfig.provider });
            return { summary: "g2-fallback" };
          }) as typeof generateStructuredAgentResponse,
        }),
      ).resolves.toEqual({ summary: "g2-fallback" });
      expect(calls).toEqual([{ cwd: repoGlobal2, provider: "antigravity" }]);
    } finally {
      removeTempDirSync(tempRoot);
    }
  });
});
