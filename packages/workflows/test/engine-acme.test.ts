import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineTrigger, defineWorkflow, expr, finish, ref, step, tpl } from "../src/dsl.js";
import {
  createWorkflowEngine,
  type AgentRunner,
  type EventActor,
  type IntegrationAuthSlot,
  type JsonObject,
  type NormalizedIntegrationEvent,
  type WorkflowIntegration,
  type AgentTargetIR,
  type WorkflowIR,
} from "../src/index.js";
import {
  createFakeAgentRunner,
  createFakeClock,
  createFakeGateSink,
  createMemoryIntegrationConnections,
  createMemoryIntegrationStorage,
  createMemoryWorkflowStore,
} from "../src/testing.js";
import { createLeaseRecorder, type IssuedLease, type LeaseRecorder } from "./lease-recorder.js";

/** Enforces Hard Mechanical Boundary 2: every IR passes through JSON round-trip before execution. */
function roundTripIR(ir: WorkflowIR): WorkflowIR {
  return JSON.parse(JSON.stringify(ir)) as WorkflowIR;
}

interface AcmeHarness {
  readonly integration: WorkflowIntegration;
  readonly leases: LeaseRecorder;
  readonly mergedPrs: JsonObject[];
  readonly closedIssues: JsonObject[];
}

function createAcmeIntegration(id = "acme"): AcmeHarness {
  const leases = createLeaseRecorder();
  const mergedPrs: JsonObject[] = [];
  const closedIssues: JsonObject[] = [];

  const integration: WorkflowIntegration = {
    id,
    triggers: {
      "acme.issue_created": {
        event: "acme.issue_created",
        filterSchema: z.object({ repo: z.string().optional() }),
      },
      "acme.ci_status": {
        event: "acme.ci_status",
      },
    },
    auth: leases.auth(id),
    steps: {
      wait_ci: {
        inputSchema: z.object({
          repo: z.string(),
          pr_number: z.number().int(),
          head_sha: z.string(),
        }),
        outputSchema: z.object({
          conclusion: z.string(),
          failure_summary: z.string().nullable().optional(),
        }),
        outcomes: ["green", "red"],
        async execute(input) {
          const waitKey = `ci:${String(input["repo"])}#${String(input["pr_number"])}@${String(input["head_sha"])}`;
          return { status: "suspended", waitKey };
        },
        async onEvent(event, input) {
          if (event.type !== "acme.ci_status") {
            return { status: "still_waiting" };
          }
          if (
            event.payload["repo"] !== input["repo"] ||
            event.payload["pr_number"] !== input["pr_number"] ||
            event.payload["head_sha"] !== input["head_sha"]
          ) {
            return { status: "still_waiting" };
          }
          const state = event.payload["state"];
          if (state === "pending") {
            return { status: "still_waiting" };
          }
          if (state === "green") {
            return {
              status: "completed",
              outcome: "green",
              output: { conclusion: "green", failure_summary: null },
            };
          }
          return {
            status: "completed",
            outcome: "red",
            output: {
              conclusion: "red",
              failure_summary:
                typeof event.payload["summary"] === "string"
                  ? event.payload["summary"]
                  : "tests failed",
            },
          };
        },
      },
      merge_pr: {
        inputSchema: z.object({
          repo: z.string(),
          pr_number: z.number().int(),
          note: z.string().optional(),
        }),
        outputSchema: z.object({ merged: z.boolean() }),
        outcomes: ["merged", "conflict"],
        async execute(input) {
          mergedPrs.push(structuredClone(input));
          return { status: "completed", outcome: "merged", output: { merged: true } };
        },
      },
      close_issue: {
        inputSchema: z.object({
          repo: z.string(),
          issue_number: z.number().int(),
          comment: z.string(),
        }),
        outcomes: ["closed"],
        async execute(input) {
          closedIssues.push(structuredClone(input));
          return { status: "completed", outcome: "closed", output: { closed: true } };
        },
      },
    },
    tools: {
      grantSchema: z.object({ repo: z.string(), allowWrite: z.boolean() }),
      tools: [
        {
          name: "acme.post_note",
          description: "Post a note on an Acme item",
          inputSchema: {
            type: "object",
            required: ["body"],
            properties: { body: { type: "string" } },
            additionalProperties: false,
          },
        },
      ],
      async execute(tool, args, grant, ctx) {
        if (tool !== "acme.post_note") {
          throw new Error(`unknown tool ${tool}`);
        }
        await ctx.storage.set("last_tool_note", {
          body: args["body"] ?? "",
          grant,
        });
        return { ok: true };
      },
    },
  };

  return { integration, leases, mergedPrs, closedIssues };
}

function makeEvent(
  type: string,
  payload: JsonObject,
  options: {
    readonly id?: string;
    readonly connection?: string;
    readonly actor?: EventActor;
    readonly prompt?: string;
    readonly occurredAt?: Date;
  } = {},
): NormalizedIntegrationEvent {
  return {
    id: options.id ?? `evt_${Math.random().toString(36).slice(2)}`,
    type,
    connection: options.connection ?? "acme-main",
    actor: options.actor ?? { id: "u1", login: "alice", isBot: false, isSelfApp: false },
    payload,
    prompt: options.prompt,
    occurredAt: options.occurredAt ?? new Date("2026-06-01T00:00:00.000Z"),
  };
}

describe("fake acme integration end-to-end engine contract", () => {
  it("runs a 1-state shorthand trigger, enforces filters, and revokes auth lease after completion", async () => {
    const acme = createAcmeIntegration();
    const clock = createFakeClock();
    const runner = createFakeAgentRunner((req) => {
      // Auth token MUST be active while the agent step runs.
      expect(req.secrets["ACME_TOKEN"]).toBe(acme.leases.issued.at(-1)!.env["ACME_TOKEN"]);
      expect(acme.leases.active.size).toBe(1);
      return { status: "completed", outcome: "ok", output: { handled: true } };
    });

    const triggerIR = roundTripIR(
      defineTrigger({
        name: "acme-mention",
        on: [
          {
            event: "acme.comment",
            connection: "acme-main",
            filters: {
              repo: "acme/widget",
              from_users: ["alice"],
              contains: "@bot",
              exclude_contains: "@bot ignore",
            },
          },
        ],
        run: {
          auth: { acme: { connection: "acme-main" } },
          prompt: tpl`Handle comment on #${ref("event.item.number")}: ${ref("paseo.prompt")}`,
        },
      }),
    );

    const engine = createWorkflowEngine({
      store: createMemoryWorkflowStore(),
      runner,
      gates: createFakeGateSink(),
      integrations: [acme.integration],
      clock,
      workflows: [triggerIR],
    });

    // Ignored because of exclude_contains
    const ignored = await engine.ingest(
      makeEvent(
        "acme.comment",
        { repo: "acme/widget", item: { number: 7 } },
        { prompt: "@bot ignore this" },
      ),
    );
    expect(ignored.matchedRuns).toHaveLength(0);

    // Matched
    const matched = await engine.ingest(
      makeEvent(
        "acme.comment",
        { repo: "acme/widget", item: { number: 7 } },
        { prompt: "@bot fix please" },
      ),
    );
    expect(matched.matchedRuns).toHaveLength(1);
    expect(matched.matchedRuns[0]?.status).toBe("succeeded");
    expect(runner.requests[0]?.prompt).toBe("Handle comment on #7: @bot fix please");
    expect(acme.leases.issued).toHaveLength(1);
    expect(acme.leases.revoked).toEqual(acme.leases.issuedIds());
    expect(acme.leases.active.size).toBe(0);
  });

  it("drives full issue -> fix -> acme.wait_ci suspend/resume -> kind: workflow -> merge", async () => {
    const acme = createAcmeIntegration();
    const clock = createFakeClock();
    const gates = createFakeGateSink();

    const reviewIR = roundTripIR(
      defineWorkflow({
        id: "acme-review",
        key: tpl`review:${ref("inputs.repo")}#${ref("inputs.pr_number")}@${ref("inputs.head_sha")}`,
        onConflict: { active: "keep", success: "keep" },
        on: [{ event: "workflow.call", next: "review" }],
        inputs: {
          repo: { type: "string", default: "acme/widget" },
          pr_number: { type: "number", required: true },
          head_sha: { type: "string", required: true },
        },
        steps: {
          review: step.agent({
            auth: { acme: { connection: "acme-main" } },
            prompt: tpl`Review #${ref("inputs.pr_number")}@${ref("inputs.head_sha")}`,
            outcomes: ["approved", "changes_requested"],
            output: z.object({
              confidence: z.number().int(),
            }),
            on: {
              approved: finish.success({
                outcome: "approved",
                outputs: { confidence: ref("steps.review.outputs.confidence") },
              }),
              changes_requested: finish.success({
                outcome: "changes_requested",
                outputs: { confidence: ref("steps.review.outputs.confidence") },
              }),
            },
          }),
        },
      }),
    );

    const issueToPrIR = roundTripIR(
      defineWorkflow({
        id: "acme-issue-to-pr",
        key: tpl`${ref("event.repo")}#${ref("event.issue_number")}`,
        onConflict: { active: "keep", success: "replace" },
        on: [
          {
            event: "acme.issue_created",
            connection: "acme-main",
            filters: { repo: "acme/widget" },
            next: "fix",
          },
        ],
        steps: {
          fix: step.agent({
            maxLoops: 3,
            auth: { acme: { connection: "acme-main" } },
            prompt: tpl`Fix #${ref("event.issue_number")}`,
            outcomes: ["pr_ready"],
            output: z.object({
              pr_number: z.number().int(),
              head_sha: z.string(),
            }),
            on: {
              pr_ready: "wait_ci",
            },
            onMaxLoopsExceeded: finish.failed("too_many_loops"),
          }),
          wait_ci: step.integration("acme.wait_ci", {
            input: {
              repo: ref("event.repo"),
              pr_number: ref("steps.fix.outputs.pr_number"),
              head_sha: ref("steps.fix.outputs.head_sha"),
            },
            timeout: "60m",
            on: {
              green: "call_review",
              red: "fix",
            },
            onTimeout: finish.failed("ci_timeout"),
          }),
          call_review: step.workflow({
            workflow: "acme-review",
            inputs: {
              repo: ref("event.repo"),
              pr_number: ref("steps.fix.outputs.pr_number"),
              head_sha: ref("steps.fix.outputs.head_sha"),
            },
            timeout: "30m",
            on: {
              approved: "merge",
              changes_requested: "fix",
            },
            onTimeout: finish.failed("review_timeout"),
          }),
          merge: step.integration("acme.merge_pr", {
            auth: { acme: { connection: "acme-main" } },
            input: {
              repo: ref("event.repo"),
              pr_number: ref("steps.fix.outputs.pr_number"),
            },
            on: { merged: finish.success(), conflict: finish.failed("merge_conflict") },
          }),
        },
      }),
    );

    const pendingReviewExecs: { runId: string; executionId: string }[] = [];
    const runner = createFakeAgentRunner((req) => {
      if (req.workflowId === "acme-issue-to-pr" && req.stepId === "fix") {
        return {
          status: "completed",
          outcome: "pr_ready",
          output: { pr_number: 55, head_sha: "sha_1" },
        };
      }
      if (req.workflowId === "acme-review") {
        pendingReviewExecs.push({ runId: req.runId, executionId: req.executionId });
        return { status: "running", executionId: req.executionId };
      }
      throw new Error(`unexpected agent request ${req.workflowId}:${req.stepId}`);
    });

    const engine = createWorkflowEngine({
      store: createMemoryWorkflowStore(),
      runner,
      gates,
      integrations: [acme.integration],
      clock,
      workflows: [reviewIR, issueToPrIR],
    });

    // 1. Issue arrives -> fix runs & completes -> suspends in acme.wait_ci with ZERO active leases.
    const ingested = await engine.ingest(
      makeEvent("acme.issue_created", { repo: "acme/widget", issue_number: 10 }),
    );
    const parentRunId = ingested.matchedRuns[0]!.id;
    expect(ingested.matchedRuns[0]?.status).toBe("waiting");
    expect(ingested.matchedRuns[0]?.currentState).toBe("wait_ci");
    expect(acme.leases.active.size).toBe(0);

    // 2. Pending CI event keeps waiting (still_waiting).
    const pendingCi = await engine.ingest(
      makeEvent("acme.ci_status", {
        repo: "acme/widget",
        pr_number: 55,
        head_sha: "sha_1",
        state: "pending",
      }),
    );
    expect(pendingCi.resumedRuns).toHaveLength(0);
    expect((await engine.getRun(parentRunId))?.currentState).toBe("wait_ci");

    // 3. Green CI event resumes -> enters call_review -> starts acme-review!
    const greenCi = await engine.ingest(
      makeEvent("acme.ci_status", {
        repo: "acme/widget",
        pr_number: 55,
        head_sha: "sha_1",
        state: "green",
      }),
    );
    expect(greenCi.resumedRuns).toHaveLength(1);
    expect((await engine.getRun(parentRunId))?.currentState).toBe("call_review");
    expect((await engine.getRun(parentRunId))?.status).toBe("waiting");
    expect(pendingReviewExecs).toHaveLength(1);
    // Review agent is running, holding its own lease.
    expect(acme.leases.active.size).toBe(1);

    // 4. Async review completes -> wakes parent -> merges PR -> succeeded!
    const reviewRun = await engine.completeAgentStep({
      runId: pendingReviewExecs[0]!.runId,
      executionId: pendingReviewExecs[0]!.executionId,
      outcome: "approved",
      output: { confidence: 5 },
    });
    expect(reviewRun.status).toBe("succeeded");

    const finalParent = await engine.getRun(parentRunId);
    expect(finalParent?.status).toBe("succeeded");
    expect(acme.mergedPrs).toEqual([{ repo: "acme/widget", pr_number: 55 }]);
    expect(acme.leases.active.size).toBe(0);
    expect(acme.leases.revoked.length).toBe(acme.leases.issued.length);
  });

  it("handles kind: workflow success: keep cache-hit AND synchronous callee completion", async () => {
    const acme = createAcmeIntegration();
    const clock = createFakeClock();
    let reviewCalls = 0;

    const reviewIR = roundTripIR(
      defineWorkflow({
        id: "acme-review",
        key: tpl`review:acme/widget#${ref("inputs.pr_number")}@${ref("inputs.head_sha")}`,
        onConflict: { active: "keep", success: "keep" },
        on: [
          { event: "manual.run", next: "review" },
          { event: "workflow.call", next: "review" },
        ],
        inputs: {
          pr_number: { type: "number", required: true },
          head_sha: { type: "string", required: true },
        },
        steps: {
          review: step.agent({
            prompt: tpl`Review #${ref("inputs.pr_number")}`,
            outcomes: ["approved"],
            on: { approved: finish.success({ outcome: "approved" }) },
          }),
        },
      }),
    );

    const consumerIR = roundTripIR(
      defineWorkflow({
        id: "acme-consumer",
        on: [{ event: "manual.run", next: "call_review" }],
        inputs: { pr_number: { type: "number" }, head_sha: { type: "string" } },
        steps: {
          call_review: step.workflow({
            workflow: "acme-review",
            inputs: { pr_number: ref("inputs.pr_number"), head_sha: ref("inputs.head_sha") },
            on: { approved: finish.success({ reason: "got_review" }) },
          }),
        },
      }),
    );

    const runner = createFakeAgentRunner(() => {
      reviewCalls += 1;
      return { status: "completed", outcome: "approved" };
    });

    const engine = createWorkflowEngine({
      store: createMemoryWorkflowStore(),
      runner,
      gates: createFakeGateSink(),
      integrations: [acme.integration],
      clock,
      workflows: [reviewIR, consumerIR],
    });

    // Case 1: Cache hit (succeeded BEFORE call_review runs -> zero extra review dispatch!)
    await engine.start({
      workflowId: "acme-review",
      inputs: { pr_number: 1, head_sha: "sha_cached" },
    });
    expect(reviewCalls).toBe(1);

    const cachedConsumer = await engine.start({
      workflowId: "acme-consumer",
      inputs: { pr_number: 1, head_sha: "sha_cached" },
    });
    expect(cachedConsumer.status).toBe("succeeded");
    expect(cachedConsumer.finishReason).toBe("got_review");
    expect(reviewCalls).toBe(1);

    // Case 2: Cache miss + synchronous callee completion -> zero race!
    const dispatchedConsumer = await engine.start({
      workflowId: "acme-consumer",
      inputs: { pr_number: 2, head_sha: "sha_sync" },
    });
    expect(dispatchedConsumer.status).toBe("succeeded");
    expect(dispatchedConsumer.finishReason).toBe("got_review");
    expect(reviewCalls).toBe(2);
  });

  it("enforces maxLoops + onMaxLoopsExceeded, native gate choices + notes, and gate timeout", async () => {
    const acme = createAcmeIntegration();
    const clock = createFakeClock();
    const gates = createFakeGateSink();
    let fixAttempts = 0;

    const workflowIR = roundTripIR(
      defineWorkflow({
        id: "acme-loop-and-gate",
        on: [{ event: "acme.issue_created", next: "fix" }],

        steps: {
          fix: step.agent({
            maxLoops: 2,
            prompt: tpl`Attempt fix #${ref("event.issue_number")}`,
            outcomes: ["red"],
            on: { red: "fix" },
            onMaxLoopsExceeded: "maintainer_gate",
          }),
          maintainer_gate: step.gate({
            title: tpl`Need decision on #${ref("event.issue_number")}`,
            summary: "Fix failed CI twice",
            recommended: "close",
            choices: [
              { id: "close", label: "Close issue" },
              { id: "waive", label: "Waive and done" },
            ],
            timeout: "7d",
            onTimeout: finish.skipped({ outcome: "gate_expired", reason: "gate_expired" }),
            on: {
              close: "close_issue",
              waive: finish.success({ reason: "waived" }),
            },
          }),
          close_issue: step.integration("acme.close_issue", {
            input: {
              repo: "acme/widget",
              issue_number: ref("event.issue_number"),
              comment: tpl`Closed by ${ref("gate.actor")}: ${ref("gate.note")}`,
            },
            on: { closed: finish.success({ reason: "closed_by_gate" }) },
          }),
        },
      }),
    );

    const runner = createFakeAgentRunner(() => {
      fixAttempts += 1;
      return { status: "completed", outcome: "red" };
    });

    const engine = createWorkflowEngine({
      store: createMemoryWorkflowStore(),
      runner,
      gates,
      integrations: [acme.integration],
      clock,
      workflows: [workflowIR],
    });

    // Run 1: exhausts maxLoops=2 -> opens gate -> resolved with choice + note + actor
    const run1 = await engine.start({
      workflowId: "acme-loop-and-gate",
      event: makeEvent("acme.issue_created", { issue_number: 77 }),
    });
    expect(fixAttempts).toBe(2);
    expect(run1.status).toBe("waiting");
    expect(run1.currentState).toBe("maintainer_gate");
    expect(gates.opened).toHaveLength(1);
    expect((await engine.listOpenGates({ runId: run1.id })).length).toBe(1);

    const gate1Id = gates.opened[0]!.id;
    await expect(engine.resolveGate(gate1Id, { choice: "bogus" })).rejects.toThrow(
      /invalid gate choice/i,
    );

    const resolvedRun1 = await engine.resolveGate(gate1Id, {
      choice: "close",
      note: "duplicate of #12",
      actor: "mo",
    });
    expect(resolvedRun1.status).toBe("succeeded");
    expect(resolvedRun1.finishReason).toBe("closed_by_gate");
    expect(gates.resolved).toHaveLength(1);
    expect(acme.closedIssues).toEqual([
      { repo: "acme/widget", issue_number: 77, comment: "Closed by mo: duplicate of #12" },
    ]);

    // Run 2: gate times out via FakeClock + tick()
    const run2 = await engine.start({
      workflowId: "acme-loop-and-gate",
      event: makeEvent("acme.issue_created", { issue_number: 78 }),
    });
    expect(run2.status).toBe("waiting");
    clock.advance(7 * 86_400_000);
    const ticked = await engine.tick();
    expect(ticked.wokenRuns).toHaveLength(1);
    expect(ticked.wokenRuns[0]?.status).toBe("skipped");
    expect(ticked.wokenRuns[0]?.finishReason).toBe("gate_expired");
    expect(gates.expired).toHaveLength(1);
    expect(await engine.listOpenGates()).toHaveLength(0);
  });

  it("guarantees auth lease revocation on runner error, schema failure, cancel, pause, and before wait", async () => {
    const acme = createAcmeIntegration();
    const clock = createFakeClock();

    const schemaWorkflow = roundTripIR(
      defineWorkflow({
        id: "acme-auth-test",
        on: [{ event: "manual.run", next: "work" }],

        steps: {
          work: step.agent({
            auth: { acme: { connection: "acme-main" } },
            prompt: "work",
            output: z.object({ required_num: z.number().int() }),
            on: { ok: "nap" },
          }),
          nap: step.sleep({ duration: "10m", on: { done: finish.success() } }),
        },
      }),
    );

    const runner = createFakeAgentRunner();
    const engine = createWorkflowEngine({
      store: createMemoryWorkflowStore(),
      runner,
      gates: createFakeGateSink(),
      integrations: [acme.integration],
      clock,
      workflows: [schemaWorkflow],
    });

    // 1. Runner throws error -> lease revoked
    runner.setHandler(() => {
      throw new Error("boom");
    });
    const rErr = await engine.start({ workflowId: "acme-auth-test" });
    expect(rErr.status).toBe("failed");
    expect(acme.leases.active.size).toBe(0);

    // 2. Output fails JSON Schema validation -> lease revoked
    runner.setHandler(() => ({
      status: "completed",
      output: { required_num: "not-a-number" as unknown as number },
    }));
    const rBadOut = await engine.start({ workflowId: "acme-auth-test" });
    expect(rBadOut.status).toBe("failed");
    expect(rBadOut.finishReason).toMatch(/validation failed/i);
    expect(acme.leases.active.size).toBe(0);

    // 3. Async agent cancelled mid-flight -> agent cancelled & lease revoked
    runner.setHandler((req) => ({ status: "running", executionId: req.executionId }));
    const rRunning = await engine.start({ workflowId: "acme-auth-test" });
    expect(rRunning.status).toBe("running");
    expect(acme.leases.active.size).toBe(1);
    const rCancelled = await engine.cancel(rRunning.id, "user_stop");
    expect(rCancelled.status).toBe("cancelled");
    expect(acme.leases.active.size).toBe(0);
    expect(runner.cancelled.length).toBe(1);

    // 4. Async agent paused mid-flight -> lease revoked; resumed -> runs cleanly -> sleeps with 0 leases
    const rPauseTarget = await engine.start({ workflowId: "acme-auth-test" });
    expect(acme.leases.active.size).toBe(1);
    const rPaused = await engine.pause(rPauseTarget.id);
    expect(rPaused.status).toBe("paused");
    expect(acme.leases.active.size).toBe(0);

    runner.setHandler(() => ({
      status: "completed",
      output: { required_num: 42 },
    }));
    const rResumed = await engine.resume(rPauseTarget.id);
    expect(rResumed.status).toBe("waiting");
    expect(rResumed.currentState).toBe("nap");
    expect(acme.leases.active.size).toBe(0);

    // Pause while waiting on sleep -> clock passes -> tick ignores paused -> resume completes!
    await engine.pause(rPauseTarget.id);
    clock.advance(10 * 60_000);
    expect((await engine.tick()).wokenRuns).toHaveLength(0);
    const rFinished = await engine.resume(rPauseTarget.id);
    expect(rFinished.status).toBe("succeeded");
    expect(acme.leases.revoked.length).toBe(acme.leases.issued.length);
  });

  it("enforces conflict policies (keep, replace, queue) and branch steps", async () => {
    const acme = createAcmeIntegration();
    const clock = createFakeClock();

    const makeConflictWorkflow = (id: string, active: "keep" | "replace" | "queue"): WorkflowIR =>
      roundTripIR(
        defineWorkflow({
          id,
          key: "acme/widget#1",
          onConflict: { active, success: "replace" },
          on: [{ event: "manual.run", next: "check_prep" }],
          inputs: { skip_first: { type: "boolean", default: false } },
          steps: {
            check_prep: step.branch({
              cases: [{ if: expr.not(ref("inputs.skip_first")), next: "optional_prep" }],
              else: "main",
            }),
            optional_prep: step.agent({
              prompt: "prep",
              on: { ok: "main" },
            }),
            main: step.agent({
              auth: { acme: { connection: "acme-main" } },
              prompt: "main",
              on: { ok: finish.success() },
            }),
          },
        }),
      );

    const runner = createFakeAgentRunner((req) => {
      if (req.stepId === "optional_prep") {
        return { status: "completed", outcome: "ok" };
      }
      return { status: "running", executionId: req.executionId };
    });

    const engine = createWorkflowEngine({
      store: createMemoryWorkflowStore(),
      runner,
      gates: createFakeGateSink(),
      integrations: [acme.integration],
      clock,
      workflows: [
        makeConflictWorkflow("wf-keep", "keep"),
        makeConflictWorkflow("wf-replace", "replace"),
        makeConflictWorkflow("wf-queue", "queue"),
      ],
    });

    // branch skips optional_prep when skip_first=true
    const r1 = await engine.start({ workflowId: "wf-keep", inputs: { skip_first: true } });
    expect(r1.currentState).toBe("main");
    expect(r1.attempts[0]?.stepId).toBe("check_prep");

    // keep returns existing active run
    const r1Dup = await engine.start({ workflowId: "wf-keep" });
    expect(r1Dup.id).toBe(r1.id);

    // replace supersedes and revokes previous run's lease
    const rc1 = await engine.start({ workflowId: "wf-replace", inputs: { skip_first: true } });
    const rc2 = await engine.start({ workflowId: "wf-replace", inputs: { skip_first: true } });
    expect(rc2.id).not.toBe(rc1.id);
    expect((await engine.getRun(rc1.id))?.status).toBe("cancelled");
    expect(acme.leases.active.size).toBe(2); // r1 + rc2

    // queue defers second run until first finishes, then auto-starts it
    const rq1 = await engine.start({ workflowId: "wf-queue", inputs: { skip_first: true } });
    const rq2 = await engine.start({ workflowId: "wf-queue", inputs: { skip_first: true } });
    expect(rq2.status).toBe("queued");

    const rq1Exec = rq1.attempts.find((a) => a.stepId === "main")!.executionId;
    await engine.completeAgentStep({ runId: rq1.id, executionId: rq1Exec, outcome: "ok" });
    expect((await engine.getRun(rq1.id))?.status).toBe("succeeded");
    expect((await engine.getRun(rq2.id))?.status).toBe("running");

    // listRuns filter works
    const runningRuns = await engine.listRuns({ status: "running" });
    expect(runningRuns.map((r) => r.id).sort()).toEqual([r1.id, rc2.id, rq2.id].sort());
  });

  it("delivers events to waiting runs under active: keep and supports integration tools slot over IntegrationContext", async () => {
    const acme = createAcmeIntegration();
    const clock = createFakeClock();
    const storage = createMemoryIntegrationStorage(clock);
    const connections = createMemoryIntegrationConnections([
      { id: "c1", name: "acme-main", integration: "acme" },
    ]);

    const keepWorkflow = roundTripIR(
      defineWorkflow({
        id: "acme-keep-wf",
        key: tpl`${ref("event.repo")}#${ref("event.pr_number")}`,
        onConflict: { active: "keep", success: "replace" },
        on: [{ event: "acme.ci_status", connection: "acme-main", next: "wait_ci" }],
        steps: {
          wait_ci: step.integration("acme.wait_ci", {
            input: {
              repo: ref("event.repo"),
              pr_number: ref("event.pr_number"),
              head_sha: ref("event.head_sha"),
            },
            on: { green: finish.success({ reason: "waited_green" }), red: finish.failed("red") },
          }),
        },
      }),
    );

    const engine = createWorkflowEngine({
      store: createMemoryWorkflowStore(),
      runner: createFakeAgentRunner(),
      gates: createFakeGateSink(),
      integrations: [acme.integration],
      clock,
      storage,
      connections,
      workflows: [keepWorkflow],
    });

    // First pending event opens the run and suspends in wait_ci.
    const first = await engine.ingest(
      makeEvent("acme.ci_status", {
        repo: "acme/widget",
        pr_number: 99,
        head_sha: "sha_sig",
        state: "pending",
      }),
    );
    const runId = first.matchedRuns[0]!.id;
    expect(first.matchedRuns[0]?.status).toBe("waiting");

    // Second event delivers to the waiting run via wait matching and completes it!
    const second = await engine.ingest(
      makeEvent("acme.ci_status", {
        repo: "acme/widget",
        pr_number: 99,
        head_sha: "sha_sig",
        state: "green",
      }),
    );
    expect(second.resumedRuns).toHaveLength(1);
    expect(second.resumedRuns[0]?.id).toBe(runId);
    expect(second.resumedRuns[0]?.status).toBe("succeeded");
    expect(second.resumedRuns[0]?.finishReason).toBe("waited_green");

    // Verify tools slot grant validation and execution using only IntegrationContext.
    const toolsSlot = acme.integration.tools!;
    const grant = toolsSlot.grantSchema.parse({ repo: "acme/widget", allowWrite: true });
    const toolResult = await toolsSlot.execute("acme.post_note", { body: "looks good" }, grant, {
      scopeId: "test",
      storage,
      connections,
      ingest: async (evt) => {
        await engine.ingest(evt);
      },
      fetch: globalThis.fetch.bind(globalThis),
      log: { debug() {}, info() {}, warn() {}, error() {} },
      now: () => clock.now(),
    });
    expect(toolResult).toEqual({ ok: true });
    expect(await storage.get("last_tool_note")).toEqual({
      body: "looks good",
      grant: { repo: "acme/widget", allowWrite: true },
    });
  });

  it("honors pause across kind: workflow, integration waits, and gates, and replays wakes on resume", async () => {
    const acme = createAcmeIntegration();
    const clock = createFakeClock();
    const gates = createFakeGateSink();

    const childIR = roundTripIR(
      defineWorkflow({
        id: "child-wf",
        on: [{ event: "workflow.call", next: "work" }],
        steps: {
          work: step.agent({
            prompt: "child",
            outcomes: ["approved"],
            on: { approved: finish.success({ outcome: "approved" }) },
          }),
        },
      }),
    );

    const waitWfIR = roundTripIR(
      defineWorkflow({
        id: "pause-wait-wf",
        on: [{ event: "manual.run", next: "call_child" }],
        steps: {
          call_child: step.workflow({
            workflow: "child-wf",
            on: { approved: finish.success({ reason: "child_approved" }) },
          }),
        },
      }),
    );

    const waitCiIR = roundTripIR(
      defineWorkflow({
        id: "pause-wait-ci",
        on: [{ event: "manual.run", next: "wait_ci" }],
        steps: {
          wait_ci: step.integration("acme.wait_ci", {
            input: { repo: "acme/widget", pr_number: 5, head_sha: "sha_p" },
            on: { green: finish.success({ reason: "ci_green" }), red: finish.failed("ci_red") },
          }),
        },
      }),
    );

    const gateIR = roundTripIR(
      defineWorkflow({
        id: "pause-gate",
        on: [{ event: "manual.run", next: "ask" }],
        steps: {
          ask: step.gate({
            title: "Approve while paused?",
            choices: [{ id: "ok", label: "OK" }],
            on: { ok: "record" },
          }),
          record: step.integration("acme.close_issue", {
            input: {
              repo: "acme/widget",
              issue_number: 5,
              comment: tpl`choice=${ref("gate.choice")} note=${ref("gate.note")}`,
            },
            on: { closed: finish.success({ reason: "gate_done" }) },
          }),
        },
      }),
    );

    const childExecs: { runId: string; executionId: string }[] = [];
    const runner = createFakeAgentRunner((req) => {
      childExecs.push({ runId: req.runId, executionId: req.executionId });
      return { status: "running", executionId: req.executionId };
    });

    const engine = createWorkflowEngine({
      store: createMemoryWorkflowStore(),
      runner,
      gates,
      integrations: [acme.integration],
      clock,
      workflows: [childIR, waitWfIR, waitCiIR, gateIR],
    });

    // 1. child finishes while caller is paused -> caller stays paused, then completes on resume
    const wfRun = await engine.start({ workflowId: "pause-wait-wf" });
    await engine.pause(wfRun.id);
    await engine.completeAgentStep({
      runId: childExecs[0]!.runId,
      executionId: childExecs[0]!.executionId,
      outcome: "approved",
    });
    expect((await engine.getRun(wfRun.id))?.status).toBe("paused");
    const wfResumed = await engine.resume(wfRun.id);
    expect(wfResumed.status).toBe("succeeded");
    expect(wfResumed.finishReason).toBe("child_approved");

    // 2. Integration wait event arrives while paused -> stays paused, then completes on resume
    const ciRun = await engine.start({ workflowId: "pause-wait-ci" });
    await engine.pause(ciRun.id);
    const ciIngest = await engine.ingest(
      makeEvent("acme.ci_status", {
        repo: "acme/widget",
        pr_number: 5,
        head_sha: "sha_p",
        state: "green",
      }),
    );
    expect(ciIngest.resumedRuns).toHaveLength(0);
    expect((await engine.getRun(ciRun.id))?.status).toBe("paused");
    const ciResumed = await engine.resume(ciRun.id);
    expect(ciResumed.status).toBe("succeeded");
    expect(ciResumed.finishReason).toBe("ci_green");

    // 3. Gate resolved while paused -> does NOT advance until resume, then runs downstream with gate context
    const gateRun = await engine.start({ workflowId: "pause-gate" });
    await engine.pause(gateRun.id);
    const gateId = gates.opened[0]!.id;
    const afterResolve = await engine.resolveGate(gateId, {
      choice: "ok",
      note: "approved during pause",
      actor: "mo",
    });
    expect(afterResolve.status).toBe("paused");
    expect(acme.closedIssues).toHaveLength(0);

    const gateResumed = await engine.resume(gateRun.id);
    expect(gateResumed.status).toBe("succeeded");
    expect(gateResumed.finishReason).toBe("gate_done");
    expect(acme.closedIssues).toEqual([
      {
        repo: "acme/widget",
        issue_number: 5,
        comment: "choice=ok note=approved during pause",
      },
    ]);
  });

  it("delivers an ingested event at most once per run with active: keep", async () => {
    const deliveries: string[] = [];
    const countingIntegration: WorkflowIntegration = {
      id: "acme",
      steps: {
        wait_stage: {
          inputSchema: z.object({ stage: z.string(), pr: z.number().int() }),
          outcomes: ["green"],
          async execute(input) {
            return {
              status: "suspended",
              waitKey: `stage:${String(input["stage"])}#${String(input["pr"])}`,
            };
          },
          async onEvent(event, input) {
            deliveries.push(String(input["stage"]));
            if (event.payload["pr"] === input["pr"] && event.payload["state"] === "green") {
              return { status: "completed", outcome: "green" };
            }
            return { status: "still_waiting" };
          },
        },
      },
    };

    const twoStageKeepIR = roundTripIR(
      defineWorkflow({
        id: "acme-two-stage-keep",
        key: tpl`pr#${ref("event.pr")}`,
        onConflict: { active: "keep", success: "replace" },
        on: [{ event: "acme.ci", connection: "acme-main", next: "first" }],
        steps: {
          first: step.integration("acme.wait_stage", {
            input: { stage: "first", pr: ref("event.pr") },
            on: { green: "second" },
          }),
          second: step.integration("acme.wait_stage", {
            input: { stage: "second", pr: ref("event.pr") },
            on: { green: finish.success({ reason: "both_stages" }) },
          }),
        },
      }),
    );

    const engine = createWorkflowEngine({
      store: createMemoryWorkflowStore(),
      runner: createFakeAgentRunner(),
      gates: createFakeGateSink(),
      integrations: [countingIntegration],
      clock: createFakeClock(),
      workflows: [twoStageKeepIR],
    });

    // Event 1 opens the run and suspends in `first`.
    const firstIngest = await engine.ingest(makeEvent("acme.ci", { pr: 1, state: "pending" }));
    const runId = firstIngest.matchedRuns[0]!.id;
    expect(firstIngest.matchedRuns[0]?.status).toBe("waiting");
    expect(firstIngest.matchedRuns[0]?.currentState).toBe("first");
    expect(deliveries).toEqual([]);

    // Event 2 (green) satisfies ONLY `first`, leaving the run waiting on `second`.
    const secondIngest = await engine.ingest(makeEvent("acme.ci", { pr: 1, state: "green" }));
    expect(deliveries).toEqual(["first"]);
    expect(secondIngest.resumedRuns).toHaveLength(1);
    const midRun = await engine.getRun(runId);
    expect(midRun?.status).toBe("waiting");
    expect(midRun?.currentState).toBe("second");

    // Event 3 (green) now satisfies `second` and completes the run.
    await engine.ingest(makeEvent("acme.ci", { pr: 1, state: "green" }));
    expect(deliveries).toEqual(["first", "second"]);
    const doneRun = await engine.getRun(runId);
    expect(doneRun?.status).toBe("succeeded");
    expect(doneRun?.finishReason).toBe("both_stages");
  });
});

function makeAuthedAgentWorkflow(
  options: { readonly maxLoops?: number; readonly target?: AgentTargetIR } = {},
): WorkflowIR {
  return roundTripIR(
    defineWorkflow({
      id: "acme-authed-agent",
      on: [{ event: "manual.run", next: "work" }],

      steps: {
        work: step.agent({
          maxLoops: options.maxLoops,
          target: options.target,
          env: { REPO: "acme/widget" },
          auth: { acme: { connection: "acme-main" } },
          prompt: "work",
          on: { ok: finish.success() },
          onMaxLoopsExceeded: finish.failed("too_many_loops"),
        }),
      },
    }),
  );
}

/** An agent runner whose target can be taken offline, plus the engine wired around it. */
function createUnreachableTargetHarness(workflow: WorkflowIR = makeAuthedAgentWorkflow()) {
  const acme = createAcmeIntegration();
  const clock = createFakeClock();
  const fake = createFakeAgentRunner(() => ({ status: "running" }));
  const target = {
    online: true,
    probed: [] as (AgentTargetIR | undefined)[],
    onProbe: async (): Promise<unknown> => undefined,
  };
  const runner: AgentRunner = {
    start: (request) => fake.start(request),
    cancel: (executionId, reason) => fake.cancel(executionId, reason),
    canStart: async (probedTarget) => {
      target.probed.push(probedTarget);
      await target.onProbe();
      return target.online;
    },
  };
  const store = createMemoryWorkflowStore();
  const createEngine = () =>
    createWorkflowEngine({
      store,
      runner,
      gates: createFakeGateSink(),
      integrations: [acme.integration],
      clock,
      workflows: [workflow],
    });
  const engine = createEngine();
  const start = () => engine.start({ workflowId: workflow.id });
  return { acme, clock, fake, target, store, engine, createEngine, start };
}

describe("agent step auth and temporarily unavailable targets", () => {
  it("passes authored env as env and minted credentials only as secrets", async () => {
    const { acme, fake, start } = createUnreachableTargetHarness();

    await start();

    expect(fake.requests[0]?.env).toEqual({ REPO: "acme/widget" });
    expect(fake.requests[0]?.secrets).toEqual(acme.leases.issued[0]!.env);
  });

  it("passes empty secrets to a step without auth", async () => {
    const workflow = roundTripIR(
      defineWorkflow({
        id: "acme-no-auth",
        on: [{ event: "manual.run", next: "work" }],

        steps: { work: step.agent({ prompt: "work", on: { ok: finish.success() } }) },
      }),
    );
    const { fake, start } = createUnreachableTargetHarness(workflow);

    await start();

    expect(fake.requests[0]?.secrets).toEqual({});
  });

  it("parks without minting when the runner cannot start on the target", async () => {
    const { acme, clock, fake, target, start } = createUnreachableTargetHarness();
    target.online = false;

    const run = await start();

    expect(run.status).toBe("waiting");
    expect(run.attempts[0]?.status).toBe("waiting");
    expect(run.attempts[0]?.wait).toEqual({
      kind: "pending",
      reason: "target_unavailable",
      wakeAt: new Date(clock.now().getTime() + 60_000),
    });
    expect(acme.leases.issued).toHaveLength(0);
    expect(fake.requests).toHaveLength(0);
  });

  it("asks about the target it then starts on", async () => {
    const configured = { daemon: "daemon-a", cwd: "/repo" };
    const { fake, target, engine, start } = createUnreachableTargetHarness(
      makeAuthedAgentWorkflow({ target: configured }),
    );
    target.online = false;
    const parked = await start();

    target.online = true;
    await engine.advance(parked.id);

    expect(target.probed).toEqual([configured, configured]);
    expect(fake.requests[0]?.target).toEqual(configured);
  });

  it("leaves a run to its host when it parks again without a timer during a tick", async () => {
    const { clock, fake, engine, start } = createUnreachableTargetHarness();
    fake.setHandler(() => ({ status: "pending", reason: "daemon_offline", retryAfterMs: 5_000 }));
    const runIds = [(await start()).id, (await start()).id];
    let hostRetried = false;
    fake.setHandler(async ({ runId }) => {
      // The host retries the other run while the tick is still busy with the one it woke first.
      if (!hostRetried) {
        hostRetried = true;
        await engine.advance(runIds[1 - runIds.indexOf(runId)]!);
      }
      return { status: "pending", reason: "daemon_offline" };
    });

    clock.advance(5_000);
    await engine.tick();

    // One start to park each run and one retry each.
    expect(fake.requests.map((request) => request.runId).toSorted()).toEqual(
      [...runIds, ...runIds].toSorted(),
    );
  });

  it("revokes immediately on a pending start and retries without consuming a loop", async () => {
    const { acme, clock, fake, engine, start } = createUnreachableTargetHarness(
      makeAuthedAgentWorkflow({ maxLoops: 1 }),
    );
    fake.setHandler(() => ({ status: "pending", reason: "handoff_failed", retryAfterMs: 5_000 }));

    const parked = await start();

    expect(parked.status).toBe("waiting");
    expect(parked.attempts[0]?.wait).toEqual({
      kind: "pending",
      reason: "handoff_failed",
      wakeAt: new Date(clock.now().getTime() + 5_000),
    });
    expect(parked.attempts[0]?.activeLeases).toEqual([]);
    expect(acme.leases.issued).toHaveLength(1);
    expect(acme.leases.revoked).toEqual(acme.leases.issuedIds());
    expect(acme.leases.active.size).toBe(0);
    const { id, executionId } = parked.attempts[0]!;

    clock.advance(4_999);
    expect((await engine.tick()).wokenRuns).toHaveLength(0);

    clock.advance(1);
    const stillPending = (await engine.tick()).wokenRuns[0];
    expect(stillPending?.status).toBe("waiting");
    expect(acme.leases.issued).toHaveLength(2);
    expect(acme.leases.revoked).toEqual(acme.leases.issuedIds());

    fake.setHandler(() => ({ status: "running" }));
    clock.advance(5_000);
    const running = (await engine.tick()).wokenRuns[0];

    expect(running?.status).toBe("running");
    expect(running?.loopCounts).toEqual({ work: 1 });
    expect(running?.attempts.map((a) => [a.id, a.attempt, a.status])).toEqual([[id, 1, "running"]]);
    expect(fake.requests.map((r) => r.executionId)).toEqual([
      executionId,
      executionId,
      executionId,
    ]);
    const current = acme.leases.issued[2]!;
    expect(fake.requests[2]?.secrets).toEqual(current.env);
    expect([...acme.leases.active]).toEqual([current.leaseId]);

    const done = await engine.completeAgentStep({ runId: parked.id, executionId });
    expect(done.status).toBe("succeeded");
    expect(acme.leases.active.size).toBe(0);
  });

  it("revokes every minted lease when a multi-integration start is pending", async () => {
    const acme = createAcmeIntegration();
    const beta = createAcmeIntegration("beta");
    const workflow = roundTripIR(
      defineWorkflow({
        id: "two-auths",
        on: [{ event: "manual.run", next: "work" }],

        steps: {
          work: step.agent({
            auth: { acme: {}, beta: {} },
            prompt: "work",
            on: { ok: finish.success() },
          }),
        },
      }),
    );
    const engine = createWorkflowEngine({
      store: createMemoryWorkflowStore(),
      runner: createFakeAgentRunner(() => ({ status: "pending", reason: "busy" })),
      gates: createFakeGateSink(),
      integrations: [acme.integration, beta.integration],
      clock: createFakeClock(),
      workflows: [workflow],
    });

    const run = await engine.start({ workflowId: "two-auths" });

    expect(run.status).toBe("waiting");
    expect(acme.leases.issued).toHaveLength(1);
    expect(beta.leases.issued).toHaveLength(1);
    expect(acme.leases.revoked).toEqual(acme.leases.issuedIds());
    expect(beta.leases.revoked).toEqual(beta.leases.issuedIds());
    expect(acme.leases.active.size + beta.leases.active.size).toBe(0);
  });

  it("waits for the host to advance a pending run that has no retry delay", async () => {
    const { acme, clock, fake, store, engine, start } = createUnreachableTargetHarness();
    fake.setHandler(() => ({ status: "pending", reason: "daemon_offline" }));
    const parked = await start();

    clock.advance(86_400_000);
    expect((await engine.tick()).wokenRuns).toHaveLength(0);
    expect((await store.listSuspendedWaits("pending")).map((w) => w.runId)).toEqual([parked.id]);

    fake.setHandler(() => ({ status: "completed" }));
    const advanced = await engine.advance(parked.id);

    expect(advanced?.status).toBe("succeeded");
    expect(acme.leases.issued).toHaveLength(2);
    expect(acme.leases.revoked).toEqual(acme.leases.issuedIds());
  });

  it("launches once when two hosts advance the same parked run", async () => {
    const { acme, fake, target, engine, createEngine, start } = createUnreachableTargetHarness();
    target.online = false;
    const parked = await start();

    target.online = true;
    await Promise.all([engine.advance(parked.id), createEngine().advance(parked.id)]);

    expect(fake.requests).toHaveLength(1);
    expect(acme.leases.issued).toHaveLength(1);
  });

  it("cancels a parked run without leaking leases or cancelling a never-started agent", async () => {
    const { acme, fake, engine, start } = createUnreachableTargetHarness();
    fake.setHandler(() => ({ status: "pending", reason: "daemon_offline" }));
    const parked = await start();

    const cancelled = await engine.cancel(parked.id, "user_stop");

    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.attempts[0]?.status).toBe("cancelled");
    expect(acme.leases.active.size).toBe(0);
    expect(fake.cancelled).toHaveLength(0);
    expect((await engine.advance(parked.id))?.status).toBe("cancelled");
    expect(fake.requests).toHaveLength(1);
  });

  it("keeps a run cancelled when it is cancelled while its start is still pending", async () => {
    const { acme, fake, engine, start } = createUnreachableTargetHarness();
    fake.setHandler(async (request) => {
      await engine.cancel(request.runId, "user_stop");
      return { status: "pending", reason: "daemon_offline" };
    });

    const run = await start();

    expect(run.status).toBe("cancelled");
    expect(run.attempts[0]?.status).toBe("cancelled");
    expect(acme.leases.active.size).toBe(0);
  });

  it("does not launch when the run is cancelled while a retry probes the target", async () => {
    const { acme, fake, target, engine, start } = createUnreachableTargetHarness();
    target.online = false;
    const parked = await start();

    target.online = true;
    target.onProbe = () => engine.cancel(parked.id, "user_stop");
    const advanced = await engine.advance(parked.id);

    expect(advanced?.status).toBe("cancelled");
    expect(fake.requests).toHaveLength(0);
    expect(acme.leases.active.size).toBe(0);
  });

  it("retries a parked run when it is resumed from pause", async () => {
    const { acme, fake, engine, start } = createUnreachableTargetHarness();
    fake.setHandler(() => ({ status: "pending", reason: "daemon_offline" }));
    const parked = await start();
    await engine.pause(parked.id);
    expect((await engine.advance(parked.id))?.status).toBe("paused");

    fake.setHandler(() => ({ status: "running" }));
    const resumed = await engine.resume(parked.id);

    expect(resumed.status).toBe("running");
    expect(resumed.attempts).toHaveLength(1);
    expect([...acme.leases.active]).toEqual([acme.leases.issued[1]!.leaseId]);
  });
});

describe("agent launch outcomes that arrive after cancel or pause", () => {
  it.each([
    ["cancel", "cancelled"],
    ["pause", "paused"],
  ] as const)("keeps the %s when the readiness probe then rejects", async (action, status) => {
    const { target, engine, start } = createUnreachableTargetHarness();
    target.online = false;
    const parked = await start();
    target.onProbe = async () => {
      await engine[action](parked.id);
      throw new Error("transport down");
    };

    const after = await engine.advance(parked.id);

    expect(after?.status).toBe(status);
    expect(after?.attempts[0]?.status).toBe("cancelled");
  });

  it("keeps the cancellation and revokes the lease when start then rejects", async () => {
    const { acme, fake, engine, start } = createUnreachableTargetHarness();
    fake.setHandler(async (request) => {
      await engine.cancel(request.runId);
      throw new Error("transport down");
    });

    const run = await start();

    expect(run.status).toBe("cancelled");
    expect(acme.leases.active.size).toBe(0);
  });

  it.each([
    ["cancel", "cancelled", { status: "failed", error: "late" }],
    ["cancel", "cancelled", { status: "completed" }],
    ["pause", "paused", { status: "failed", error: "late" }],
    ["pause", "paused", { status: "completed" }],
  ] as const)("after %s, stays %s when a retry then returns %j", async (action, status, result) => {
    const { acme, fake, engine, start } = createUnreachableTargetHarness();
    fake.setHandler(() => ({ status: "pending", reason: "daemon_offline" }));
    const parked = await start();
    fake.setHandler(async () => {
      await engine[action](parked.id);
      return result;
    });

    const after = await engine.advance(parked.id);

    expect(after?.status).toBe(status);
    expect(after?.attempts[0]?.status).toBe("cancelled");
    expect(acme.leases.active.size).toBe(0);
  });

  it.each([
    ["cancel", "cancelled"],
    ["pause", "paused"],
  ] as const)("stops an agent that reports running after %s", async (action, status) => {
    const { acme, fake, engine, start } = createUnreachableTargetHarness();
    fake.setHandler(async (request) => {
      await engine[action](request.runId);
      return { status: "running", executionId: "late_execution" };
    });

    const run = await start();

    expect(run.status).toBe(status);
    expect(fake.cancelled).toContainEqual({ executionId: "late_execution", reason: status });
    expect(acme.leases.active.size).toBe(0);
  });

  it("leaves an agent alone when it completed before start returned", async () => {
    const { fake, engine, start } = createUnreachableTargetHarness();
    fake.setHandler(async ({ runId, executionId }) => {
      await engine.completeAgentStep({ runId, executionId });
      return { status: "running" };
    });

    const run = await start();

    expect(run.status).toBe("succeeded");
    expect(fake.cancelled).toEqual([]);
  });
});

describe("agent steps whose lease revocation fails", () => {
  /** `acme` revokes; `beta` rejects revocation until the test lets it. */
  function createFlakyRevokeHarness() {
    const leases = createLeaseRecorder();
    leases.faults.unrevocable.add("beta");
    const workflow = roundTripIR(
      defineWorkflow({
        id: "flaky-revoke",
        on: [{ event: "manual.run", next: "work" }],

        steps: {
          work: step.agent({
            auth: { beta: {}, acme: {} },
            prompt: "work",
            on: { ok: finish.success() },
          }),
        },
      }),
    );
    const clock = createFakeClock();
    const runner = createFakeAgentRunner(() => ({ status: "pending", reason: "daemon_offline" }));
    const store = createMemoryWorkflowStore();
    const integrations = ["beta", "acme"].map((id) => ({ id, auth: leases.auth(id) }));
    /** Builds a host over the same store, as after a restart. */
    const createEngine = (installed: readonly WorkflowIntegration[]) =>
      createWorkflowEngine({
        store,
        runner,
        gates: createFakeGateSink(),
        integrations: [...installed],
        clock,
        workflows: [workflow],
      });
    const engine = createEngine(integrations);
    const start = () => engine.start({ workflowId: "flaky-revoke" });
    const issuedBy = (integrationId: string) =>
      leases.issued.find((lease) => lease.integrationId === integrationId)!;
    return { leases, issuedBy, clock, runner, engine, integrations, createEngine, start };
  }

  const activeLease = ({ integrationId, leaseId }: IssuedLease) => ({ integrationId, leaseId });

  it("keeps the unrevoked lease and mints nothing until it is revoked", async () => {
    const { leases, issuedBy, clock, runner, engine, start } = createFlakyRevokeHarness();

    const parked = await start();

    const stuck = issuedBy("beta");
    expect(parked.status).toBe("waiting");
    expect(parked.attempts[0]?.activeLeases).toEqual([activeLease(stuck)]);

    const sinceParked = leases.checkpoint();
    const stillParked = await engine.advance(parked.id);

    expect(sinceParked().calls).toEqual([{ op: "revoke", leaseId: stuck.leaseId }]);
    expect(stillParked?.status).toBe("waiting");
    expect(stillParked?.attempts[0]?.wait).toEqual({
      kind: "pending",
      reason: "lease_revocation_failed",
      wakeAt: new Date(clock.now().getTime() + 60_000),
    });
    expect(stillParked?.attempts[0]?.activeLeases).toEqual([activeLease(stuck)]);
    expect(runner.requests).toHaveLength(1);

    leases.faults.unrevocable.delete("beta");
    const sinceRevocable = leases.checkpoint();
    runner.setHandler(() => ({ status: "running" }));
    clock.advance(60_000);
    const running = (await engine.tick()).wokenRuns[0];

    const { calls, issuedIds } = sinceRevocable();
    const fresh = issuedIds.toSorted();
    expect(calls[0]).toEqual({ op: "revoke", leaseId: stuck.leaseId });
    expect(calls.slice(1).map((call) => call.op)).toEqual(["mint", "mint"]);
    expect(running?.status).toBe("running");
    expect(running?.attempts[0]?.activeLeases.map((l) => l.leaseId).toSorted()).toEqual(fresh);
    expect([...leases.active].toSorted()).toEqual(fresh);
  });

  it("keeps a lease whose integration is gone until the integration returns", async () => {
    const { leases, issuedBy, runner, engine, integrations, createEngine, start } =
      createFlakyRevokeHarness();
    const parked = await start();
    const stuck = issuedBy("beta");
    const withoutBeta = createEngine(integrations.filter((item) => item.id !== "beta"));

    const sinceParked = leases.checkpoint();
    const stillParked = await withoutBeta.advance(parked.id);

    expect(sinceParked().calls).toEqual([]);
    expect(stillParked?.status).toBe("waiting");
    expect(stillParked?.attempts[0]?.activeLeases).toEqual([activeLease(stuck)]);

    leases.faults.unrevocable.delete("beta");
    runner.setHandler(() => ({ status: "running" }));
    const running = await engine.advance(parked.id);

    expect(sinceParked().calls[0]).toEqual({ op: "revoke", leaseId: stuck.leaseId });
    expect(running?.status).toBe("running");
  });

  it("keeps the unrevoked lease when a later mint fails the step", async () => {
    const { leases, start } = createFlakyRevokeHarness();
    // Whichever integration mints first keeps its lease, and the next mint fails.
    leases.faults.unrevocable.add("acme");
    leases.faults.mintLimit = 1;

    const run = await start();

    expect(run.status).toBe("failed");
    expect(leases.issued).toHaveLength(1);
    expect(run.attempts[0]?.activeLeases).toEqual(leases.issued.map(activeLease));
  });
});

describe("integration auth grantSchema", () => {
  it("fails the step before minting any lease when one grant does not match", async () => {
    const acme = createAcmeIntegration();
    const beta = createAcmeIntegration();
    const betaAuth: IntegrationAuthSlot = {
      ...beta.integration.auth!,
      grantSchema: z.object({ repo: z.string() }),
    };
    const workflow = roundTripIR(
      defineWorkflow({
        id: "bad-grant",
        on: [{ event: "manual.run", next: "work" }],

        steps: {
          work: step.agent({
            auth: { acme: {}, beta: { repo: 7 } },
            prompt: "work",
            on: { ok: finish.success() },
          }),
        },
      }),
    );
    const runner = createFakeAgentRunner();
    const engine = createWorkflowEngine({
      store: createMemoryWorkflowStore(),
      runner,
      gates: createFakeGateSink(),
      integrations: [acme.integration, { id: "beta", auth: betaAuth }],
      clock: createFakeClock(),
      workflows: [workflow],
    });

    const run = await engine.start({ workflowId: "bad-grant" });

    expect(run.status).toBe("failed");
    expect(run.finishReason).toMatch(/auth\.beta\.repo/);
    expect(acme.leases.issued).toEqual([]);
    expect(beta.leases.issued).toEqual([]);
    expect(runner.requests).toHaveLength(0);
  });
});

describe("integration auth grantSchema and mint", () => {
  it("passes mint the authored grant, not the schema's parsed copy", async () => {
    const grants: unknown[] = [];
    const workflow = roundTripIR(
      defineWorkflow({
        id: "extra-grant-field",
        on: [{ event: "manual.run", next: "work" }],

        steps: {
          work: step.agent({
            auth: { acme: { connection: "acme-main", duration: "1h" } },
            prompt: "work",
            on: { ok: finish.success() },
          }),
        },
      }),
    );
    const engine = createWorkflowEngine({
      store: createMemoryWorkflowStore(),
      runner: createFakeAgentRunner(),
      gates: createFakeGateSink(),
      integrations: [
        {
          id: "acme",
          auth: {
            grantSchema: z.object({ connection: z.string() }),
            async mint(grant) {
              grants.push(grant);
              return { leaseId: "lease_1", env: {} };
            },
            async revoke() {},
          },
        },
      ],
      clock: createFakeClock(),
      workflows: [workflow],
    });

    await engine.start({ workflowId: "extra-grant-field" });

    expect(grants).toEqual([{ connection: "acme-main", duration: "1h" }]);
  });
});

describe("cancelling a run that is already cancelled", () => {
  const authedAgent = step.agent({
    auth: { acme: {} },
    prompt: "work",
    on: { ok: finish.success() },
  });
  const approval = step.gate({
    title: "Go?",
    choices: [{ id: "go", label: "Go" }],
    on: { go: finish.success() },
  });

  /** One run per key, so a later run supersedes or queues behind the first. */
  function createSubjectHarness(
    work: typeof authedAgent | typeof approval = authedAgent,
    active: "replace" | "queue" = "replace",
  ) {
    const leases = createLeaseRecorder();
    const clock = createFakeClock();
    const store = createMemoryWorkflowStore();
    const fake = createFakeAgentRunner(() => ({ status: "running" }));
    const faults = { runnerUnreachable: false };
    /** Every stop the engine asked for, rejected ones included. */
    const stopRequests: string[] = [];
    const runner: AgentRunner = {
      start: (request) => fake.start(request),
      async cancel(executionId, reason) {
        stopRequests.push(executionId);
        if (faults.runnerUnreachable) {
          throw new Error("runner unreachable");
        }
        await fake.cancel(executionId, reason);
      },
    };
    const key = "acme/widget#1";
    const workflow = roundTripIR(
      defineWorkflow({
        id: "one-per-key",
        key,
        onConflict: { active, success: "replace" },
        on: [{ event: "manual.run", next: "work" }],
        steps: { work },
      }),
    );
    const createEngine = (workflows: readonly WorkflowIR[]) =>
      createWorkflowEngine({
        store,
        runner,
        gates: createFakeGateSink(),
        integrations: [{ id: "acme", auth: leases.auth("acme") }],
        clock,
        workflows: [...workflows],
      });
    const engine = createEngine([workflow]);
    const start = () => engine.start({ workflowId: workflow.id });
    /** A host replacing the run in the store, without going through the engine. */
    const supersede = () =>
      store.acceptRun({
        workflowId: workflow.id,
        initialState: workflow.on[0]!.next,
        key,
        inputs: {},
        onConflict: { active: "replace", success: "replace" },
        now: clock.now(),
      });
    return {
      leases,
      clock,
      store,
      fake,
      faults,
      stopRequests,
      engine,
      createEngine,
      start,
      supersede,
    };
  }

  it("revokes the leases of a superseded run, even once its workflow is gone", async () => {
    const { leases, clock, engine, createEngine, start, supersede } = createSubjectHarness();
    const run = await start();
    clock.advance(1_000);
    await supersede();
    const superseded = (await engine.getRun(run.id))!;
    expect(superseded.attempts[0]?.activeLeases).toHaveLength(1);
    clock.advance(1_000);

    const redeployed = createEngine([]);
    const cancelled = await redeployed.cancel(run.id, "cleanup");

    expect(leases.active.size).toBe(0);
    expect(cancelled.attempts[0]?.activeLeases).toEqual([]);
    expect(cancelled.completedAt).toEqual(superseded.completedAt);
    expect(cancelled.finishReason).toBe("superseded_by_new_run");

    const since = leases.checkpoint();
    expect(await redeployed.cancel(run.id, "cleanup")).toEqual(cancelled);
    expect(since().calls).toEqual([]);
  });

  it("closes the gate a superseded run left open", async () => {
    const { store, engine, start, supersede } = createSubjectHarness(approval);
    const run = await start();
    await supersede();
    expect(await store.listOpenGates({ runId: run.id })).toHaveLength(1);

    await engine.cancel(run.id);

    expect(await store.listOpenGates({ runId: run.id })).toEqual([]);
  });

  it("stops the agent still running without starting the next queued run", async () => {
    const { leases, clock, store, fake, engine, start } = createSubjectHarness(
      authedAgent,
      "queue",
    );
    const run = await start();
    const queued = await start();
    // Simulate a run that was already cancelled in storage while its agent is still running.
    const { run: stopped } = await store.finishRun({
      runId: run.id,
      status: "cancelled",
      finishReason: "host_stop",
      now: clock.now(),
    });
    // Re-queue a fresh waiting run behind it to verify repeated cancel does not promote another.
    const queued2 = await store.acceptRun({
      workflowId: run.workflowId,
      initialState: "work",
      key: "acme/widget#1",
      onConflict: { active: "queue", success: "replace" },
      inputs: {},
      now: clock.now(),
    });
    expect(queued2.action).toBe("queued");
    const queued2Id = queued2.action === "queued" ? queued2.run.id : "";
    clock.advance(1_000);

    const cancelled = await engine.cancel(run.id, "cleanup");

    expect(fake.cancelled).toEqual([
      { executionId: run.attempts[0]!.executionId, reason: "cleanup" },
    ]);
    expect(cancelled.attempts[0]?.status).toBe("cancelled");
    expect(leases.active.size).toBe(0);
    expect(cancelled.completedAt).toEqual(stopped.completedAt);
    expect(cancelled.finishReason).toBe("host_stop");
    // queued was promoted by finishRun; queued2 was NOT promoted by repeated cancel().
    expect((await engine.getRun(queued.id))?.status).toBe("running");
    expect((await engine.getRun(queued2Id))?.status).toBe("queued");
  });

  it("keeps the attempt running until the runner accepts the stop", async () => {
    const { leases, clock, store, faults, stopRequests, engine, start } = createSubjectHarness();
    const run = await start();
    const { executionId } = run.attempts[0]!;
    await store.finishRun({ runId: run.id, status: "cancelled", now: clock.now() });
    faults.runnerUnreachable = true;

    const unstopped = await engine.cancel(run.id, "cleanup");

    expect(stopRequests).toEqual([executionId]);
    expect(unstopped.attempts[0]?.status).toBe("running");
    expect(leases.active.size).toBe(0);

    faults.runnerUnreachable = false;
    const stopped = await engine.cancel(run.id, "cleanup");

    expect(stopRequests).toEqual([executionId, executionId]);
    expect(stopped.attempts[0]?.status).toBe("cancelled");
  });

  it("stays cancelled when an agent it could not stop then reports a failure", async () => {
    const { clock, store, faults, engine, start } = createSubjectHarness(authedAgent, "queue");
    const run = await start();
    const { run: cancelled } = await store.finishRun({
      runId: run.id,
      status: "cancelled",
      finishReason: "host_stop",
      now: clock.now(),
    });
    faults.runnerUnreachable = true;
    await engine.cancel(run.id);
    clock.advance(1_000);

    const after = await engine.completeAgentStep({
      runId: run.id,
      executionId: run.attempts[0]!.executionId,
      error: "boom",
    });

    expect(after.status).toBe("cancelled");
    expect(after.finishReason).toBe("host_stop");
    expect(after.completedAt).toEqual(cancelled.completedAt);
  });

  it("retries a revocation that failed during the first cancel", async () => {
    const { leases, engine, start } = createSubjectHarness();
    const run = await start();
    const held = run.attempts[0]!.activeLeases;
    leases.faults.unrevocable.add("acme");
    await engine.cancel(run.id);

    const since = leases.checkpoint();
    const stillHeld = await engine.cancel(run.id);
    expect(since().calls).toEqual([{ op: "revoke", leaseId: held[0]!.leaseId }]);
    expect(stillHeld.attempts[0]?.activeLeases).toEqual(held);

    leases.faults.unrevocable.delete("acme");
    const released = await engine.cancel(run.id);
    expect(released.attempts[0]?.activeLeases).toEqual([]);
    expect(leases.active.size).toBe(0);
  });

  it.each([
    ["succeeded", { outcome: "ok" }],
    ["failed", { error: "boom" }],
  ] as const)("leaves a %s run untouched", async (status, completion) => {
    const { leases, engine, start } = createSubjectHarness();
    leases.faults.unrevocable.add("acme");
    const run = await start();
    const ended = await engine.completeAgentStep({
      runId: run.id,
      executionId: run.attempts[0]!.executionId,
      ...completion,
    });
    expect(ended.status).toBe(status);
    const since = leases.checkpoint();

    expect(await engine.cancel(run.id)).toEqual(ended);
    expect(since().calls).toEqual([]);
  });
});
