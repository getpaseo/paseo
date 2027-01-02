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
  status?: string;
  conclusion?: string | null;
  workflowRunId?: number | null;
  startedAt?: string | null;
  completedAt?: string | null;
}) {
  return {
    __typename: "CheckRun",
    id: input.id,
    name: input.name,
    status: input.status ?? "COMPLETED",
    conclusion: input.conclusion === undefined ? "SUCCESS" : input.conclusion,
    ...(input.startedAt !== undefined ? { startedAt: input.startedAt } : {}),
    ...(input.completedAt !== undefined ? { completedAt: input.completedAt } : {}),
    ...(input.workflowRunId !== undefined
      ? { checkSuite: { workflowRun: { databaseId: input.workflowRunId } } }
      : {}),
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

  it("does not let a newer skipped run hide an earlier failed run regardless of node order", async () => {
    const snapshot = await readChecks([
      checkRun({ id: "skip-2", name: "build", conclusion: "SKIPPED", workflowRunId: 101 }),
      checkRun({ id: "fail-1", name: "build", conclusion: "FAILURE", workflowRunId: 100 }),
    ]);
    expect(snapshot.checksState).toBe("failed");
    expect(snapshot.checks).toEqual([
      expect.objectContaining({ id: "fail-1", name: "build", state: "failed" }),
    ]);
  });

  it("does not let a newer skipped run finalize an earlier running or queued check as passed", async () => {
    const runningSnapshot = await readChecks([
      checkRun({
        id: "run-1",
        name: "build",
        status: "IN_PROGRESS",
        conclusion: null,
        workflowRunId: 100,
      }),
      checkRun({ id: "skip-2", name: "build", conclusion: "SKIPPED", workflowRunId: 101 }),
    ]);
    expect(runningSnapshot.checksState).toBe("pending");
    expect(runningSnapshot.checks).toEqual([
      expect.objectContaining({ id: "run-1", name: "build", state: "pending" }),
    ]);

    const queuedSnapshot = await readChecks([
      checkRun({
        id: "skip-2",
        name: "build",
        conclusion: "SKIPPED",
        completedAt: "2027-01-02T00:00:00Z",
      }),
      checkRun({
        id: "queue-1",
        name: "build",
        status: "QUEUED",
        conclusion: null,
        startedAt: null,
        completedAt: null,
      }),
    ]);
    expect(queuedSnapshot.checksState).toBe("pending");
    expect(queuedSnapshot.checks).toEqual([
      expect.objectContaining({ id: "queue-1", name: "build", state: "pending" }),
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

  it("keeps a newer passing rerun over an earlier failure, even with an even newer skipped run", async () => {
    const snapshot = await readChecks([
      checkRun({ id: "fail-1", name: "build", conclusion: "FAILURE", workflowRunId: 100 }),
      checkRun({ id: "pass-2", name: "build", conclusion: "SUCCESS", workflowRunId: 101 }),
      checkRun({ id: "skip-3", name: "build", conclusion: "SKIPPED", workflowRunId: 102 }),
    ]);
    expect(snapshot.checksState).toBe("passed");
    expect(snapshot.checks).toEqual([
      expect.objectContaining({ id: "pass-2", name: "build", state: "passed" }),
    ]);
  });

  it("keeps the latest skipped run when all runs of a check were skipped", async () => {
    const snapshot = await readChecks([
      checkRun({ id: "skip-1", name: "build", conclusion: "SKIPPED", workflowRunId: 100 }),
      checkRun({ id: "skip-2", name: "build", conclusion: "SKIPPED", workflowRunId: 101 }),
    ]);
    expect(snapshot.checksState).toBe("passed");
    expect(snapshot.checks).toEqual([
      expect.objectContaining({ id: "skip-2", name: "build", state: "neutral" }),
    ]);
  });

  it("still lets a newer explicit NEUTRAL run replace an older failed run", async () => {
    const snapshot = await readChecks([
      checkRun({ id: "fail-1", name: "lint", conclusion: "FAILURE", workflowRunId: 100 }),
      checkRun({ id: "neutral-2", name: "lint", conclusion: "NEUTRAL", workflowRunId: 101 }),
    ]);
    expect(snapshot.checksState).toBe("passed");
    expect(snapshot.checks).toEqual([
      expect.objectContaining({ id: "neutral-2", name: "lint", state: "neutral" }),
    ]);
  });
});
