import { describe, expect, it } from "vitest";
import { defineWorkflow, finish, step } from "../src/dsl.js";
import {
  createWorkflowEngine,
  resolveWorkflowStart,
  WorkflowStartError,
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

/** A store that runs `before` ahead of the first call of `method` made while armed. */
function interleave<Method extends keyof WorkflowStore>(store: WorkflowStore, method: Method) {
  let before: ((...args: unknown[]) => Promise<void>) | undefined;
  const original = (store[method] as (...args: unknown[]) => Promise<unknown>).bind(store);
  const wrapped = {
    ...store,
    async [method](...args: unknown[]) {
      const hook = before;
      before = undefined;
      await hook?.(...args);
      return original(...args);
    },
  } as WorkflowStore;
  return {
    store: wrapped,
    arm(hook: (...args: unknown[]) => Promise<void>) {
      before = hook;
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

  it("maps a callee outcome named timeout apart from the step's own timeout", () => {
    expect(() =>
      compileWorkflowYaml(
        caller
          .replace("draft: {", "timeout: {")
          .replace("    on_error:", "    timeout: 1m\n    on_error:"),
      ),
    ).not.toThrow();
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

  it("does not settle against a target that was replaced after it was read", async () => {
    const hooked = interleave(createMemoryWorkflowStore(), "loadRun");
    const host = createHost([review, caller], { store: hooked.store });
    const run = await host.engine.start({ workflowId: "caller" });
    const [target] = await host.runsOf("review");

    let replacement: WorkflowRunSnapshot | undefined;
    const replaceWhenTargetIsRead = async (runId: unknown): Promise<void> => {
      if (runId !== target!.id) {
        hooked.arm(replaceWhenTargetIsRead);
        return;
      }
      replacement = await host.engine.start({ workflowId: "review", inputs: { pr: "1" } });
    };
    hooked.arm(replaceWhenTargetIsRead);
    await host.engine.advance(run.id);

    expect(replacement).toBeDefined();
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
    let crash = false;
    const store: WorkflowStore = {
      ...memory,
      async callWorkflow(input) {
        const result = await memory.callWorkflow(input);
        if (crash) {
          throw new Error("process died");
        }
        return result;
      },
    };
    const host = createHost([review, caller], { store });
    await host.engine.start({ workflowId: "caller" });
    const [target] = await host.runsOf("review");
    await host.report(target!.id, "approved");

    crash = true;
    await expect(host.engine.start({ workflowId: "caller" })).rejects.toThrow("process died");
    const stranded = (await host.runsOf("caller"))[1]!;
    expect(stranded.attempts[0]?.wait).toMatchObject({ targetRunId: target!.id });

    const recovered = await host.engine.advance(stranded.id);
    expect(recovered).toMatchObject({ status: "succeeded", finishOutcome: "saw_approved" });
  });

  it("wakes the remaining callers when one wakeup fails", async () => {
    const woken: string[] = [];
    let refused: string | undefined;
    const host = createHost([review, caller], {
      engine: {
        async scheduleRunWakeup(runId) {
          if (runId === refused) {
            throw new Error("queue unavailable");
          }
          woken.push(runId);
        },
      },
    });
    const first = await host.engine.start({ workflowId: "caller" });
    const second = await host.engine.start({ workflowId: "caller" });
    const [target] = await host.runsOf("review");
    await host.engine.advance(target!.id);
    refused = first.id;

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
});
