import { describe, expect, it } from "vitest";
import { defineWorkflow, finish, step } from "../src/dsl.js";
import {
  createWorkflowEngine,
  resolveWorkflowStart,
  WorkflowStartError,
  type CompleteStepAttemptInput,
  type NormalizedIntegrationEvent,
  type WorkflowEngineOptions,
  type WorkflowRunSnapshot,
  type WorkflowStore,
} from "../src/index.js";
import type { WorkflowIR } from "../src/ir.js";
import {
  createFakeAgentRunner,
  createFakeClock,
  createFakeGateSink,
  createMemoryWorkflowStore,
} from "../src/testing.js";
import { compileWorkflowYaml } from "../src/yaml.js";

/** A host whose agents keep running until the test completes them. */
function createHost(
  workflows: readonly (string | WorkflowIR)[],
  options: {
    readonly store?: WorkflowStore;
    readonly engine?: Partial<WorkflowEngineOptions>;
  } = {},
) {
  const store = options.store ?? createMemoryWorkflowStore();
  const clock = createFakeClock();
  const runner = createFakeAgentRunner((request) => ({
    status: "running",
    executionId: request.executionId,
  }));
  const engine = createWorkflowEngine({
    store,
    runner,
    clock,
    gates: createFakeGateSink(),
    integrations: [],
    workflows: workflows.map((source) =>
      typeof source === "string" ? compileWorkflowYaml(source) : source,
    ),
    ...options.engine,
  });

  /** Reports the latest agent of `runId`. */
  const report = async (
    runId: string,
    outcome: string,
    output?: Record<string, string>,
  ): Promise<WorkflowRunSnapshot> => {
    const request = runner.requests.findLast((item) => item.runId === runId);
    if (request === undefined) {
      throw new Error(`no agent started for ${runId}`);
    }
    return engine.completeAgentStep({
      runId,
      executionId: request.executionId,
      outcome,
      output,
    });
  };

  const load = async (runId: string): Promise<WorkflowRunSnapshot> => {
    const run = await engine.getRun(runId);
    if (run === undefined) {
      throw new Error(`no run ${runId}`);
    }
    return run;
  };

  const runsOf = (workflowId: string): Promise<readonly WorkflowRunSnapshot[]> =>
    engine.listRuns({ workflowId });

  return { engine, store, clock, runner, report, load, runsOf };
}

type Host = ReturnType<typeof createHost>;

/** A store that runs `before` ahead of the first matching call of `method` made while armed. */
function interleave<Method extends keyof WorkflowStore>(store: WorkflowStore, method: Method) {
  let before: ((...args: unknown[]) => Promise<void>) | undefined;
  let matches: (...args: unknown[]) => boolean = () => true;
  const original = (store[method] as (...args: unknown[]) => Promise<unknown>).bind(store);
  const wrapped = {
    ...store,
    async [method](...args: unknown[]) {
      let hook: typeof before;
      if (matches(...args)) {
        hook = before;
        before = undefined;
      }
      await hook?.(...args);
      return original(...args);
    },
  } as WorkflowStore;
  return {
    store: wrapped,
    arm(hook: (...args: unknown[]) => Promise<void>, when: typeof matches = () => true) {
      before = hook;
      matches = when;
    },
  };
}

const review = `
id: review
inputs:
  pr: { type: string, required: true }
key: "review:\${{ inputs.pr }}"
on_conflict: { active: keep, success: keep }
on:
  - event: workflow.call
    next: work
  - event: manual.run
    on_conflict: replace
    next: work
states:
  work:
    kind: agent
    prompt: "review \${{ run.key }}"
    outcomes: [approved, rejected, draft, broken]
    on:
      approved:
        finish: success
        outcome: approved
        outputs: { pr: "\${{ inputs.pr }}" }
      rejected: { finish: success, outcome: rejected }
      draft: { finish: skipped, outcome: draft }
      broken: { finish: failed, reason: boom }
`;

const caller = `
id: caller
on: [{ event: manual.run, next: call_review }]
states:
  call_review:
    kind: workflow
    workflow: review
    inputs: { pr: "1" }
    on:
      approved:
        finish: success
        outcome: saw_approved
        outputs: { pr: "\${{ steps.call_review.outputs.pr }}" }
      draft: { finish: skipped, outcome: saw_draft }
    on_error: { finish: failed, reason: call_failed }
`;

describe("calling a workflow", () => {
  it("waits on the called run and routes its outcome and outputs", async () => {
    const host = createHost([review, caller]);
    const run = await host.engine.start({ workflowId: "caller" });
    const [target] = await host.runsOf("review");

    expect(run.status).toBe("waiting");
    expect(run.attempts[0]?.wait).toMatchObject({ kind: "workflow", targetRunId: target!.id });
    expect(host.runner.requests[0]?.prompt).toBe("review review:1");

    await host.report(target!.id, "approved");

    expect(await host.load(run.id)).toMatchObject({
      status: "succeeded",
      finishOutcome: "saw_approved",
      terminalOutputs: { pr: "1" },
    });
  });

  it("routes a skipped callee through on", async () => {
    const host = createHost([review, caller]);
    const run = await host.engine.start({ workflowId: "caller" });
    const [target] = await host.runsOf("review");

    await host.report(target!.id, "draft");

    expect(await host.load(run.id)).toMatchObject({
      status: "skipped",
      finishOutcome: "saw_draft",
    });
  });

  it.each([
    ["failed", "broken", "failed: boom"],
    ["ends with an unmapped outcome", "rejected", 'unhandled outcome "rejected"'],
  ])("routes a callee that %s through on_error", async (_case, outcome, error) => {
    const host = createHost([review, caller]);
    const run = await host.engine.start({ workflowId: "caller" });
    const [target] = await host.runsOf("review");

    await host.report(target!.id, outcome);

    const ended = await host.load(run.id);
    expect(ended).toMatchObject({ status: "failed", terminalReason: "call_failed" });
    expect(ended.attempts[0]?.error).toContain(error);
  });

  it("routes a cancelled callee through on_error", async () => {
    const host = createHost([review, caller]);
    const run = await host.engine.start({ workflowId: "caller" });
    const [target] = await host.runsOf("review");

    await host.engine.cancel(target!.id);

    expect(await host.load(run.id)).toMatchObject({
      status: "failed",
      terminalReason: "call_failed",
    });
  });

  it.each([
    ["is not registered", []],
    ["is disabled", [`enabled: false\n${review}`]],
    ["has no workflow.call trigger", [review.replace("- event: workflow.call", "- event: x.y")]],
    ["requires an input the call does not give", [review.replace("pr: {", "sha: {")]],
  ])("routes a callee that %s through on_error", async (_case, callees) => {
    const host = createHost([...callees, caller]);

    const run = await host.engine.start({ workflowId: "caller" });

    expect(run).toMatchObject({ status: "failed", terminalReason: "call_failed" });
    expect(await host.runsOf("review")).toHaveLength(0);
  });

  it("times out without cancelling the shared callee", async () => {
    const host = createHost([
      review,
      caller.replace(
        "    on_error:",
        "    timeout: 1m\n    on_timeout: { finish: skipped, outcome: gave_up }\n    on_error:",
      ),
    ]);
    const run = await host.engine.start({ workflowId: "caller" });
    const [target] = await host.runsOf("review");

    host.clock.advance(60_000);
    await host.engine.tick();

    expect(await host.load(run.id)).toMatchObject({ status: "skipped", finishOutcome: "gave_up" });
    expect((await host.load(target!.id)).status).toBe("running");
  });

  it("does not time out a later call with the expiry of an earlier one", async () => {
    const memory = createMemoryWorkflowStore();
    let afterListing: (() => Promise<unknown>) | undefined;
    const store: WorkflowStore = {
      ...memory,
      async findExpiredWaits(now) {
        const expired = await memory.findExpiredWaits(now);
        const hook = afterListing;
        afterListing = undefined;
        await hook?.();
        return expired;
      },
    };
    const twice = `
id: twice
on: [{ event: manual.run, next: first }]
states:
  first:
    kind: workflow
    workflow: review
    inputs: { pr: "1" }
    timeout: 1m
    on_timeout: { finish: failed, reason: first_timed_out }
    on: { approved: { next: second } }
  second:
    kind: workflow
    workflow: review
    inputs: { pr: "2" }
    on: { approved: success }
`;
    const host = createHost([review, twice], { store });
    const run = await host.engine.start({ workflowId: "twice" });
    const [target] = await host.runsOf("review");

    host.clock.advance(60_000);
    afterListing = () => host.report(target!.id, "approved");
    await host.engine.tick();

    expect(await host.load(run.id)).toMatchObject({ status: "waiting", currentState: "second" });
  });

  it("fails the call when the store lost how the called run ended", async () => {
    const memory = createMemoryWorkflowStore();
    const store: WorkflowStore = {
      ...memory,
      async loadRun(runId) {
        const run = await memory.loadRun(runId);
        return run && { ...run, finishOutcome: undefined };
      },
    };
    const host = createHost([review, caller.replace("      approved:", "      success:")], {
      store,
    });
    const run = await host.engine.start({ workflowId: "caller" });
    const [target] = await host.runsOf("review");

    await host.report(target!.id, "approved");

    const ended = await host.load(run.id);
    expect(ended).toMatchObject({ status: "failed", terminalReason: "call_failed" });
    expect(ended.attempts[0]?.error).toContain("finishOutcome");
  });

  it("calls again on advance after the call was never recorded", async () => {
    const hooked = interleave(createMemoryWorkflowStore(), "callWorkflow");
    hooked.arm(() => Promise.reject(new Error("database unavailable")));
    const host = createHost([review, caller], { store: hooked.store });
    await expect(host.engine.start({ workflowId: "caller" })).rejects.toThrow(
      "database unavailable",
    );
    const [stranded] = await host.runsOf("caller");

    await host.engine.advance(stranded!.id);
    const [target] = await host.runsOf("review");
    await host.report(target!.id, "approved");

    expect((await host.load(stranded!.id)).status).toBe("succeeded");
  });

  it.each([
    {
      callee: "ends with an outcome named timeout",
      end: (host: Host, targetId: string) => host.report(targetId, "timeout"),
      status: "succeeded",
      finishOutcome: "callee_said_timeout",
    },
    {
      callee: "outlives the step's timeout",
      end: async (host: Host) => {
        host.clock.advance(60_000);
        await host.engine.tick();
      },
      status: "skipped",
      finishOutcome: "gave_up",
    },
  ])("routes a callee that $callee", async ({ end, status, finishOutcome }) => {
    const host = createHost([
      review
        .replace("rejected, draft, broken]", "rejected, draft, broken, timeout]")
        .replace(
          "      broken:",
          "      timeout: { finish: success, outcome: timeout }\n      broken:",
        ),
      caller
        .replace(
          "      draft:",
          "      timeout: { finish: success, outcome: callee_said_timeout }\n      draft:",
        )
        .replace(
          "    on_error:",
          "    timeout: 1m\n    on_timeout: { finish: skipped, outcome: gave_up }\n    on_error:",
        ),
    ]);
    const run = await host.engine.start({ workflowId: "caller" });
    const [target] = await host.runsOf("review");

    await end(host, target!.id);

    expect(await host.load(run.id)).toMatchObject({ status, finishOutcome });
  });

  it("joins an active run, and reuses only a latest finished run that succeeded", async () => {
    const host = createHost([review, caller]);
    const first = await host.engine.start({ workflowId: "caller" });
    const second = await host.engine.start({ workflowId: "caller" });
    const [target] = await host.runsOf("review");
    expect(await host.runsOf("review")).toHaveLength(1);

    await host.report(target!.id, "approved");
    expect((await host.load(first.id)).status).toBe("succeeded");
    expect((await host.load(second.id)).status).toBe("succeeded");

    const reused = await host.engine.start({ workflowId: "caller" });
    expect(reused).toMatchObject({ status: "succeeded", terminalOutputs: { pr: "1" } });
    expect(await host.runsOf("review")).toHaveLength(1);

    // manual.run replaces the success, and the replacement fails.
    const forced = await host.engine.start({ workflowId: "review", inputs: { pr: "1" } });
    await host.report(forced.id, "broken");

    const after = await host.engine.start({ workflowId: "caller" });
    expect(after.status).toBe("waiting");
    expect(await host.runsOf("review")).toHaveLength(3);
  });

  it("lets the caller replace a succeeded run", async () => {
    const host = createHost([
      review,
      caller.replace("    on:\n", "    on_conflict: { success: replace }\n    on:\n"),
    ]);
    const first = await host.engine.start({ workflowId: "caller" });
    const [target] = await host.runsOf("review");
    await host.report(target!.id, "approved");
    expect((await host.load(first.id)).status).toBe("succeeded");

    await host.engine.start({ workflowId: "caller" });

    expect(await host.runsOf("review")).toHaveLength(2);
  });

  it.each(["{ active: replace }", "replace"])("refuses on_conflict: %s on a call", (rule) => {
    expect(() =>
      compileWorkflowYaml(caller.replace("    on:\n", `    on_conflict: ${rule}\n    on:\n`)),
    ).toThrow(/success/u);
  });

  it("moves waiting callers to the run that replaces their target", async () => {
    const host = createHost([review, caller]);
    const run = await host.engine.start({ workflowId: "caller" });

    const replacement = await host.engine.start({ workflowId: "review", inputs: { pr: "1" } });

    expect(await host.load(run.id)).toMatchObject({
      status: "waiting",
      attempts: [{ wait: { targetRunId: replacement.id } }],
    });
    await host.report(replacement.id, "approved");
    expect((await host.load(run.id)).status).toBe("succeeded");
  });

  it("starts the replacement when cleaning up the replaced run fails", async () => {
    const host = createHost([review, caller]);
    const run = await host.engine.start({ workflowId: "caller" });
    host.runner.cancel = () => Promise.reject(new Error("runner unreachable"));

    await expect(host.engine.start({ workflowId: "review", inputs: { pr: "1" } })).rejects.toThrow(
      "runner unreachable",
    );

    const replacement = (await host.runsOf("review"))[1]!;
    await host.report(replacement.id, "approved");
    expect((await host.load(run.id)).status).toBe("succeeded");
  });

  it("settles the caller when a replacement finishes during a failed cleanup", async () => {
    let launches = 0;
    const runner = createFakeAgentRunner((request) => {
      launches += 1;
      return launches === 1
        ? { status: "running", executionId: request.executionId }
        : { status: "completed", outcome: "approved" };
    });
    runner.cancel = () => Promise.reject(new Error("runner unreachable"));
    const replacing = review.replace(
      "on_conflict: { active: keep, success: keep }",
      "on_conflict: { active: replace }",
    );
    const host = createHost([replacing, caller], { engine: { runner } });
    await host.engine.start({ workflowId: "review", inputs: { pr: "1" } });

    await expect(host.engine.start({ workflowId: "caller" })).rejects.toThrow("runner unreachable");

    const [run] = await host.runsOf("caller");
    expect(run!.status).toBe("succeeded");
  });

  it("does not settle against a target that was replaced after it was read", async () => {
    const hooked = interleave(createMemoryWorkflowStore(), "loadRun");
    const host = createHost([review, caller], { store: hooked.store });
    const run = await host.engine.start({ workflowId: "caller" });
    const [target] = await host.runsOf("review");

    const replacements: WorkflowRunSnapshot[] = [];
    hooked.arm(
      async () => {
        replacements.push(await host.engine.start({ workflowId: "review", inputs: { pr: "1" } }));
      },
      (runId) => runId === target!.id,
    );
    await host.engine.advance(run.id);

    expect(replacements).toHaveLength(1);
    const [replacement] = replacements;
    expect(await host.load(run.id)).toMatchObject({
      status: "waiting",
      attempts: [{ status: "waiting", wait: { targetRunId: replacement!.id } }],
    });
    await host.report(replacement!.id, "approved");
    expect((await host.load(run.id)).status).toBe("succeeded");
  });

  it("settles a callee that finishes while the caller resumes", async () => {
    const hooked = interleave(createMemoryWorkflowStore(), "transitionRun");
    const host = createHost([review, caller], { store: hooked.store });
    const run = await host.engine.start({ workflowId: "caller" });
    const [target] = await host.runsOf("review");
    await host.engine.pause(run.id);

    hooked.arm(async () => {
      await host.report(target!.id, "approved");
    });
    const resumed = await host.engine.resume(run.id);

    expect(resumed.status).toBe("succeeded");
  });

  it("settles after a crash that follows the reuse of a finished run", async () => {
    const memory = createMemoryWorkflowStore();
    let callWorkflow = memory.callWorkflow;
    const store: WorkflowStore = { ...memory, callWorkflow: (input) => callWorkflow(input) };
    const host = createHost([review, caller], { store });
    await host.engine.start({ workflowId: "caller" });
    const [target] = await host.runsOf("review");
    await host.report(target!.id, "approved");

    callWorkflow = async (input) => {
      await memory.callWorkflow(input);
      throw new Error("process died");
    };
    await expect(host.engine.start({ workflowId: "caller" })).rejects.toThrow("process died");
    const stranded = (await host.runsOf("caller"))[1]!;
    expect(stranded.attempts[0]?.wait).toMatchObject({ targetRunId: target!.id });

    const recovered = await host.engine.advance(stranded.id);
    expect(recovered).toMatchObject({ status: "succeeded", finishOutcome: "saw_approved" });
  });

  it("wakes the remaining callers when one wakeup fails", async () => {
    const woken: string[] = [];
    const refusals = new Map<string, () => Promise<never>>();
    const host = createHost([review, caller], {
      engine: {
        async scheduleRunWakeup(runId) {
          await refusals.get(runId)?.();
          woken.push(runId);
        },
      },
    });
    const first = await host.engine.start({ workflowId: "caller" });
    const second = await host.engine.start({ workflowId: "caller" });
    const [target] = await host.runsOf("review");
    await host.engine.advance(target!.id);
    refusals.set(first.id, () => Promise.reject(new Error("queue unavailable")));

    await expect(host.report(target!.id, "approved")).rejects.toThrow("queue unavailable");

    expect(woken).toContain(second.id);
  });
});

const keyed = `
id: keyed
key: "job:\${{ inputs.id }}"
on_conflict: { active: queue, success: replace }
on: [{ event: manual.run, next: work }]
states:
  work: { kind: agent, prompt: work, on: { ok: success } }
`;

describe("keyed runs", () => {
  it("keeps one active run when a queued run is cancelled", async () => {
    const host = createHost([keyed]);
    const start = () => host.engine.start({ workflowId: "keyed", inputs: { id: "1" } });
    const active = await start();
    const second = await start();
    const third = await start();
    expect([second.status, third.status]).toEqual(["queued", "queued"]);

    await host.engine.cancel(second.id);
    expect((await host.load(third.id)).status).toBe("queued");

    await host.report(active.id, "ok");
    expect((await host.load(third.id)).status).toBe("running");
  });

  it.each([
    ["absent", {}],
    ["null", { pr: null }],
    ["blank", { pr: "  " }],
  ])("refuses a start whose key reads a value with an %s part", async (_case, inputs) => {
    const host = createHost([
      `
id: valued
values: { scope: "pr-\${{ inputs.pr }}" }
key: "x:\${{ values.scope }}"
on: [{ event: manual.run, next: work }]
states:
  work: { kind: agent, prompt: work, on: { ok: success } }
`,
    ]);

    await expect(host.engine.start({ workflowId: "valued", inputs })).rejects.toThrow(
      WorkflowStartError,
    );
    expect(await host.runsOf("valued")).toHaveLength(0);
  });

  const keyedBy = (expression: string): string => `
id: fallback
key: "x:\${{ ${expression} }}"
on: [{ event: manual.run, next: work }]
states:
  work: { kind: agent, prompt: work, on: { ok: success } }
`;

  it.each([
    ["inputs.pr ?? 0", {}, "x:0"],
    ["inputs.pr || inputs.issue", { issue: 7 }, "x:7"],
    ["inputs.pr ?? inputs.issue", { pr: 7 }, "x:7"],
  ])("keys a start by what %s evaluates to", async (expression, inputs, key) => {
    const host = createHost([keyedBy(expression)]);

    const run = await host.engine.start({ workflowId: "fallback", inputs });

    expect(run.key).toBe(key);
  });

  it("uses the run id as run.key when the workflow has no key", async () => {
    const host = createHost([
      `
id: unkeyed
on: [{ event: manual.run, next: work }]
states:
  work: { kind: agent, prompt: "\${{ run.key }}", on: { ok: success } }
`,
    ]);

    const run = await host.engine.start({ workflowId: "unkeyed" });

    expect(run.key).toBeUndefined();
    expect(host.runner.requests[0]?.prompt).toBe(run.id);
  });

  it.each([
    ["the workflow", "on_conflict: { active: queue, success: keep }", ""],
    ["a trigger override", "on_conflict: { success: keep }", "on_conflict: { active: queue }, "],
  ])("refuses active: queue with success: keep from %s", (_case, workflowRule, triggerRule) => {
    expect(() =>
      compileWorkflowYaml(`
id: bad
key: k
${workflowRule}
on: [{ event: manual.run, ${triggerRule}next: work }]
states:
  work: { kind: agent, prompt: work, on: { ok: success } }
`),
    ).toThrow(/queue/u);
  });
});

function event(type: string, payload: NormalizedIntegrationEvent["payload"]) {
  return { id: "evt", type, payload, occurredAt: new Date("2026-01-01T00:00:00Z") };
}

const mapped = `
id: mapped
inputs:
  pr: { type: number, required: true }
key: "pr:\${{ inputs.pr }}"
on:
  - event: acme.synced
    inputs: { pr: "\${{ event.number }}" }
    on_conflict: replace
    next: work
  - event: manual.run
    next: work
states:
  work: { kind: agent, prompt: "\${{ inputs.pr }}", on: { ok: success } }
`;

describe("starting a run", () => {
  it("resolves state, inputs, key and conflict policy in one place", () => {
    const workflow = compileWorkflowYaml(mapped);

    expect(
      resolveWorkflowStart(workflow, {
        trigger: workflow.on[0]!,
        event: event("acme.synced", { number: 7 }),
      }),
    ).toEqual({
      workflowId: "mapped",
      initialState: "work",
      inputs: { pr: 7 },
      key: "pr:7",
      onConflict: { active: "replace", success: "replace" },
    });
  });

  it("refuses a required input an event does not carry, and still starts the other workflows", async () => {
    const other = `
id: other
on: [{ event: acme.synced, next: work }]
states:
  work: { kind: agent, prompt: work, on: { ok: success } }
`;
    const host = createHost([mapped, other]);

    await expect(host.engine.ingest(event("acme.synced", {}))).rejects.toThrow(WorkflowStartError);

    expect(await host.runsOf("mapped")).toHaveLength(0);
    expect(await host.runsOf("other")).toHaveLength(1);
  });

  it("does not let default: null satisfy a required input", async () => {
    const host = createHost([
      mapped.replace("required: true }", "required: true, default: null }"),
    ]);

    await expect(host.engine.start({ workflowId: "mapped" })).rejects.toThrow(/"pr"/u);
  });

  it("applies the default of an input named constructor", async () => {
    const host = createHost([
      `
id: proto
inputs: { constructor: { type: string, default: fallback } }
on: [{ event: manual.run, next: work }]
states:
  work: { kind: agent, prompt: "\${{ inputs.constructor }}", on: { ok: success } }
`,
    ]);

    await host.engine.start({ workflowId: "proto" });

    expect(host.runner.requests[0]?.prompt).toBe("fallback");
  });

  it.each(["connection: main", "filters: { a: b }"])(
    "refuses a workflow.call trigger with %s",
    (condition) => {
      expect(() =>
        compileWorkflowYaml(
          review.replace("- event: workflow.call", `- event: workflow.call\n    ${condition}`),
        ),
      ).toThrow(/workflow\.call/u);
    },
  );

  it("refuses a workflow that calls itself", () => {
    expect(() =>
      compileWorkflowYaml(caller.replace("workflow: review", "workflow: caller")),
    ).toThrow(/calls itself/u);
  });

  it("compiles keys and calls the same from TypeScript and YAML", () => {
    const yaml = compileWorkflowYaml(`
id: same
key: k
on_conflict: { success: keep }
on:
  - event: acme.synced
    inputs: { pr: "\${{ event.number }}" }
    on_conflict: replace
    next: call
states:
  call:
    kind: workflow
    workflow: review
    inputs: { pr: "1" }
    on_conflict: { success: replace }
    on: { approved: success }
`);
    const typed = defineWorkflow({
      id: "same",
      key: "k",
      onConflict: { success: "keep" },
      on: [
        {
          event: "acme.synced",
          inputs: { pr: "${{ event.number }}" },
          onConflict: "replace",
          next: "call",
        },
      ],
      steps: {
        call: step.workflow({
          workflow: "review",
          inputs: { pr: "1" },
          onConflict: { success: "replace" },
        }),
      },
      transitions: { call: { approved: finish.success() } },
    });

    expect(typed).toEqual(yaml);
  });
});

describe("pause during a step's settlement", () => {
  const twoSteps = `
id: two
on: [{ event: manual.run, next: first }]
states:
  first: { kind: agent, prompt: first, on: { ok: { next: second } } }
  second: { kind: agent, prompt: second, on: { ok: success } }
`;

  it("stays paused instead of moving on, and moves on when resumed", async () => {
    const hooked = interleave(createMemoryWorkflowStore(), "transitionRun");
    const host = createHost([twoSteps], { store: hooked.store });
    const run = await host.engine.start({ workflowId: "two" });

    hooked.arm(async () => {
      await host.engine.pause(run.id);
    });
    await host.report(run.id, "ok");

    expect((await host.load(run.id)).status).toBe("paused");
    expect(host.runner.requests).toHaveLength(1);

    await host.engine.resume(run.id);
    expect(host.runner.requests.map((request) => request.stepId)).toEqual(["first", "second"]);
  });

  it("stays paused instead of finishing, and finishes when resumed", async () => {
    const hooked = interleave(createMemoryWorkflowStore(), "finishRun");
    const host = createHost([keyed], { store: hooked.store });
    const run = await host.engine.start({ workflowId: "keyed", inputs: { id: "1" } });

    hooked.arm(async () => {
      await host.engine.pause(run.id);
    });
    await host.report(run.id, "ok");

    expect((await host.load(run.id)).status).toBe("paused");
    expect((await host.engine.resume(run.id)).status).toBe("succeeded");
    expect(host.runner.requests).toHaveLength(1);
  });

  it("follows a completed branch on resume without counting another loop", async () => {
    const hooked = interleave(createMemoryWorkflowStore(), "transitionRun");
    const host = createHost(
      [
        `
id: gated
on: [{ event: manual.run, next: prepare }]
states:
  prepare: { kind: agent, prompt: prepare, on: { ok: { next: check } } }
  check:
    kind: branch
    max_loops: 1
    on_max_loops_exceeded: { finish: failed, reason: looped }
    cases: [{ if: "true", next: work }]
    else: success
  work: { kind: agent, prompt: work, on: { ok: success } }
`,
      ],
      { store: hooked.store },
    );
    const run = await host.engine.start({ workflowId: "gated" });

    // The first transition enters the branch; the second leaves it.
    const pause = async (): Promise<void> => {
      await host.engine.pause(run.id);
    };
    hooked.arm(async () => hooked.arm(pause));
    await host.report(run.id, "ok");
    expect((await host.load(run.id)).currentState).toBe("check");

    await host.engine.resume(run.id);

    expect(await host.load(run.id)).toMatchObject({ status: "running", currentState: "work" });
  });

  it("does not retry a permanent failure that landed during a pause", async () => {
    const hooked = interleave(createMemoryWorkflowStore(), "finishRun");
    const host = createHost(
      [
        `
id: denied
on: [{ event: manual.run, next: work }]
states:
  work: { kind: agent, prompt: work, retry: { max: 2 }, on: { ok: success } }
`,
      ],
      { store: hooked.store },
    );
    const run = await host.engine.start({ workflowId: "denied" });

    hooked.arm(async () => {
      await host.engine.pause(run.id);
    });
    await host.engine.completeAgentStep({
      runId: run.id,
      executionId: host.runner.requests[0]!.executionId,
      error: "permission denied",
      retryable: false,
    });
    expect((await host.load(run.id)).status).toBe("paused");

    const resumed = await host.engine.resume(run.id);

    expect(resumed).toMatchObject({ status: "failed", terminalReason: "permission denied" });
    expect(host.runner.requests).toHaveLength(1);
  });

  const flaky = `
id: flaky
on: [{ event: manual.run, next: work }]
states:
  work:
    kind: agent
    prompt: work
    retry: { max: 1, backoff: 10m }
    max_loops: 1
    on_max_loops_exceeded: { finish: failed, reason: looped }
    on: { ok: success }
`;

  /** Fails the first agent of a new `flaky` run. */
  const failOnce = async (host: Host, runId: string): Promise<void> => {
    await host.engine.completeAgentStep({
      runId,
      executionId: host.runner.requests[0]!.executionId,
      error: "rate limited",
    });
  };

  /** A store that runs the armed hook just before a failure is recorded. */
  const beforeFailureWrite = () => {
    const hooked = interleave(createMemoryWorkflowStore(), "completeStepAttempt");
    const isFailure = (input: unknown) => (input as CompleteStepAttemptInput).status === "failed";
    return { store: hooked.store, arm: (hook: () => Promise<void>) => hooked.arm(hook, isFailure) };
  };

  /** A store that runs the armed hook right after the failure is recorded. */
  const afterFailureWrite = () => {
    const memory = createMemoryWorkflowStore();
    let armed: (() => Promise<void>) | undefined;
    const store: WorkflowStore = {
      ...memory,
      async completeStepAttempt(input) {
        const run = await memory.completeStepAttempt(input);
        const hook = armed;
        armed = undefined;
        await hook?.();
        return run;
      },
    };
    return {
      store,
      arm: (hook: () => Promise<void>) => {
        armed = hook;
      },
    };
  };

  const retryBackedOff = async (host: Host, runId: string): Promise<void> => {
    expect(await host.load(runId)).toMatchObject({ status: "waiting" });
    expect(host.runner.requests).toHaveLength(1);

    host.clock.advance(10 * 60_000);
    await host.engine.tick();
    await host.report(runId, "ok");

    expect((await host.load(runId)).status).toBe("succeeded");
  };

  it("keeps the retry of a failure that a pause follows", async () => {
    const hooked = afterFailureWrite();
    const host = createHost([flaky], { store: hooked.store });
    const run = await host.engine.start({ workflowId: "flaky" });
    hooked.arm(async () => {
      await host.engine.pause(run.id);
    });
    await failOnce(host, run.id);

    await host.engine.resume(run.id);

    expect((await host.load(run.id)).attempts).toHaveLength(2);
    await retryBackedOff(host, run.id);
  });

  const twice = `
id: twice
on: [{ event: manual.run, next: work }]
states:
  work: { kind: agent, prompt: work, retry: { max: 2, backoff: 10m }, on: { ok: success } }
`;

  const fail = (host: Host, runId: string, index: number, retryable?: boolean) =>
    host.engine.completeAgentStep({
      runId,
      executionId: host.runner.requests[index]!.executionId,
      error: "rate limited",
      retryable,
    });

  const statuses = async (host: Host, runId: string) =>
    (await host.load(runId)).attempts.map((attempt) => attempt.status);

  it("drops a failure whose attempt a pause cancelled first", async () => {
    const hooked = beforeFailureWrite();
    const host = createHost([twice], { store: hooked.store });
    const run = await host.engine.start({ workflowId: "twice" });
    hooked.arm(async () => {
      await host.engine.pause(run.id);
    });

    await fail(host, run.id, 0);
    expect(await statuses(host, run.id)).toEqual(["cancelled"]);

    await host.engine.resume(run.id);
    expect(await statuses(host, run.id)).toEqual(["cancelled", "running"]);
    expect(host.runner.requests).toHaveLength(2);
  });

  it.each([undefined, false])(
    "leaves the rerun alone when a pause and resume land before a failure (retryable: %s)",
    async (retryable) => {
      const hooked = beforeFailureWrite();
      const host = createHost([twice], { store: hooked.store });
      const run = await host.engine.start({ workflowId: "twice" });
      hooked.arm(async () => {
        await host.engine.pause(run.id);
        await host.engine.resume(run.id);
      });

      await fail(host, run.id, 0, retryable);

      expect((await host.load(run.id)).status).toBe("running");
      expect(await statuses(host, run.id)).toEqual(["cancelled", "running"]);
    },
  );

  it("parks the retry of a run that was paused with the attempt still running", async () => {
    const hooked = beforeFailureWrite();
    const host = createHost([flaky], { store: hooked.store });
    const run = await host.engine.start({ workflowId: "flaky" });
    // A pause that read the run before this attempt started does not cancel it.
    hooked.arm(async () => {
      await hooked.store.transitionRun({
        runId: run.id,
        expectedStatus: ["running"],
        status: "paused",
        pausedFromStatus: "running",
        now: host.clock.now(),
      });
    });

    await failOnce(host, run.id);
    expect((await host.load(run.id)).status).toBe("paused");
    expect(await statuses(host, run.id)).toEqual(["failed", "waiting"]);

    await host.engine.resume(run.id);
    await retryBackedOff(host, run.id);
  });

  it("adds no retry for a failure that arrives again after the next attempt failed", async () => {
    const hooked = beforeFailureWrite();
    const host = createHost([twice], { store: hooked.store });
    const run = await host.engine.start({ workflowId: "twice" });
    hooked.arm(async () => {
      await fail(host, run.id, 0);
      host.clock.advance(10 * 60_000);
      await host.engine.tick();
      await fail(host, run.id, 1);
    });

    await fail(host, run.id, 0);

    expect(await statuses(host, run.id)).toEqual(["failed", "failed", "waiting"]);
    const parked = (await host.load(run.id)).attempts[2]!;
    expect(parked.wait).toMatchObject({ reason: "step_retry_backoff" });
    expect((parked.wait as { wakeAt: Date }).wakeAt.getTime()).toBeGreaterThan(
      host.clock.now().getTime(),
    );
  });

  it("does not end the run on a failure that arrives again during the retry", async () => {
    const hooked = beforeFailureWrite();
    const host = createHost([twice], { store: hooked.store });
    const run = await host.engine.start({ workflowId: "twice" });
    hooked.arm(async () => {
      await fail(host, run.id, 0);
      host.clock.advance(10 * 60_000);
      await host.engine.tick();
    });

    await fail(host, run.id, 0, false);

    expect((await host.load(run.id)).status).toBe("running");
    expect(await statuses(host, run.id)).toEqual(["failed", "running"]);
  });

  it("takes the route a branch chose, even one that reads its own status", async () => {
    const hooked = interleave(createMemoryWorkflowStore(), "transitionRun");
    const host = createHost(
      [
        `
id: self
on: [{ event: manual.run, next: prepare }]
states:
  prepare: { kind: agent, prompt: prepare, on: { ok: { next: check } } }
  check:
    kind: branch
    cases: [{ if: "steps.check.status == 'running'", next: work }]
    else: success
  work: { kind: agent, prompt: work, on: { ok: success } }
`,
      ],
      { store: hooked.store },
    );
    const run = await host.engine.start({ workflowId: "self" });
    const pause = async (): Promise<void> => {
      await host.engine.pause(run.id);
    };
    hooked.arm(async () => hooked.arm(pause));
    await host.report(run.id, "ok");

    await host.engine.resume(run.id);

    expect(await host.load(run.id)).toMatchObject({ status: "running", currentState: "work" });
  });

  it("runs a retry that a resume finds while the run is still being advanced", async () => {
    const memory = createMemoryWorkflowStore();
    let host!: Host;
    // The pause read the run before its agent started, so it cancels nothing. The resume lands
    // while the call that started the run is still advancing it.
    const store: WorkflowStore = {
      ...memory,
      async completeStepAttempt(input) {
        await memory.transitionRun({
          runId: input.runId,
          expectedStatus: ["running"],
          status: "paused",
          pausedFromStatus: "running",
          now: input.now,
        });
        const written = await memory.completeStepAttempt(input);
        await host.engine.resume(input.runId);
        return written;
      },
    };
    let launches = 0;
    const runner = createFakeAgentRunner((request) => {
      launches += 1;
      return launches === 1
        ? { status: "failed", error: "rate limited" }
        : { status: "running", executionId: request.executionId };
    });
    host = createHost(
      [
        `
id: eager
on: [{ event: manual.run, next: work }]
states:
  work: { kind: agent, prompt: work, retry: { max: 1, backoff: 0s }, on: { ok: success } }
`,
      ],
      { store, engine: { runner } },
    );

    await host.engine.start({ workflowId: "eager" });

    expect(launches).toBe(2);
  });

  it("does not repeat a step when routing it fails while a wake is pending", async () => {
    const memory = createMemoryWorkflowStore();
    let host!: Host;
    let overlapped = false;
    const store: WorkflowStore = {
      ...memory,
      async transitionRun(input) {
        if (!overlapped) {
          overlapped = true;
          await host.engine.advance(input.runId);
        }
        throw new Error("store unavailable");
      },
    };
    let launches = 0;
    const runner = createFakeAgentRunner(() => {
      launches += 1;
      return { status: "completed", outcome: "ok" };
    });
    host = createHost(
      [
        `
id: once
on: [{ event: manual.run, next: publish }]
states:
  publish: { kind: agent, prompt: publish, on: { ok: { next: confirm } } }
  confirm: { kind: agent, prompt: confirm, on: { ok: success } }
`,
      ],
      { store, engine: { runner } },
    );

    await expect(host.engine.start({ workflowId: "once" })).rejects.toThrow("store unavailable");

    expect(launches).toBe(1);
  });

  it("stays paused instead of settling a call, and settles when resumed", async () => {
    const hooked = interleave(createMemoryWorkflowStore(), "settleWorkflowCall");
    const host = createHost([review, caller], { store: hooked.store });
    const run = await host.engine.start({ workflowId: "caller" });
    const [target] = await host.runsOf("review");

    hooked.arm(async () => {
      await host.engine.pause(run.id);
    });
    await host.report(target!.id, "approved");

    expect((await host.load(run.id)).status).toBe("paused");
    expect((await host.engine.resume(run.id)).status).toBe("succeeded");
  });
});

describe("removed in 0.7.0", () => {
  const base = `
id: old
on: [{ event: manual.run, next: work }]
states:
  work: { kind: agent, prompt: work, on: { ok: success } }
`;

  it.each([
    ["subject", `${base}subject: { key: k }\n`],
    ["publish", `${base}publish: { key: k, payload: {} }\n`],
    ["signal", `${base}on_conflict: { active: signal }\n`],
    ["subject", base.replace("prompt: work", 'prompt: "${{ subject.key }}"')],
    ["wait_workflow", base.replace("kind: agent, prompt: work", "kind: wait_workflow")],
    ["wait.workflow", base.replace("kind: agent, prompt: work", "kind: wait.workflow")],
  ])("refuses %s", (name, source) => {
    expect(() => compileWorkflowYaml(source)).toThrow(name);
  });

  it.each([
    ["workflow", review.replace("on_conflict: { active: keep, success: keep }", "on_conflict:")],
    ["trigger", review.replace("on_conflict: replace", "on_conflict:")],
    ["call step", caller.replace("    on_error:", "    on_conflict:\n    on_error:")],
  ])("refuses an empty on_conflict on a %s instead of using the default", (_place, source) => {
    expect(() => compileWorkflowYaml(source)).toThrow("on_conflict");
  });
});
