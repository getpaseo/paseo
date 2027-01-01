import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineWorkflow, finish, ref, step } from "../src/dsl.js";
import {
  createWorkflowEngine,
  evaluateWorkflowKey,
  WorkflowInputError,
  WorkflowKeyError,
  validateWorkflowIR,
  WorkflowValidationError,
  type NormalizedIntegrationEvent,
  type WorkflowIntegration,
  type WorkflowIR,
} from "../src/index.js";
import {
  createFakeAgentRunner,
  createFakeClock,
  createFakeGateSink,
  createMemoryWorkflowStore,
} from "../src/testing.js";
import { compileWorkflowYaml, WorkflowYamlError } from "../src/yaml.js";

function roundTripIR(ir: WorkflowIR): WorkflowIR {
  return JSON.parse(JSON.stringify(ir)) as WorkflowIR;
}

function makeEvent(
  type: string,
  payload: Record<string, unknown>,
  options: { readonly connection?: string; readonly id?: string; readonly prompt?: string } = {},
): NormalizedIntegrationEvent {
  return {
    id: options.id ?? `evt_${Math.random().toString(36).slice(2)}`,
    type,
    connection: options.connection,
    payload: payload as NormalizedIntegrationEvent["payload"],
    prompt: options.prompt,
    occurredAt: new Date("2027-01-01T00:00:00.000Z"),
  };
}

describe("kind: branch", () => {
  it("compiles YAML and DSL identically, supports finish targets in cases and else, and evaluates first matching case", async () => {
    const yamlIR = compileWorkflowYaml(`
id: triage-branch
on:
  - event: manual.run
    next: triage
states:
  triage:
    kind: agent
    prompt: triage
    output:
      schema:
        type: object
        properties:
          priority:
            type: string
          draft:
            type: boolean
        required: [priority, draft]
        additionalProperties: false
    on:
      ok: decide
  decide:
    kind: branch
    cases:
      - if: "steps.triage.outputs.draft == true"
        finish: skipped
        outcome: draft_pr
        reason: "PR is still a draft"
        outputs:
          priority: "\${{ steps.triage.outputs.priority }}"
      - if: "steps.triage.outputs.priority == 'p0'"
        next: urgent
      - if: "steps.triage.outputs.priority == 'p3'"
        finish: success
    else: normal
  urgent:
    kind: agent
    prompt: urgent
    on:
      ok:
        finish: success
        outcome: handled_urgent
  normal:
    kind: agent
    prompt: normal
    on:
      ok: success
`);

    const dslIR = defineWorkflow({
      id: "triage-branch",
      on: [{ event: "manual.run", next: "triage" }],
      steps: {
        triage: step.agent({
          prompt: "triage",
          output: z.object({ priority: z.string(), draft: z.boolean() }),
          on: { ok: "decide" },
        }),
        decide: step.branch({
          cases: [
            {
              if: "steps.triage.outputs.draft == true",
              finish: "skipped",
              outcome: "draft_pr",
              reason: "PR is still a draft",
              outputs: { priority: ref("steps.triage.outputs.priority") },
            },
            {
              if: "steps.triage.outputs.priority == 'p0'",
              next: "urgent",
            },
            {
              if: "steps.triage.outputs.priority == 'p3'",
              finish: "success",
            },
          ],
          else: "normal",
        }),
        urgent: step.agent({
          prompt: "urgent",
          on: { ok: finish.success({ outcome: "handled_urgent" }) },
        }),
        normal: step.agent({
          prompt: "normal",
          on: { ok: "success" },
        }),
      },
    });

    expect(JSON.stringify(dslIR)).toBe(JSON.stringify(yamlIR));

    const runner = createFakeAgentRunner();
    const engine = createWorkflowEngine({
      store: createMemoryWorkflowStore(),
      runner,
      gates: createFakeGateSink(),
      integrations: [],
      clock: createFakeClock(),
      workflows: [roundTripIR(yamlIR)],
    });

    // Case 1: draft -> finish: skipped with outcome + outputs
    runner.setHandler((req) =>
      req.stepId === "triage"
        ? { status: "completed", outcome: "ok", output: { priority: "p0", draft: true } }
        : { status: "completed", outcome: "ok" },
    );
    const rDraft = await engine.start({ workflowId: "triage-branch" });
    expect(rDraft.status).toBe("skipped");
    expect(rDraft.finishOutcome).toBe("draft_pr");
    expect(rDraft.finishReason).toBe("PR is still a draft");
    expect(rDraft.finishOutputs).toEqual({ priority: "p0" });

    // Case 2: p0 non-draft -> urgent
    runner.setHandler((req) =>
      req.stepId === "triage"
        ? { status: "completed", outcome: "ok", output: { priority: "p0", draft: false } }
        : { status: "completed", outcome: "ok" },
    );
    const rUrgent = await engine.start({ workflowId: "triage-branch" });
    expect(rUrgent.status).toBe("succeeded");
    expect(rUrgent.finishOutcome).toBe("handled_urgent");

    // Case 3: p3 -> finish: success (default outcome "success")
    runner.setHandler((req) =>
      req.stepId === "triage"
        ? { status: "completed", outcome: "ok", output: { priority: "p3", draft: false } }
        : { status: "completed", outcome: "ok" },
    );
    const rP3 = await engine.start({ workflowId: "triage-branch" });
    expect(rP3.status).toBe("succeeded");
    expect(rP3.finishOutcome).toBe("success");

    // Case 4: else -> normal
    runner.setHandler((req) =>
      req.stepId === "triage"
        ? { status: "completed", outcome: "ok", output: { priority: "p2", draft: false } }
        : { status: "completed", outcome: "ok" },
    );
    const rElse = await engine.start({ workflowId: "triage-branch" });
    expect(rElse.status).toBe("succeeded");
    expect(rElse.attempts.map((a) => a.stepId)).toEqual(["triage", "decide", "normal"]);
  });

  it("fails validation on output property typos in branch cases and other expressions (E10)", () => {
    expect(() =>
      compileWorkflowYaml(`
id: typo-branch
on: [{ event: manual.run, next: triage }]
states:
  triage:
    kind: agent
    prompt: triage
    output:
      schema:
        type: object
        properties:
          priority:
            type: string
        required: [priority]
    on: { ok: decide }
  decide:
    kind: branch
    cases:
      - if: "steps.triage.outputs.priorty == 'p0'"
        next: done_step
    else: done_step
  done_step:
    kind: agent
    prompt: done
    on: { ok: success }
`),
    ).toThrow(WorkflowValidationError);

    // Also validates integration step output schemas when integrations are passed
    const acme: WorkflowIntegration = {
      id: "acme",
      steps: {
        inspect: {
          inputSchema: z.object({}),
          outputSchema: z.object({ head_sha: z.string() }),
          outcomes: ["ok"],
          async execute() {
            return { status: "completed", outcome: "ok", output: { head_sha: "abc" } };
          },
        },
      },
    };
    const ir = defineWorkflow({
      id: "integration-output-typo",
      on: [{ event: "manual.run", next: "inspect" }],
      steps: {
        inspect: step.integration("acme.inspect", { on: { ok: "decide" } }),
        decide: step.branch({
          cases: [{ if: "steps.inspect.outputs.head_sah == 'abc'", finish: "success" }],
          else: "failed",
        }),
      },
    });
    expect(() => validateWorkflowIR(ir, { integrations: [acme] })).toThrow(WorkflowValidationError);
  });

  it("enforces max_loops + on_max_loops_exceeded on branch and rejects concurrency/pace/retry/timeout", async () => {
    expect(() =>
      compileWorkflowYaml(`
id: bad-branch-limits
on: [{ event: manual.run, next: b }]
states:
  b:
    kind: branch
    concurrency: 1
    cases: [{ if: "true", finish: success }]
    else: failed
`),
    ).toThrow(WorkflowYamlError);

    expect(() =>
      compileWorkflowYaml(`
id: bad-branch-retry
on: [{ event: manual.run, next: b }]
states:
  b:
    kind: branch
    retry: { max: 1 }
    cases: [{ if: "true", finish: success }]
    else: failed
`),
    ).toThrow(WorkflowYamlError);

    expect(() =>
      compileWorkflowYaml(`
id: bad-branch-timeout
on: [{ event: manual.run, next: b }]
states:
  b:
    kind: branch
    timeout: 1m
    cases: [{ if: "true", finish: success }]
    else: failed
`),
    ).toThrow(WorkflowYamlError);

    // Guarded loop through branch
    const loopIR = defineWorkflow({
      id: "branch-loop",
      on: [{ event: "manual.run", next: "b" }],
      steps: {
        b: step.branch({
          maxLoops: 2,
          onMaxLoopsExceeded: finish.skipped({ outcome: "loop_done" }),
          cases: [{ if: "true", next: "b" }],
          else: "failed",
        }),
      },
    });
    const engine = createWorkflowEngine({
      store: createMemoryWorkflowStore(),
      runner: createFakeAgentRunner(),
      gates: createFakeGateSink(),
      integrations: [],
      clock: createFakeClock(),
      workflows: [roundTripIR(loopIR)],
    });
    const run = await engine.start({ workflowId: "branch-loop" });
    expect(run.status).toBe("skipped");
    expect(run.finishOutcome).toBe("loop_done");
    expect(run.loopCounts["b"]).toBe(2);
  });
});

describe("finish targets, literal outcomes, and reserved step names", () => {
  it("rejects expression syntax in finish outcome, outputs/outcome on finish: failed, finish: cancelled, and reserved step names", () => {
    expect(() =>
      compileWorkflowYaml(`
id: bad-outcome-expr
on: [{ event: manual.run, next: work }]
states:
  work:
    kind: agent
    prompt: hi
    on:
      ok:
        finish: success
        outcome: "\${{ steps.work.outcome }}"
`),
    ).toThrow(WorkflowYamlError);

    expect(() =>
      compileWorkflowYaml(`
id: bad-failed-outcome
on: [{ event: manual.run, next: work }]
states:
  work:
    kind: agent
    prompt: hi
    on:
      ok:
        finish: failed
        outcome: oops
`),
    ).toThrow(WorkflowYamlError);

    expect(() =>
      compileWorkflowYaml(`
id: bad-failed-outputs
on: [{ event: manual.run, next: work }]
states:
  work:
    kind: agent
    prompt: hi
    on:
      ok:
        finish: failed
        outputs: { a: 1 }
`),
    ).toThrow(WorkflowYamlError);

    expect(() =>
      compileWorkflowYaml(`
id: bad-finish-cancelled
on: [{ event: manual.run, next: work }]
states:
  work:
    kind: agent
    prompt: hi
    on:
      ok:
        finish: cancelled
`),
    ).toThrow(WorkflowYamlError);

    for (const reserved of ["success", "failed", "skipped"]) {
      expect(() =>
        compileWorkflowYaml(`
id: reserved-${reserved}
on: [{ event: manual.run, next: ${reserved} }]
states:
  ${reserved}:
    kind: agent
    prompt: hi
    on: { ok: success }
`),
      ).toThrow(WorkflowValidationError);
    }
  });
});

describe("top-level key, strict key evaluator, on_conflict, and on: inputs mapping", () => {
  it("exports strict evaluateWorkflowKey refusing null, empty, and whitespace-only template expressions", () => {
    const wf = compileWorkflowYaml(`
id: key-test
key: "org/repo#\${{ inputs.pr_number }}@\${{ inputs.head_sha }}"
on: [{ event: manual.run, next: work }]
states:
  work:
    kind: agent
    prompt: "\${{ run.key }}"
    on: { ok: success }
`);
    const makeCtx = (inputs: Record<string, string | number | null>) => ({
      event: null,
      prompt: "",
      inputs,
      run: { key: null },
      steps: {},
      gate: { choice: null, note: null, actor: null },
      values: {},
      executionId: null,
    });

    expect(evaluateWorkflowKey(wf.key!, makeCtx({ pr_number: 42, head_sha: "abc123" }))).toBe(
      "org/repo#42@abc123",
    );
    expect(() => evaluateWorkflowKey(wf.key!, makeCtx({ pr_number: 42, head_sha: null }))).toThrow(
      WorkflowKeyError,
    );
    expect(() => evaluateWorkflowKey(wf.key!, makeCtx({ pr_number: 42, head_sha: "" }))).toThrow(
      WorkflowKeyError,
    );
    expect(() => evaluateWorkflowKey(wf.key!, makeCtx({ pr_number: 42, head_sha: "   " }))).toThrow(
      WorkflowKeyError,
    );
    expect(() => evaluateWorkflowKey(wf.key!, makeCtx({ pr_number: 42 }))).toThrow(
      WorkflowKeyError,
    );
  });

  it("refuses workflow start when key template has missing/empty value and exposes run.key when valid", async () => {
    const wf = compileWorkflowYaml(`
id: keyed-wf
inputs:
  pr: { type: number }
  sha: { type: string }
key: "acme/repo#\${{ inputs.pr }}@\${{ inputs.sha }}"
on: [{ event: manual.run, next: work }]
states:
  work:
    kind: agent
    prompt: "Key is \${{ run.key }}"
    on: { ok: success }
`);
    const runner = createFakeAgentRunner();
    const engine = createWorkflowEngine({
      store: createMemoryWorkflowStore(),
      runner,
      gates: createFakeGateSink(),
      integrations: [],
      clock: createFakeClock(),
      workflows: [roundTripIR(wf)],
    });

    await expect(engine.start({ workflowId: "keyed-wf", inputs: { pr: 7 } })).rejects.toThrow(
      WorkflowKeyError,
    );

    const run = await engine.start({
      workflowId: "keyed-wf",
      inputs: { pr: 7, sha: "deadbeef" },
    });
    expect(run.status).toBe("succeeded");
    expect(run.key).toBe("acme/repo#7@deadbeef");
    expect(runner.requests[0]?.prompt).toBe("Key is acme/repo#7@deadbeef");
  });

  it("maps on: trigger inputs and enforces required: true uniformly across events, manual.run, and workflow.call (E11)", async () => {
    const callee = compileWorkflowYaml(`
id: pr-review
inputs:
  pr_number:
    type: number
    required: true
  head_sha:
    type: string
    required: true
key: "acme/widget#\${{ inputs.pr_number }}@\${{ inputs.head_sha }}"
on:
  - event: acme.pr_synced
    inputs:
      pr_number: "\${{ event.pull_request.number }}"
      head_sha: "\${{ event.pull_request.head.sha }}"
    next: review
  - event: manual.run
    next: review
  - event: workflow.call
    next: review
states:
  review:
    kind: agent
    prompt: "Review #\${{ inputs.pr_number }}@\${{ inputs.head_sha }}"
    on:
      ok:
        finish: success
        outcome: approved
`);

    const runner = createFakeAgentRunner();
    const engine = createWorkflowEngine({
      store: createMemoryWorkflowStore(),
      runner,
      gates: createFakeGateSink(),
      integrations: [],
      clock: createFakeClock(),
      workflows: [roundTripIR(callee)],
    });

    // Event trigger maps inputs cleanly
    const ingested = await engine.ingest(
      makeEvent("acme.pr_synced", { pull_request: { number: 12, head: { sha: "sha12" } } }),
    );
    expect(ingested.matchedRuns).toHaveLength(1);
    expect(ingested.matchedRuns[0]?.status).toBe("succeeded");
    expect(ingested.matchedRuns[0]?.key).toBe("acme/widget#12@sha12");
    expect(runner.requests[0]?.prompt).toBe("Review #12@sha12");

    // Event trigger missing required input fails cleanly
    await expect(
      engine.ingest(makeEvent("acme.pr_synced", { pull_request: { number: 13, head: {} } })),
    ).rejects.toThrow(WorkflowInputError);

    // Manual run missing required input fails cleanly
    await expect(
      engine.start({ workflowId: "pr-review", inputs: { pr_number: 13 } }),
    ).rejects.toThrow(WorkflowInputError);
  });

  it("rejects active: queue + success: keep at top level and across per-trigger overrides", () => {
    expect(() =>
      compileWorkflowYaml(`
id: bad-conflict-pair
key: "k"
on_conflict:
  active: queue
  success: keep
on: [{ event: manual.run, next: work }]
states:
  work: { kind: agent, prompt: hi, on: { ok: success } }
`),
    ).toThrow(WorkflowValidationError);

    expect(() =>
      compileWorkflowYaml(`
id: bad-trigger-override
key: "k"
on_conflict:
  active: keep
  success: keep
on:
  - event: manual.run
    on_conflict:
      active: queue
    next: work
states:
  work: { kind: agent, prompt: hi, on: { ok: success } }
`),
    ).toThrow(WorkflowValidationError);
  });
});

describe("kind: workflow, conflict semantics, and atomic WorkflowStore invariants", () => {
  it("joins active runs (active: keep), reuses only latest succeeded run (success: keep, E9), and lets caller override success only (E4)", async () => {
    // Reject caller overriding active on kind: workflow
    expect(() =>
      compileWorkflowYaml(`
id: illegal-active-override
on: [{ event: manual.run, next: call_it }]
states:
  call_it:
    kind: workflow
    workflow: callee
    on_conflict:
      active: replace
    on: { approved: success }
`),
    ).toThrow(WorkflowYamlError);

    expect(() =>
      compileWorkflowYaml(`
id: illegal-shorthand-replace
on: [{ event: manual.run, next: call_it }]
states:
  call_it:
    kind: workflow
    workflow: callee
    on_conflict: replace
    on: { approved: success }
`),
    ).toThrow(WorkflowYamlError);

    const reviewWF = compileWorkflowYaml(`
id: review-wf
inputs:
  pr: { type: number, required: true }
  sha: { type: string, required: true }
key: "acme#\${{ inputs.pr }}@\${{ inputs.sha }}"
on_conflict:
  active: keep
  success: keep
on:
  - event: workflow.call
    next: do_review
  - event: manual.run
    on_conflict: replace
    next: do_review
states:
  do_review:
    kind: agent
    prompt: "review \${{ run.key }}"
    outcomes: [approved, changes_requested, draft]
    output:
      schema:
        type: object
        properties:
          score: { type: number }
        required: [score]
    on:
      approved:
        finish: success
        outcome: approved
        outputs:
          score: "\${{ steps.do_review.outputs.score }}"
      changes_requested:
        finish: success
        outcome: changes_requested
        outputs:
          score: "\${{ steps.do_review.outputs.score }}"
      draft:
        finish: skipped
        outcome: draft
`);

    const callerWF = compileWorkflowYaml(`
id: caller-wf
inputs:
  pr: { type: number, required: true }
  sha: { type: string, required: true }
  force: { type: boolean, default: false }
on: [{ event: manual.run, next: route_force }]
states:
  route_force:
    kind: branch
    cases:
      - if: "inputs.force == true"
        next: forced_call
    else: normal_call
  normal_call:
    kind: workflow
    workflow: review-wf
    inputs:
      pr: "\${{ inputs.pr }}"
      sha: "\${{ inputs.sha }}"
    on:
      approved:
        finish: success
        outcome: got_approved
        outputs:
          score: "\${{ steps.normal_call.outputs.score }}"
      changes_requested:
        finish: success
        outcome: got_changes
      draft:
        finish: skipped
        outcome: got_draft
    on_error:
      finish: failed
      reason: call_failed
  forced_call:
    kind: workflow
    workflow: review-wf
    inputs:
      pr: "\${{ inputs.pr }}"
      sha: "\${{ inputs.sha }}"
    on_conflict:
      success: replace
    on:
      approved:
        finish: success
        outcome: got_approved_forced
      changes_requested:
        finish: success
        outcome: got_changes_forced
      draft:
        finish: skipped
        outcome: got_draft_forced
    on_error:
      finish: failed
      reason: forced_failed
`);

    const clock = createFakeClock();
    const store = createMemoryWorkflowStore();
    const pendingAgents: { runId: string; executionId: string }[] = [];
    const runner = createFakeAgentRunner((req) => {
      pendingAgents.push({ runId: req.runId, executionId: req.executionId });
      return { status: "running", executionId: req.executionId };
    });

    const engine = createWorkflowEngine({
      store,
      runner,
      gates: createFakeGateSink(),
      integrations: [],
      clock,
      workflows: [roundTripIR(reviewWF), roundTripIR(callerWF)],
    });

    // 1. Two callers start concurrently -> both join the SAME active review run
    const c1 = await engine.start({ workflowId: "caller-wf", inputs: { pr: 1, sha: "s1" } });
    const c2 = await engine.start({ workflowId: "caller-wf", inputs: { pr: 1, sha: "s1" } });
    expect(c1.status).toBe("waiting");
    expect(c2.status).toBe("waiting");
    expect(pendingAgents).toHaveLength(1);

    // Finish review as approved -> both callers wake and succeed with score
    clock.advance(1_000);
    await engine.completeAgentStep({
      runId: pendingAgents[0]!.runId,
      executionId: pendingAgents[0]!.executionId,
      outcome: "approved",
      output: { score: 5 },
    });
    expect((await engine.getRun(c1.id))?.finishOutcome).toBe("got_approved");
    expect((await engine.getRun(c1.id))?.finishOutputs).toEqual({ score: 5 });
    expect((await engine.getRun(c2.id))?.finishOutcome).toBe("got_approved");

    // 2. Third caller with success: keep reuses the succeeded run immediately (no new agent!)
    const c3 = await engine.start({ workflowId: "caller-wf", inputs: { pr: 1, sha: "s1" } });
    expect(c3.status).toBe("succeeded");
    expect(c3.finishOutcome).toBe("got_approved");
    expect(c3.finishOutputs).toEqual({ score: 5 });
    expect(pendingAgents).toHaveLength(1);

    // 3. E9: Force a fresh review (success: replace) and make it FAIL.
    //    Then a subsequent success: keep caller MUST NOT reuse the older approval!
    clock.advance(1_000);
    const cForce = await engine.start({
      workflowId: "caller-wf",
      inputs: { pr: 1, sha: "s1", force: true },
    });
    expect(cForce.status).toBe("waiting");
    expect(pendingAgents).toHaveLength(2);

    clock.advance(1_000);
    await engine.completeAgentStep({
      runId: pendingAgents[1]!.runId,
      executionId: pendingAgents[1]!.executionId,
      error: "reviewer crashed",
    });
    expect((await engine.getRun(cForce.id))?.status).toBe("failed");
    expect((await engine.getRun(cForce.id))?.finishReason).toBe("forced_failed");

    // Now a normal (success: keep) caller arrives -> latest finished run was FAILED -> starts fresh review!
    clock.advance(1_000);
    const cAfterFail = await engine.start({
      workflowId: "caller-wf",
      inputs: { pr: 1, sha: "s1" },
    });
    expect(cAfterFail.status).toBe("waiting");
    expect(pendingAgents).toHaveLength(3);

    // 4. Finish review as skipped (draft) -> caller routes `draft` normally, AND future run does NOT reuse skipped!
    clock.advance(1_000);
    await engine.completeAgentStep({
      runId: pendingAgents[2]!.runId,
      executionId: pendingAgents[2]!.executionId,
      outcome: "draft",
      output: { score: 0 },
    });
    expect((await engine.getRun(cAfterFail.id))?.status).toBe("skipped");
    expect((await engine.getRun(cAfterFail.id))?.finishOutcome).toBe("got_draft");

    clock.advance(1_000);
    const cAfterSkip = await engine.start({
      workflowId: "caller-wf",
      inputs: { pr: 1, sha: "s1" },
    });
    expect(cAfterSkip.status).toBe("waiting");
    expect(pendingAgents).toHaveLength(4);
  });

  it("moves waiting callers to the new run atomically on replace without waking them early", async () => {
    const callee = compileWorkflowYaml(`
id: replaceable-callee
inputs:
  id: { type: string, required: true }
key: "k:\${{ inputs.id }}"
on_conflict:
  active: keep
  success: keep
on:
  - event: workflow.call
    next: work
  - event: manual.run
    on_conflict: replace
    next: work
states:
  work:
    kind: agent
    prompt: work
    outcomes: [done_v1, done_v2]
    on:
      done_v1: { finish: success, outcome: v1 }
      done_v2: { finish: success, outcome: v2 }
`);
    const caller = compileWorkflowYaml(`
id: waiting-caller
on: [{ event: manual.run, next: call_it }]
states:
  call_it:
    kind: workflow
    workflow: replaceable-callee
    inputs: { id: "1" }
    on:
      v1: { finish: success, outcome: saw_v1 }
      v2: { finish: success, outcome: saw_v2 }
    on_error: { finish: failed, reason: saw_error }
`);

    const clock = createFakeClock();
    const pending: { runId: string; executionId: string }[] = [];
    const runner = createFakeAgentRunner((req) => {
      pending.push({ runId: req.runId, executionId: req.executionId });
      return { status: "running", executionId: req.executionId };
    });
    const engine = createWorkflowEngine({
      store: createMemoryWorkflowStore(),
      runner,
      gates: createFakeGateSink(),
      integrations: [],
      clock,
      workflows: [roundTripIR(callee), roundTripIR(caller)],
    });

    const callerRun = await engine.start({ workflowId: "waiting-caller" });
    expect(callerRun.status).toBe("waiting");
    expect(pending).toHaveLength(1);
    const firstCalleeId = pending[0]!.runId;

    // Trigger manual replace on callee -> old callee cancelled, caller stays waiting on new callee!
    const replacement = await engine.start({
      workflowId: "replaceable-callee",
      inputs: { id: "1" },
    });
    expect(replacement.id).not.toBe(firstCalleeId);
    expect((await engine.getRun(firstCalleeId))?.status).toBe("cancelled");
    expect(runner.cancelled.map((c) => c.executionId)).toContain(pending[0]!.executionId);

    const callerMid = await engine.getRun(callerRun.id);
    expect(callerMid?.status).toBe("waiting");
    expect(callerMid?.attempts[0]?.wait).toMatchObject({
      kind: "workflow",
      targetRunId: replacement.id,
    });

    // Complete replacement callee -> caller wakes with v2!
    await engine.completeAgentStep({
      runId: replacement.id,
      executionId: pending[1]!.executionId,
      outcome: "done_v2",
    });
    const callerDone = await engine.getRun(callerRun.id);
    expect(callerDone?.status).toBe("succeeded");
    expect(callerDone?.finishOutcome).toBe("saw_v2");
  });

  it("routes all broken kind: workflow cases to on_error (E2, E6) and preserves prior outputs with steps.<id>.status/.error (E12)", async () => {
    const disabledTarget = compileWorkflowYaml(`
id: disabled-callee
enabled: false
on: [{ event: workflow.call, next: work }]
states:
  work: { kind: agent, prompt: hi, on: { ok: success } }
`);

    const strictTarget = compileWorkflowYaml(`
id: strict-callee
inputs:
  must_have: { type: string, required: true }
key: "strict:\${{ inputs.must_have }}"
on: [{ event: workflow.call, next: work }]
states:
  work:
    kind: agent
    prompt: hi
    outcomes: [good, surprise]
    on:
      good:
        finish: success
        outcome: good
        outputs:
          kept_val: "from_good"
      surprise:
        finish: success
        outcome: unmapped_surprise
`);

    const caller = compileWorkflowYaml(`
id: resilient-caller
inputs:
  target_mode: { type: string, required: true }
on:
  - event: manual.run
    next: pick
states:
  pick:
    kind: branch
    cases:
      - if: "inputs.target_mode == 'missing'"
        next: call_missing
      - if: "inputs.target_mode == 'disabled'"
        next: call_disabled
      - if: "inputs.target_mode == 'missing_input'"
        next: call_missing_input
      - if: "inputs.target_mode == 'bad_key'"
        next: call_bad_key
      - if: "inputs.target_mode == 'loop_e12'"
        next: call_loop
    else: failed
  call_missing:
    kind: workflow
    workflow: does-not-exist
    on: { good: success }
    on_error:
      finish: success
      outcome: caught_error
      outputs:
        status: "\${{ steps.call_missing.status }}"
        error: "\${{ steps.call_missing.error }}"
  call_disabled:
    kind: workflow
    workflow: disabled-callee
    on: { good: success }
    on_error:
      finish: success
      outcome: caught_error
      outputs:
        status: "\${{ steps.call_disabled.status }}"
        error: "\${{ steps.call_disabled.error }}"
  call_missing_input:
    kind: workflow
    workflow: strict-callee
    inputs: {}
    on: { good: success }
    on_error:
      finish: success
      outcome: caught_error
      outputs:
        status: "\${{ steps.call_missing_input.status }}"
        error: "\${{ steps.call_missing_input.error }}"
  call_bad_key:
    kind: workflow
    workflow: strict-callee
    inputs: { must_have: "   " }
    on: { good: success }
    on_error:
      finish: success
      outcome: caught_error
      outputs:
        status: "\${{ steps.call_bad_key.status }}"
        error: "\${{ steps.call_bad_key.error }}"
  call_loop:
    kind: workflow
    workflow: strict-callee
    max_loops: 3
    inputs: { must_have: "ok" }
    on:
      good: call_loop
    on_max_loops_exceeded: failed
    on_error:
      finish: success
      outcome: caught_after_good
      outputs:
        prev_outcome: "\${{ steps.call_loop.outcome }}"
        prev_val: "\${{ steps.call_loop.outputs.kept_val }}"
        last_status: "\${{ steps.call_loop.status }}"
        last_error: "\${{ steps.call_loop.error }}"
`);

    let callNum = 0;
    const runner = createFakeAgentRunner(() => {
      callNum += 1;
      if (callNum === 1) {
        return { status: "completed", outcome: "good" };
      }
      return { status: "completed", outcome: "surprise" };
    });

    const engine = createWorkflowEngine({
      store: createMemoryWorkflowStore(),
      runner,
      gates: createFakeGateSink(),
      integrations: [],
      clock: createFakeClock(),
      workflows: [roundTripIR(disabledTarget), roundTripIR(strictTarget), roundTripIR(caller)],
    });

    for (const mode of ["missing", "disabled", "missing_input", "bad_key"]) {
      const r = await engine.start({
        workflowId: "resilient-caller",
        inputs: { target_mode: mode },
      });
      expect(r.status).toBe("succeeded");
      expect(r.finishOutcome).toBe("caught_error");
      expect(r.finishOutputs?.["status"]).toBe("failed");
      expect(typeof r.finishOutputs?.["error"]).toBe("string");
    }

    // E2 + E12: first call returns `good` (kept_val: "from_good"), second call returns unmapped `unmapped_surprise`
    // -> routes to on_error, preserving prior outcome/outputs while exposing status="failed" & error!
    const rLoop = await engine.start({
      workflowId: "resilient-caller",
      inputs: { target_mode: "loop_e12" },
    });
    expect(rLoop.status).toBe("succeeded");
    expect(rLoop.finishOutcome).toBe("caught_after_good");
    expect(rLoop.finishOutputs).toMatchObject({
      prev_outcome: "good",
      prev_val: "from_good",
      last_status: "failed",
    });
    expect(String(rLoop.finishOutputs?.["last_error"])).toContain("unmapped_surprise");
  });

  it("does NOT promote a queued run when cancelling another queued run while an active run holds the key (E8)", async () => {
    const queuedWF = compileWorkflowYaml(`
id: queued-deploy
key: "prod"
on_conflict:
  active: queue
  success: replace
on: [{ event: manual.run, next: deploy }]
states:
  deploy:
    kind: agent
    prompt: deploy
    on: { ok: success }
`);

    const pending: { runId: string; executionId: string }[] = [];
    const runner = createFakeAgentRunner((req) => {
      pending.push({ runId: req.runId, executionId: req.executionId });
      return { status: "running", executionId: req.executionId };
    });
    const engine = createWorkflowEngine({
      store: createMemoryWorkflowStore(),
      runner,
      gates: createFakeGateSink(),
      integrations: [],
      clock: createFakeClock(),
      workflows: [roundTripIR(queuedWF)],
    });

    const r1 = await engine.start({ workflowId: "queued-deploy" });
    const r2 = await engine.start({ workflowId: "queued-deploy" });
    const r3 = await engine.start({ workflowId: "queued-deploy" });
    expect(r1.status).toBe("running");
    expect(r2.status).toBe("queued");
    expect(r3.status).toBe("queued");

    // Cancel queued R2 while R1 is still running -> R3 MUST remain queued!
    const r2Cancelled = await engine.cancel(r2.id, "no_longer_needed");
    expect(r2Cancelled.status).toBe("cancelled");
    expect((await engine.getRun(r1.id))?.status).toBe("running");
    expect((await engine.getRun(r3.id))?.status).toBe("queued");
    expect(pending).toHaveLength(1);

    // Finish R1 -> NOW R3 is promoted to running!
    await engine.completeAgentStep({
      runId: r1.id,
      executionId: pending[0]!.executionId,
      outcome: "ok",
    });
    expect((await engine.getRun(r1.id))?.status).toBe("succeeded");
    expect((await engine.getRun(r3.id))?.status).toBe("running");
    expect(pending).toHaveLength(2);
  });

  it("recovers and settles a waiting caller via advance() after a lost wakeup (E1)", async () => {
    const callee = compileWorkflowYaml(`
id: callee-e1
on: [{ event: workflow.call, next: work }]
states:
  work:
    kind: agent
    prompt: work
    on: { ok: { finish: success, outcome: ready } }
`);
    const caller = compileWorkflowYaml(`
id: caller-e1
on: [{ event: manual.run, next: call_it }]
states:
  call_it:
    kind: workflow
    workflow: callee-e1
    on: { ready: { finish: success, outcome: done_caller } }
`);

    const clock = createFakeClock();
    const store = createMemoryWorkflowStore();
    const pending: { runId: string; executionId: string }[] = [];
    const runner = createFakeAgentRunner((req) => {
      pending.push({ runId: req.runId, executionId: req.executionId });
      return { status: "running", executionId: req.executionId };
    });
    const scheduled: string[] = [];

    const engine = createWorkflowEngine({
      store,
      runner,
      gates: createFakeGateSink(),
      integrations: [],
      clock,
      workflows: [roundTripIR(callee), roundTripIR(caller)],
      async scheduleRunWakeup(runId) {
        scheduled.push(runId);
      },
    });

    const callerRun = await engine.start({ workflowId: "caller-e1" });
    expect(callerRun.status).toBe("waiting");
    // With scheduleRunWakeup, callee was scheduled rather than run inline
    expect(scheduled).toHaveLength(1);
    const calleeId = scheduled[0]!;

    await engine.advance(calleeId);
    expect(pending).toHaveLength(1);

    // Finish callee -> schedules caller wakeup, simulate wakeup dropped then recovery calling advance(caller)
    await engine.completeAgentStep({
      runId: calleeId,
      executionId: pending[0]!.executionId,
      outcome: "ok",
    });
    expect((await engine.getRun(calleeId))?.status).toBe("succeeded");
    expect((await engine.getRun(callerRun.id))?.status).toBe("waiting");

    // Recovery calls advance(callerRun.id) -> settles atomically and finishes caller!
    const recovered = await engine.advance(callerRun.id);
    expect(recovered?.status).toBe("succeeded");
    expect(recovered?.finishOutcome).toBe("done_caller");
  });

  it("does NOT cancel a shared target run when one caller's kind: workflow step times out", async () => {
    const shared = compileWorkflowYaml(`
id: shared-callee
key: "shared:1"
on_conflict:
  active: keep
  success: keep
on: [{ event: workflow.call, next: work }]
states:
  work:
    kind: agent
    prompt: work
    on: { ok: { finish: success, outcome: ready } }
`);
    const impatient = compileWorkflowYaml(`
id: impatient-caller
on: [{ event: manual.run, next: call_it }]
states:
  call_it:
    kind: workflow
    workflow: shared-callee
    timeout: 5m
    on: { ready: success }
    on_timeout: { finish: skipped, outcome: caller_timed_out }
`);
    const patient = compileWorkflowYaml(`
id: patient-caller
on: [{ event: manual.run, next: call_it }]
states:
  call_it:
    kind: workflow
    workflow: shared-callee
    timeout: 30m
    on: { ready: { finish: success, outcome: got_ready } }
    on_timeout: failed
`);

    const clock = createFakeClock();
    const pending: { runId: string; executionId: string }[] = [];
    const runner = createFakeAgentRunner((req) => {
      pending.push({ runId: req.runId, executionId: req.executionId });
      return { status: "running", executionId: req.executionId };
    });
    const engine = createWorkflowEngine({
      store: createMemoryWorkflowStore(),
      runner,
      gates: createFakeGateSink(),
      integrations: [],
      clock,
      workflows: [roundTripIR(shared), roundTripIR(impatient), roundTripIR(patient)],
    });

    const r1 = await engine.start({ workflowId: "impatient-caller" });
    const r2 = await engine.start({ workflowId: "patient-caller" });
    expect(pending).toHaveLength(1);
    const sharedRunId = pending[0]!.runId;

    // Impatient caller times out at 5m -> shared run MUST stay running!
    clock.advance(5 * 60_000);
    await engine.tick();
    expect((await engine.getRun(r1.id))?.status).toBe("skipped");
    expect((await engine.getRun(r1.id))?.finishOutcome).toBe("caller_timed_out");
    expect((await engine.getRun(sharedRunId))?.status).toBe("running");
    expect(runner.cancelled).toHaveLength(0);

    // Shared run finishes at 10m -> patient caller succeeds!
    clock.advance(5 * 60_000);
    await engine.completeAgentStep({
      runId: sharedRunId,
      executionId: pending[0]!.executionId,
      outcome: "ok",
    });
    expect((await engine.getRun(r2.id))?.status).toBe("succeeded");
    expect((await engine.getRun(r2.id))?.finishOutcome).toBe("got_ready");
  });

  it("propagates settlement atomically across chained A -> B -> C calls and queues behind active: queue callees", async () => {
    const wfC = compileWorkflowYaml(`
id: wf-c
key: "c:1"
on_conflict:
  active: queue
  success: replace
on: [{ event: workflow.call, next: work }]
states:
  work:
    kind: agent
    prompt: c
    on:
      ok:
        finish: success
        outcome: c_ok
        outputs: { val: "from_c" }
`);
    const wfB = compileWorkflowYaml(`
id: wf-b
on: [{ event: workflow.call, next: call_c }]
states:
  call_c:
    kind: workflow
    workflow: wf-c
    on:
      c_ok:
        finish: success
        outcome: b_ok
        outputs: { val: "\${{ steps.call_c.outputs.val }}" }
`);
    const wfA = compileWorkflowYaml(`
id: wf-a
on: [{ event: manual.run, next: call_b }]
states:
  call_b:
    kind: workflow
    workflow: wf-b
    on:
      b_ok:
        finish: success
        outcome: a_ok
        outputs: { val: "\${{ steps.call_b.outputs.val }}" }
`);

    const pending: { runId: string; executionId: string }[] = [];
    const runner = createFakeAgentRunner((req) => {
      pending.push({ runId: req.runId, executionId: req.executionId });
      return { status: "running", executionId: req.executionId };
    });
    const engine = createWorkflowEngine({
      store: createMemoryWorkflowStore(),
      runner,
      gates: createFakeGateSink(),
      integrations: [],
      clock: createFakeClock(),
      workflows: [roundTripIR(wfC), roundTripIR(wfB), roundTripIR(wfA)],
    });

    // Start two A -> B -> C chains; second C queues behind first C!
    const a1 = await engine.start({ workflowId: "wf-a" });
    const a2 = await engine.start({ workflowId: "wf-a" });
    expect(a1.status).toBe("waiting");
    expect(a2.status).toBe("waiting");
    expect(pending).toHaveLength(1);

    // Finish first C -> wakes B1 -> finishes B1 -> wakes A1 AND promotes C2!
    await engine.completeAgentStep({
      runId: pending[0]!.runId,
      executionId: pending[0]!.executionId,
      outcome: "ok",
    });
    expect((await engine.getRun(a1.id))?.status).toBe("succeeded");
    expect((await engine.getRun(a1.id))?.finishOutcome).toBe("a_ok");
    expect((await engine.getRun(a1.id))?.finishOutputs).toEqual({ val: "from_c" });
    expect((await engine.getRun(a2.id))?.status).toBe("waiting");
    expect(pending).toHaveLength(2);

    // Finish second C -> wakes B2 -> finishes B2 -> wakes A2!
    await engine.completeAgentStep({
      runId: pending[1]!.runId,
      executionId: pending[1]!.executionId,
      outcome: "ok",
    });
    expect((await engine.getRun(a2.id))?.status).toBe("succeeded");
    expect((await engine.getRun(a2.id))?.finishOutcome).toBe("a_ok");
    expect((await engine.getRun(a2.id))?.finishOutputs).toEqual({ val: "from_c" });
  });

  it("routes a deleted/null target run to on_error on recovery advance() (E13)", async () => {
    const caller = compileWorkflowYaml(`
id: orphan-caller
on: [{ event: manual.run, next: call_it }]
states:
  call_it:
    kind: workflow
    workflow: gone-callee
    on: { ok: success }
    on_error:
      finish: success
      outcome: recovered_missing_target
      outputs:
        err: "\${{ steps.call_it.error }}"
`);
    const clock = createFakeClock();
    const store = createMemoryWorkflowStore();
    const engine = createWorkflowEngine({
      store,
      runner: createFakeAgentRunner(),
      gates: createFakeGateSink(),
      integrations: [],
      clock,
      workflows: [roundTripIR(caller)],
    });

    // Simulate a caller run whose workflow_waits.target_run_id became NULL after ON DELETE SET NULL
    const accepted = await store.acceptRun({
      workflowId: "orphan-caller",
      initialState: "call_it",
      inputs: {},
      now: clock.now(),
    });
    if (accepted.action !== "started") throw new Error("expected started");
    const att = await store.beginStepAttempt({
      runId: accepted.run.id,
      stepId: "call_it",
      incrementLoop: true,
      now: clock.now(),
    });
    await store.suspendStepAttempt(
      att.id,
      { kind: "workflow", workflowId: "gone-callee", targetRunId: null },
      clock.now(),
    );

    const recovered = await engine.advance(accepted.run.id);
    expect(recovered?.status).toBe("succeeded");
    expect(recovered?.finishOutcome).toBe("recovered_missing_target");
    expect(String(recovered?.finishOutputs?.["err"])).toContain("target run not found");
  });

  it("validates nested output schemas, allows open additionalProperties, and catches typos in values", () => {
    const validOpen = defineWorkflow({
      id: "open-output",
      on: [{ event: "manual.run", next: "triage" }],
      steps: {
        triage: step.agent({
          prompt: "triage",
          output: z
            .object({ known: z.string(), meta: z.object({ owner: z.string() }).nullable() })
            .passthrough(),
          on: { ok: "decide" },
        }),
        decide: step.branch({
          cases: [
            { if: "steps.triage.outputs.meta.owner == 'mo'", finish: "success" },
            { if: "steps.triage.outputs.dynamic_extra == 'yes'", finish: "success" },
          ],
          else: "failed",
        }),
      },
    });
    expect(validOpen.id).toBe("open-output");

    // Nested typo caught even on nullable object branch
    expect(() =>
      defineWorkflow({
        id: "nested-typo",
        on: [{ event: "manual.run", next: "triage" }],
        steps: {
          triage: step.agent({
            prompt: "triage",
            output: z.object({ meta: z.object({ owner: z.string() }).nullable() }),
            on: { ok: "decide" },
          }),
          decide: step.branch({
            cases: [{ if: "steps.triage.outputs.meta.ownr == 'mo'", finish: "success" }],
            else: "failed",
          }),
        },
      }),
    ).toThrow(WorkflowValidationError);

    // Reading property on non-object field caught
    expect(() =>
      defineWorkflow({
        id: "non-object-field",
        on: [{ event: "manual.run", next: "triage" }],
        steps: {
          triage: step.agent({
            prompt: "triage",
            output: z.object({ priority: z.string() }),
            on: { ok: "decide" },
          }),
          decide: step.branch({
            cases: [{ if: "steps.triage.outputs.priority.sub == 'x'", finish: "success" }],
            else: "failed",
          }),
        },
      }),
    ).toThrow(WorkflowValidationError);

    // Typo in top-level values caught
    expect(() =>
      defineWorkflow({
        id: "values-typo",
        on: [{ event: "manual.run", next: "triage" }],
        values: { p: ref("steps.triage.outputs.priorty") },
        steps: {
          triage: step.agent({
            prompt: "triage",
            output: z.object({ priority: z.string() }),
            on: { ok: "success" },
          }),
        },
      }),
    ).toThrow(WorkflowValidationError);
  });
});

describe("clean removals", () => {
  it("rejects removed YAML constructs: subject, publish, wait.workflow, when, on_skipped, terminal, active: signal", () => {
    const cases: [string, string][] = [
      [
        "subject wrapper",
        `
id: old-subject
subject:
  key: "k"
  on_conflict: ignore
on: [{ event: manual.run, next: work }]
states: { work: { kind: agent, prompt: hi, on: { ok: success } } }
`,
      ],
      [
        "publish block",
        `
id: old-publish
on: [{ event: manual.run, next: work }]
states: { work: { kind: agent, prompt: hi, on: { ok: success } } }
publish:
  key: "k"
  payload: { a: 1 }
`,
      ],
      [
        "wait.workflow step",
        `
id: old-wait
on: [{ event: manual.run, next: work }]
states:
  work:
    kind: wait.workflow
    workflow: other
    output_key: "k"
    on: { ok: success }
`,
      ],
      [
        "when guard on step",
        `
id: old-when
on: [{ event: manual.run, next: work }]
states:
  work:
    kind: agent
    when: "true"
    prompt: hi
    on: { ok: success }
`,
      ],
      [
        "on_skipped route on step",
        `
id: old-on-skipped
on: [{ event: manual.run, next: work }]
states:
  work:
    kind: agent
    prompt: hi
    on: { ok: success }
    on_skipped: success
`,
      ],
      [
        "terminal target",
        `
id: old-terminal
on: [{ event: manual.run, next: work }]
states:
  work:
    kind: agent
    prompt: hi
    on: { ok: { terminal: done } }
`,
      ],
      [
        "active: signal",
        `
id: old-signal
key: "k"
on_conflict:
  active: signal
on: [{ event: manual.run, next: work }]
states: { work: { kind: agent, prompt: hi, on: { ok: success } } }
`,
      ],
      [
        "subject.key expression",
        `
id: old-subject-expr
on: [{ event: manual.run, next: work }]
states:
  work:
    kind: agent
    prompt: "\${{ subject.key }}"
    on: { ok: success }
`,
      ],
      [
        "subject.data expression",
        `
id: old-subject-data
on: [{ event: manual.run, next: work }]
states:
  work:
    kind: agent
    prompt: "\${{ subject.data.tier }}"
    on: { ok: success }
`,
      ],
    ];

    for (const [label, yaml] of cases) {
      expect(() => compileWorkflowYaml(yaml), `expected "${label}" to be rejected`).toThrow();
    }
  });
});
