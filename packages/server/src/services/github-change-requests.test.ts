import { describe, expect, it } from "vitest";
import { readGitHubChangeRequests } from "./github-change-requests.js";

const PR_URL = "https://github.com/acme/repo/pull/42";

function makePrResponse(nodes: unknown[]) {
  return {
    request0: {
      pullRequest: {
        state: "OPEN",
        headRefOid: "abc123",
        reviewDecision: null,
        statusCheckRollup: {
          state: "FAILURE",
          contexts: {
            nodes,
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
        comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
        reviews: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
        reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
        timelineItems: { nodes: [] },
      },
    },
  };
}

function checkRun(input: {
  id: string;
  name: string;
  conclusion: string;
  workflowRunId: number;
}) {
  return {
    __typename: "CheckRun",
    id: input.id,
    name: input.name,
    status: "COMPLETED",
    conclusion: input.conclusion,
    checkSuite: { workflowRun: { databaseId: input.workflowRunId } },
  };
}

async function readChecks(nodes: unknown[]) {
  const result = await readGitHubChangeRequests([PR_URL], {
    read: async () => makePrResponse(nodes),
    batchSize: 10,
    firstBatchSize: 10,
    onChecks: () => undefined,
    isObserved: () => true,
    knownActivityRevisions: () => undefined,
  });
  const snapshot = result.get(PR_URL);
  if (!snapshot || snapshot instanceof Error) {
    throw snapshot ?? new Error("Missing snapshot");
  }
  return snapshot;
}

describe("github-change-requests skipped check run precedence", () => {
  it("does not let a newer skipped run hide an earlier failed run of the same check", async () => {
    const snapshot = await readChecks([
      checkRun({ id: "fail-1", name: "build", conclusion: "FAILURE", workflowRunId: 100 }),
      checkRun({ id: "skip-2", name: "build", conclusion: "SKIPPED", workflowRunId: 101 }),
    ]);
    expect(snapshot.checksState).toBe("failed");
    expect(snapshot.checks).toEqual([
      expect.objectContaining({ id: "fail-1", name: "build", state: "failed" }),
    ]);
  });

  it("replaces an older skipped run with a real run regardless of workflow run id", async () => {
    const snapshot = await readChecks([
      checkRun({ id: "skip-1", name: "build", conclusion: "SKIPPED", workflowRunId: 101 }),
      checkRun({ id: "pass-2", name: "build", conclusion: "SUCCESS", workflowRunId: 100 }),
    ]);
    expect(snapshot.checksState).toBe("passed");
    expect(snapshot.checks).toEqual([
      expect.objectContaining({ id: "pass-2", name: "build", state: "passed" }),
    ]);
  });

  it("keeps a newer real run over an older real run", async () => {
    const snapshot = await readChecks([
      checkRun({ id: "fail-1", name: "build", conclusion: "FAILURE", workflowRunId: 100 }),
      checkRun({ id: "pass-2", name: "build", conclusion: "SUCCESS", workflowRunId: 101 }),
    ]);
    expect(snapshot.checksState).toBe("passed");
    expect(snapshot.checks).toEqual([
      expect.objectContaining({ id: "pass-2", name: "build", state: "passed" }),
    ]);
  });
});
