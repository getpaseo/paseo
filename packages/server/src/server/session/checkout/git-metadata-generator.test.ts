import { describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { createTempDirSync, removeTempDirSync } from "../../../test-utils/temp-dir.js";
import { join } from "node:path";
import {
  StructuredAgentFallbackError,
  StructuredAgentResponseError,
} from "../../agent/agent-response-loop.js";
import type { CheckoutDiffCompare, CheckoutDiffResult } from "../../../utils/checkout-git.js";
import type { WorkspaceGitService } from "../../workspace-git-service.js";
import { createTestProjectConfigStore } from "../../../test-utils/project-config-store.js";
import {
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
      draft: true,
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
      draft: false,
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
    expect(generateCalls[0].prompt).toContain("Decide whether to create it as a draft");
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
      draft: false,
    });
  });

  it("uses project instructions for issue discovery and fails closed when generation fails", async () => {
    const repoRoot = createTempDirSync("paseo-pr-policy-", { cleanup: "manual" });
    try {
      writeFileSync(
        join(repoRoot, "paseo.json"),
        JSON.stringify({
          metadataGeneration: {
            pullRequest: { instructions: "Create a draft and look for related issues." },
          },
        }),
      );
      const { diffSource } = createDiffSource(DIFF_WITH_ONE_FILE);
      diffSource.resolveRepoRoot = async () => repoRoot;
      const { generation } = createGeneration(() => ({
        title: "Fix retry failure",
        body: "Retries transient errors.",
        draft: true,
        issueSearchQuery: "retry failure",
      }));
      const generator = createGitMetadataGenerator({
        workspaceGitService: diffSource,
        projectConfigStore: createTestProjectConfigStore(),
        generation,
        logger: createLogger().logger,
      });
      await expect(generator.generatePullRequestText(repoRoot)).resolves.toEqual({
        title: "Fix retry failure",
        body: "Retries transient errors.",
        draft: true,
        issueSearchQuery: "retry failure",
      });

      const failing = createGitMetadataGenerator({
        workspaceGitService: diffSource,
        projectConfigStore: createTestProjectConfigStore(),
        generation: createGeneration(() => {
          throw new StructuredAgentFallbackError([]);
        }).generation,
        logger: createLogger().logger,
      });
      await expect(failing.generatePullRequestText(repoRoot)).rejects.toBeInstanceOf(
        StructuredAgentFallbackError,
      );
      writeFileSync(join(repoRoot, "paseo.json"), "{invalid");
      await expect(generator.generatePullRequestText(repoRoot)).rejects.toThrow(
        "Unable to read project PR instructions",
      );
    } finally {
      removeTempDirSync(repoRoot);
    }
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
});
