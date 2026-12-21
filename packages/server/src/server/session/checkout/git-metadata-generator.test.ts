import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { AgentManager } from "../../agent/agent-manager.js";
import {
  StructuredAgentFallbackError,
  StructuredAgentResponseError,
} from "../../agent/agent-response-loop.js";
import type { CheckoutDiffCompare, CheckoutDiffResult } from "../../../utils/checkout-git.js";
import type { WorkspaceGitService } from "../../workspace-git-service.js";
import { createTestProjectConfigStore } from "../../../test-utils/project-config-store.js";
import {
  createAgentStructuredTextGeneration,
  createGitMetadataGenerator,
  type GitMetadataGenerator,
  type StructuredTextGeneration,
  type StructuredTextGenerationRequest,
} from "./git-metadata-generator.js";

type DiffSource = Pick<WorkspaceGitService, "getCheckoutDiff" | "resolveRepoRoot">;

function createDiffSource(result: CheckoutDiffResult) {
  const diffCalls: Array<{ cwd: string; options: CheckoutDiffCompare }> = [];
  const diffSource: DiffSource = {
    getCheckoutDiff: async (cwd, options) => {
      diffCalls.push({ cwd, options });
      return result;
    },
    // buildMetadataPrompt reads paseo.json overrides from here; an unknown root
    // means no override applies, so the default style is used.
    resolveRepoRoot: async () => "/tmp/git-metadata-generator-test-missing-root",
  };
  return { diffSource, diffCalls };
}

function createGeneration(handler: (request: StructuredTextGenerationRequest<unknown>) => unknown) {
  const generateCalls: Array<StructuredTextGenerationRequest<unknown>> = [];
  const generation: StructuredTextGeneration = {
    generate: async <T>(request: StructuredTextGenerationRequest<T>): Promise<T> => {
      generateCalls.push(request as StructuredTextGenerationRequest<unknown>);
      return handler(request as StructuredTextGenerationRequest<unknown>) as T;
    },
  };
  return { generation, generateCalls };
}

function createLogger() {
  const errors: Array<{ obj: object; msg?: string }> = [];
  return {
    errors,
    logger: { error: (obj: object, msg?: string) => errors.push({ obj, msg }) },
  };
}

const MANUAL_MODEL_FAILURE = new StructuredAgentFallbackError([
  { provider: "local-llm", model: "qwen-local", available: true, error: "connection refused" },
]);

const DIFF_WITH_ONE_FILE: CheckoutDiffResult = {
  diff: "diff --git a/src/foo.ts b/src/foo.ts\n+added\n",
  structured: [
    {
      path: "src/foo.ts",
      isNew: false,
      isDeleted: false,
      additions: 3,
      deletions: 1,
      hunks: [],
      status: "ok",
    },
  ],
};

describe("createGitMetadataGenerator", () => {
  it("generateCommitMessage returns the generated message from an uncommitted-diff prompt", async () => {
    const { diffSource, diffCalls } = createDiffSource(DIFF_WITH_ONE_FILE);
    const { generation, generateCalls } = createGeneration(() => ({
      message: "Fix the flaky retry test",
    }));
    const generator = createGitMetadataGenerator({
      workspaceGitService: diffSource,
      projectConfigStore: createTestProjectConfigStore(),
      generation,
      logger: createLogger().logger,
    });

    const message = await generator.generateCommitMessage("/repo");

    expect(message).toBe("Fix the flaky retry test");
    expect(diffCalls).toEqual([
      { cwd: "/repo", options: { mode: "uncommitted", includeStructured: true } },
    ]);
    expect(generateCalls[0]).toMatchObject({
      cwd: "/repo",
      schemaName: "CommitMessage",
      agentTitle: "Commit generator",
    });
    expect(generateCalls[0].prompt).toContain("Write a concise git commit message");
    expect(generateCalls[0].prompt).toContain("M\tsrc/foo.ts\t(+3 -1)");
    expect(generateCalls[0].prompt).toContain("diff --git a/src/foo.ts");
  });

  it("generateCommitMessage falls back to a default message when generation exhausts its providers", async () => {
    const { diffSource } = createDiffSource(DIFF_WITH_ONE_FILE);
    const { generation } = createGeneration(() => {
      throw new StructuredAgentFallbackError([]);
    });
    const generator = createGitMetadataGenerator({
      workspaceGitService: diffSource,
      projectConfigStore: createTestProjectConfigStore(),
      generation,
      logger: createLogger().logger,
    });

    await expect(generator.generateCommitMessage("/repo")).resolves.toBe("Update files");
  });

  it("generateCommitMessage falls back when the generated response cannot be validated", async () => {
    const { diffSource } = createDiffSource(DIFF_WITH_ONE_FILE);
    const { generation } = createGeneration(() => {
      throw new StructuredAgentResponseError("invalid", {
        lastResponse: "{}",
        validationErrors: ["message: required"],
      });
    });
    const generator = createGitMetadataGenerator({
      workspaceGitService: diffSource,
      projectConfigStore: createTestProjectConfigStore(),
      generation,
      logger: createLogger().logger,
    });

    await expect(generator.generateCommitMessage("/repo")).resolves.toBe("Update files");
  });

  it("generateCommitMessage rethrows errors that are not structured-generation failures", async () => {
    const { diffSource } = createDiffSource(DIFF_WITH_ONE_FILE);
    const { generation } = createGeneration(() => {
      throw new Error("network down");
    });
    const generator = createGitMetadataGenerator({
      workspaceGitService: diffSource,
      projectConfigStore: createTestProjectConfigStore(),
      generation,
      logger: createLogger().logger,
    });

    await expect(generator.generateCommitMessage("/repo")).rejects.toThrow("network down");
  });

  it("generatePullRequestText returns the generated title and body from a base-diff prompt", async () => {
    const { diffSource, diffCalls } = createDiffSource(DIFF_WITH_ONE_FILE);
    const { generation, generateCalls } = createGeneration(() => ({
      title: "Add retry with backoff",
      body: "Retries transient failures up to twice.",
    }));
    const generator = createGitMetadataGenerator({
      workspaceGitService: diffSource,
      projectConfigStore: createTestProjectConfigStore(),
      generation,
      logger: createLogger().logger,
    });

    const result = await generator.generatePullRequestText("/repo", "main");

    expect(result).toEqual({
      title: "Add retry with backoff",
      body: "Retries transient failures up to twice.",
    });
    expect(diffCalls).toEqual([
      { cwd: "/repo", options: { mode: "base", baseRef: "main", includeStructured: true } },
    ]);
    expect(generateCalls[0]).toMatchObject({
      cwd: "/repo",
      schemaName: "PullRequest",
      agentTitle: "PR generator",
    });
    expect(generateCalls[0].prompt).toContain("Write a pull request title and body");
  });

  it("generatePullRequestText falls back to default PR text when generation fails", async () => {
    const { diffSource } = createDiffSource(DIFF_WITH_ONE_FILE);
    const { generation } = createGeneration(() => {
      throw new StructuredAgentFallbackError([]);
    });
    const generator = createGitMetadataGenerator({
      workspaceGitService: diffSource,
      projectConfigStore: createTestProjectConfigStore(),
      generation,
      logger: createLogger().logger,
    });

    await expect(generator.generatePullRequestText("/repo")).resolves.toEqual({
      title: "Update changes",
      body: "Automated PR generated by Paseo.",
    });
  });

  it.each([
    [
      "generateCommitMessage",
      "CommitMessage",
      (generator: GitMetadataGenerator) => generator.generateCommitMessage("/repo"),
    ],
    [
      "generatePullRequestText",
      "PullRequest",
      (generator: GitMetadataGenerator) => generator.generatePullRequestText("/repo", "main"),
    ],
  ] as const)("%s logs the failed provider, model and error", async (_name, schemaName, run) => {
    const { diffSource } = createDiffSource(DIFF_WITH_ONE_FILE);
    const { generation } = createGeneration(() => {
      throw MANUAL_MODEL_FAILURE;
    });
    const { logger, errors } = createLogger();
    const generator = createGitMetadataGenerator({
      workspaceGitService: diffSource,
      projectConfigStore: createTestProjectConfigStore(),
      generation,
      logger,
    });

    await run(generator);

    expect(errors).toEqual([
      {
        obj: {
          err: MANUAL_MODEL_FAILURE,
          cwd: "/repo",
          schemaName,
          attempts: [
            {
              provider: "local-llm",
              model: "qwen-local",
              available: true,
              error: "connection refused",
            },
          ],
        },
        msg: "Structured git metadata generation failed",
      },
    ]);
  });

  it("includes host instructions in both commit message and pull request prompts", async () => {
    const { diffSource } = createDiffSource(DIFF_WITH_ONE_FILE);
    const { generation, generateCalls } = createGeneration((request) =>
      request.schemaName === "CommitMessage"
        ? { message: "更新重试逻辑" }
        : { title: "新增重试回退", body: "重试临时失败。" },
    );
    const generator = createGitMetadataGenerator({
      workspaceGitService: diffSource,
      projectConfigStore: createTestProjectConfigStore(),
      generation,
      logger: createLogger().logger,
      readHostInstructions: () => "  Write in Simplified Chinese. Do not use em dashes.  ",
    });

    await generator.generateCommitMessage("/repo");
    await generator.generatePullRequestText("/repo", "main");

    expect(generateCalls[0].prompt).toContain("Concise, imperative mood, no trailing period.");
    expect(generateCalls[0].prompt).toContain(
      "Additional instructions:\nWrite in Simplified Chinese. Do not use em dashes.",
    );
    expect(generateCalls[1].prompt).toContain(
      "Clear, descriptive title; body explaining what changed and why.",
    );
    expect(generateCalls[1].prompt).toContain(
      "Additional instructions:\nWrite in Simplified Chinese. Do not use em dashes.",
    );
  });

  it("createAgentStructuredTextGeneration skips 403-disabled Automatic candidates on subsequent runs", async () => {
    const attemptedModels: Array<{ provider: string; model?: string }> = [];
    const activeAgents = new Map<string, { provider: string; model?: string }>();
    let nextId = 1;
    const agentManager = {
      getProviderAvailability: async (provider: string) => ({
        provider,
        available: true,
        error: null,
      }),
      createAgent: async (config: { provider: string; model?: string }) => {
        const id = `git-meta-${nextId++}`;
        activeAgents.set(id, { provider: config.provider, model: config.model });
        return { id };
      },
      runAgent: async (id: string) => {
        const entry = activeAgents.get(id)!;
        attemptedModels.push({ provider: entry.provider, model: entry.model });
        if (entry.provider === "opencode" && entry.model === "opencode-go/claude-haiku-5-5") {
          throw new Error(
            "Model access is disabled for claude-haiku-5-5 in this workspace.\n\ncode: 403",
          );
        }
        return {
          finalText: JSON.stringify({ message: "Add retry logic" }),
          timeline: [],
        };
      },
      closeAgent: async (id: string) => {
        activeAgents.delete(id);
      },
      deleteAgentState: async () => undefined,
    } as unknown as AgentManager;

    const generation = createAgentStructuredTextGeneration({
      agentManager,
      providerSnapshotManager: {
        listProviders: async () => [
          {
            provider: "opencode",
            status: "ready",
            enabled: true,
            models: [
              {
                provider: "opencode",
                id: "opencode-go/claude-haiku-5-5",
                label: "Claude Haiku 5.5",
              },
            ],
          },
          {
            provider: "antigravity",
            status: "ready",
            enabled: true,
            models: [
              {
                provider: "antigravity",
                id: "gemini-4-neon",
                label: "Gemini 4 Neon",
                isDefault: true,
              },
            ],
          },
        ],
      },
      readDaemonConfig: () => ({}),
      getFocusedSelection: () => ({ provider: "antigravity", model: "gemini-4-neon" }),
      logger: { info: () => undefined, warn: () => undefined },
    });

    const schema = z.object({ message: z.string() });
    await generation.generate({
      cwd: "/repo",
      prompt: "Generate commit message",
      schema,
      schemaName: "CommitMessage",
      agentTitle: "Commit message generator",
    });
    expect(attemptedModels).toEqual([
      { provider: "opencode", model: "opencode-go/claude-haiku-5-5" },
      { provider: "antigravity", model: "gemini-4-neon" },
    ]);

    attemptedModels.length = 0;
    await generation.generate({
      cwd: "/repo",
      prompt: "Generate second commit message",
      schema,
      schemaName: "CommitMessage",
      agentTitle: "Commit message generator",
    });
    expect(attemptedModels).toEqual([{ provider: "antigravity", model: "gemini-4-neon" }]);
  });
});
