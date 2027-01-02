import { describe, expect, it } from "vitest";
import {
  resolveWorkflowStart,
  type IntegrationStepEventResult,
  type SettleStepAttemptInput,
  type WorkflowIntegration,
} from "../src/index.js";
import {
  createFakeAgentRunner,
  createFakeGateSink,
  createMemoryWorkflowStore,
} from "../src/testing.js";
import { compileWorkflowYaml } from "../src/yaml.js";
import { caller, createHost, event, interleave, review } from "./call-host.js";
import { createLeaseRecorder } from "./lease-recorder.js";

const twoSteps = `
id: two
on: [{ event: manual.run, next: first }]
states:
  first: { kind: agent, prompt: first, on: { ok: second } }
  second: { kind: agent, prompt: second, on: { ok: success } }
`;

const agentThenSleep = `
id: sleepy_next
on: [{ event: manual.run, next: first }]
states:
  first: { kind: agent, prompt: first, on: { ok: nap } }
  nap: { kind: sleep, duration: 1m, on: { done: success } }
`;

const gateToOutput = `
id: gate_out
on: [{ event: manual.run, next: ask }]
states:
  ask:
    kind: gate
    title: Decide
    timeout: 1m
    choices: [{ id: yes, label: Yes }]
    on:
      yes:
        finish: success
        outcome: approved
        outputs:
          choice: "\${{ gate.choice }}"
          actor: "\${{ gate.actor }}"
    on_timeout: { finish: failed, reason: timed_out }
`;

const gateThenWork = `
id: gate_work
on: [{ event: manual.run, next: ask }]
states:
  ask:
    kind: gate
    title: Decide
    choices: [{ id: yes, label: Yes }]
    on: { yes: work }
  work: { kind: agent, prompt: "choice=\${{ gate.choice }}", on: { ok: success } }
`;

const retrying = `
id: retrying
on: [{ event: manual.run, next: work }]
states:
  work:
    kind: agent
    prompt: work
    retry: { max: 3, backoff: 1m, strategy: fixed }
    on: { ok: success }
`;

const ciFinal = `
id: ci_final
inputs: { pr: { type: string, required: true } }
key: "pr:\${{ inputs.pr }}"
on_conflict: { active: queue, success: replace }
on:
  - event: workflow.call
    next: wait
  - event: manual.run
    next: wait
states:
  wait:
    kind: ci.wait
    on:
      passed:
        finish: success
        outcome: approved
        outputs: { pr: "\${{ inputs.pr }}" }
`;

const ciCaller = `
id: ci_caller
on: [{ event: manual.run, next: call_ci }]
states:
  call_ci:
    kind: workflow
    workflow: ci_final
    inputs: { pr: "1" }
    on:
      approved:
        finish: success
        outcome: saw_approved
        outputs: { pr: "\${{ steps.call_ci.outputs.pr }}" }
    on_error: { finish: failed, reason: call_failed }
`;

const gatedCallee = `
id: gated_callee
inputs: { pr: { type: string, required: true } }
key: "pr:\${{ inputs.pr }}"
on_conflict: { active: queue, success: replace }
on:
  - event: workflow.call
    next: ask
  - event: manual.run
    next: ask
states:
  ask:
    kind: gate
    title: Approve?
    timeout: 1m
    choices: [{ id: yes, label: Yes }]
    on: { yes: { finish: success, outcome: approved } }
    on_timeout: { finish: skipped, outcome: timed_out }
`;

const gatedCaller = `
id: gated_caller
on: [{ event: manual.run, next: call_it }]
states:
  call_it:
    kind: workflow
    workflow: gated_callee
    inputs: { pr: "1" }
    on:
      approved: { finish: success, outcome: saw_approved }
      timed_out: { finish: skipped, outcome: saw_timeout }
    on_error: { finish: failed, reason: call_failed }
`;

const looped = `
id: looped
on: [{ event: manual.run, next: work }]
states:
  work:
    kind: agent
    prompt: work
    max_loops: 1
    outcomes: [again]
    on: { again: work }
    on_max_loops_exceeded: fallback
  fallback: { kind: agent, prompt: fallback, on: { ok: success } }
  other: { kind: agent, prompt: other, on: { ok: success } }
`;

function createCi(): WorkflowIntegration {
  return {
    id: "ci",
    steps: {
      wait: {
        inputSchema: { type: "object" },
        outcomes: ["passed"],
        async execute() {
          return { status: "suspended", waitKey: "ci" };
        },
        async onEvent(incoming): Promise<IntegrationStepEventResult> {
          return incoming.type === "ci.done"
            ? { status: "completed", outcome: "passed" }
            : { status: "still_waiting" };
        },
      },
    },
  };
}

describe("start input validation with prototype property names", () => {
  it("allows omitting optional inputs named constructor or toString", () => {
    const workflow = compileWorkflowYaml(`
id: proto_inputs
inputs:
  constructor: { type: string }
  toString: { type: number }
on: [{ event: manual.run, next: work }]
states:
  work: { kind: agent, prompt: work, on: { ok: success } }
`);

    const start = resolveWorkflowStart(workflow, {
      trigger: workflow.on[0]!,
      inputs: {},
    });

    expect(start.workflowId).toBe("proto_inputs");
    expect(start.inputs).toEqual({});
  });
});

describe("atomic cancellation and execution id tracking", () => {
  it("prevents a racing completion from launching a second agent during cancel", async () => {
    const stops: string[] = [];
    const runner = createFakeAgentRunner((request) => ({
      status: "running",
      executionId: request.executionId,
    }));
    const onCancel: (() => Promise<void>)[] = [];
    const hookedRunner = {
      ...runner,
      async cancel(executionId: string, reason: string) {
        stops.push(executionId);
        await onCancel.shift()?.();
        await runner.cancel(executionId, reason);
      },
    };
    const host = createHost([twoSteps], { engine: { runner: hookedRunner } });
    const run = await host.engine.start({ workflowId: "two" });
    onCancel.push(async () => {
      await host.engine.completeAgentStep({
        runId: run.id,
        executionId: run.attempts[0]!.executionId,
        outcome: "ok",
      });
    });

    const cancelled = await host.engine.cancel(run.id, "operator_stop");

    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.attempts.some((attempt) => attempt.status === "running")).toBe(false);
    expect(runner.requests.map((request) => request.stepId)).toEqual(["first"]);
    expect(stops).toEqual([run.attempts[0]!.executionId]);
  });

  it("cancels a second agent launched just before cancelRun commits", async () => {
    const hooked = interleave(createMemoryWorkflowStore(), "cancelRun");
    const host = createHost([twoSteps], { store: hooked.store });
    const run = await host.engine.start({ workflowId: "two" });
    hooked.arm(async () => {
      await host.report(run.id, "ok");
    });

    const cancelled = await host.engine.cancel(run.id, "operator_stop");

    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.attempts.some((attempt) => attempt.status === "running")).toBe(false);
    const secondExecId = host.runner.requests[1]!.executionId;
    expect(host.runner.cancelled.map((entry) => entry.executionId)).toContain(secondExecId);
  });

  it("retries cancel against the real execution id returned by a late runner.start", async () => {
    const stops: string[] = [];
    const stopBehaviors: (() => Promise<void>)[] = [
      async () => {
        throw new Error("daemon offline");
      },
    ];
    const startHooks: (() => Promise<void>)[] = [];
    const runner = createFakeAgentRunner(async () => {
      await startHooks.shift()?.();
      return { status: "running", executionId: "real_exec_42" };
    });
    const hookedRunner = {
      ...runner,
      async cancel(executionId: string, reason: string) {
        stops.push(executionId);
        await stopBehaviors.shift()?.();
        await runner.cancel(executionId, reason);
      },
    };
    const host = createHost([twoSteps], { engine: { runner: hookedRunner } });
    let runId = "";
    startHooks.push(async () => {
      const [current] = await host.runsOf("two");
      runId = current!.id;
      await host.engine.cancel(runId, "stop_now");
    });

    await host.engine.start({ workflowId: "two" });
    await host.engine.cancel(runId, "retry_stop");

    expect(stops.at(-1)).toBe("real_exec_42");
  });

  it("reports active status from setAttemptExecutionId and persists changed ids even after cancel", async () => {
    const store = createMemoryWorkflowStore();
    const now = new Date("2026-01-01T00:00:00Z");
    const started = await store.acceptRun({
      workflowId: "two",
      initialState: "first",
      inputs: {},
      onConflict: { active: "keep", success: "replace" },
      now,
    });
    const attempt = await store.beginStepAttempt({
      runId: started.run.id,
      stepId: "first",
      now,
    });

    expect(await store.setAttemptExecutionId(attempt.id, attempt.executionId)).toEqual({
      active: true,
    });
    await store.cancelRun({ runId: started.run.id, reason: "stopped", now });

    expect(await store.setAttemptExecutionId(attempt.id, "real_exec_99")).toEqual({
      active: false,
      reason: "stopped",
    });
    const loaded = await store.loadRun(started.run.id);
    expect(loaded?.attempts[0]?.executionId).toBe("real_exec_99");
  });
});

describe("atomic step settlement without late-route stranding or null gate outputs", () => {
  it("never strands a sleep step when pause and resume interleave around agent completion", async () => {
    const hooked = interleave(createMemoryWorkflowStore(), "settleStepAttempt");
    const host = createHost([agentThenSleep], { store: hooked.store });
    const run = await host.engine.start({ workflowId: "sleepy_next" });
    hooked.armAfter(async () => {
      await host.engine.pause(run.id);
      await host.engine.resume(run.id);
    });

    await host.report(run.id, "ok");

    expect(await host.load(run.id)).toMatchObject({ status: "waiting", currentState: "nap" });
    host.clock.advance(60_000);
    await host.engine.tick();
    expect((await host.load(run.id)).status).toBe("succeeded");
  });

  it("preserves gate.choice and gate.actor when pause and resume race with resolveGate", async () => {
    const hooked = interleave(createMemoryWorkflowStore(), "settleStepAttempt");
    const host = createHost([gateToOutput], { store: hooked.store });
    const run = await host.engine.start({ workflowId: "gate_out" });
    await host.engine.pause(run.id);
    hooked.armAfter(async () => {
      await host.engine.resume(run.id);
    });

    await host.engine.resolveGate(host.gates.opened[0]!.id, {
      choice: "yes",
      actor: "mo",
    });

    expect(await host.load(run.id)).toMatchObject({
      status: "succeeded",
      finishOutcome: "approved",
      terminalOutputs: { choice: "yes", actor: "mo" },
    });
  });
});

describe("resume retry scheduling without duplicate work", () => {
  it("schedules the next retry once when a due retry fails synchronously on resume", async () => {
    const scheduled: { runId: string; at: Date }[] = [];
    const runner = createFakeAgentRunner(() => ({ status: "failed", error: "transient" }));
    const host = createHost([retrying], {
      engine: {
        runner,
        async scheduleRunWakeup(runId, at) {
          scheduled.push({ runId, at });
        },
      },
    });
    const run = await host.engine.start({ workflowId: "retrying" });
    expect(scheduled).toHaveLength(1);
    await host.engine.pause(run.id);
    host.clock.advance(60_000);
    scheduled.length = 0;

    const resumed = await host.engine.resume(run.id);

    expect(resumed.status).toBe("waiting");
    expect(scheduled).toEqual([
      { runId: run.id, at: new Date(host.clock.now().getTime() + 60_000) },
    ]);
  });

  it("starts a resumed agent once when it parks with retryAfterMs: 0", async () => {
    const responses = [
      { status: "failed", error: "transient" } as const,
      { status: "pending", reason: "busy", retryAfterMs: 0 } as const,
    ];
    const runner = createFakeAgentRunner(() => responses.shift() ?? { status: "running" });
    const host = createHost([retrying], {
      engine: { runner, scheduleRunWakeup: async () => {} },
    });
    const run = await host.engine.start({ workflowId: "retrying" });
    await host.engine.pause(run.id);
    host.clock.advance(60_000);

    const resumed = await host.engine.resume(run.id);

    expect(resumed.status).toBe("waiting");
    expect(runner.requests).toHaveLength(2);
  });
});

describe("atomic pause and workflow call recovery", () => {
  it("does not strand a resumed workflow call when pause awaits runner.cancel after a failed callWorkflow", async () => {
    const hooked = interleave(createMemoryWorkflowStore(), "callWorkflow");
    hooked.arm(async () => {
      throw new Error("db_blip");
    });
    const runner = createFakeAgentRunner((request) => ({
      status: "running",
      executionId: request.executionId,
    }));
    const onCancel: (() => Promise<void>)[] = [];
    const hookedRunner = {
      ...runner,
      async cancel(executionId: string, reason: string) {
        await onCancel.shift()?.();
        await runner.cancel(executionId, reason);
      },
    };
    const host = createHost([review, caller], {
      store: hooked.store,
      engine: { runner: hookedRunner },
    });
    await expect(host.engine.start({ workflowId: "caller" })).rejects.toThrow("db_blip");
    const [callerRun] = await host.runsOf("caller");
    onCancel.push(async () => {
      await host.engine.resume(callerRun!.id);
    });

    await host.engine.pause(callerRun!.id);

    const after = await host.load(callerRun!.id);
    expect(after.status).toBe("waiting");
    expect(after.attempts.at(-1)?.wait?.kind).toBe("workflow");
    const [target] = await host.runsOf("review");
    await host.engine.completeAgentStep({
      runId: target!.id,
      executionId: runner.requests.findLast((item) => item.runId === target!.id)!.executionId,
      outcome: "approved",
    });
    expect((await host.load(callerRun!.id)).status).toBe("succeeded");
  });
});

describe("atomic gates, pause vs expire race, and acceptRun replace", () => {
  it("cancels open gates atomically inside acceptRun(replace)", async () => {
    const gatedKeyed = `
id: gated_keyed
key: k1
on_conflict: replace
on: [{ event: manual.run, next: ask }]
states:
  ask:
    kind: gate
    title: Approve?
    choices: [{ id: yes, label: Yes }]
    on: { yes: success }
`;
    const host = createHost([gatedKeyed]);
    const first = await host.engine.start({ workflowId: "gated_keyed" });
    const gateId = host.gates.opened[0]!.id;

    const replaced = await host.store.acceptRun({
      workflowId: "gated_keyed",
      initialState: "ask",
      key: "k1",
      inputs: {},
      onConflict: { active: "replace", success: "replace" },
      now: host.clock.now(),
    });

    expect(replaced.action).toBe("replaced");
    expect(await host.store.listOpenGates({ runId: first.id })).toEqual([]);
    expect((await host.store.getGate(gateId))?.status).toBe("cancelled");
  });

  it("does not fire onGateExpired when pause lands before tick expires the gate", async () => {
    const hooked = interleave(createMemoryWorkflowStore(), "loadRun");
    const host = createHost([gateToOutput], { store: hooked.store });
    const run = await host.engine.start({ workflowId: "gate_out" });
    host.clock.advance(60_000);
    hooked.armAfter(async () => {
      await host.engine.pause(run.id);
    });

    await host.engine.tick();

    expect((await host.load(run.id)).status).toBe("paused");
    expect(host.gates.expired).toEqual([]);
    expect(await host.store.listOpenGates({ runId: run.id })).toHaveLength(1);
  });

  it("wakes waiting callers and promotes queued runs even when onGateResolved rejects", async () => {
    const baseGates = createFakeGateSink();
    const flakyGates = {
      ...baseGates,
      async onGateResolved() {
        throw new Error("slack webhook failed");
      },
    };
    const host = createHost([gatedCallee, gatedCaller], { engine: { gates: flakyGates } });
    const callerRun = await host.engine.start({ workflowId: "gated_caller" });
    const [first] = await host.runsOf("gated_callee");
    const queued = await host.engine.start({ workflowId: "gated_callee", inputs: { pr: "1" } });
    expect(queued.status).toBe("queued");

    await expect(
      host.engine.resolveGate(baseGates.opened[0]!.id, { choice: "yes" }),
    ).rejects.toThrow("slack webhook failed");

    expect((await host.load(first!.id)).status).toBe("succeeded");
    expect(await host.load(callerRun.id)).toMatchObject({
      status: "succeeded",
      finishOutcome: "saw_approved",
    });
    expect((await host.load(queued.id)).status).toBe("waiting");
  });

  it("wakes waiting callers even when onGateExpired rejects during tick", async () => {
    const baseGates = createFakeGateSink();
    const flakyGates = {
      ...baseGates,
      async onGateExpired() {
        throw new Error("notification sink down");
      },
    };
    const host = createHost([gatedCallee, gatedCaller], { engine: { gates: flakyGates } });
    const callerRun = await host.engine.start({ workflowId: "gated_caller" });
    host.clock.advance(60_000);

    await expect(host.engine.tick()).rejects.toThrow("notification sink down");

    expect(await host.load(callerRun.id)).toMatchObject({
      status: "skipped",
      finishOutcome: "saw_timeout",
    });
  });

  it("does not execute an integration action if the run is replaced while minting auth", async () => {
    const leases = createLeaseRecorder();
    const slot = leases.auth("gh");
    const duringMint: (() => Promise<void>)[] = [];
    const executedInputs: unknown[] = [];
    const gh: WorkflowIntegration = {
      id: "gh",
      auth: {
        ...slot,
        async mint(grant, ctx) {
          const lease = await slot.mint(grant, ctx);
          await duringMint.shift()?.();
          return lease;
        },
      },
      steps: {
        act: {
          inputSchema: { type: "object" },
          outcomes: ["ok"],
          async execute(input) {
            executedInputs.push(input);
            return { status: "completed", outcome: "ok" };
          },
        },
      },
    };
    const keyedIntegration = `
id: keyed_act
inputs: { tag: { type: string, required: true } }
key: shared
on_conflict: replace
on: [{ event: manual.run, next: act }]
states:
  act:
    kind: gh.act
    auth: { gh: {} }
    input: { tag: "\${{ inputs.tag }}" }
    on: { ok: success }
`;
    const host = createHost([keyedIntegration], { engine: { integrations: [gh] } });
    duringMint.push(async () => {
      await host.engine.start({ workflowId: "keyed_act", inputs: { tag: "new" } });
    });

    const first = await host.engine.start({ workflowId: "keyed_act", inputs: { tag: "old" } });

    expect(first.status).toBe("cancelled");
    expect(executedInputs).toEqual([{ tag: "new" }]);
    expect(leases.active.size).toBe(0);
  });

  it("revokes newly minted leases if the post-mint ownership read throws", async () => {
    const leases = createLeaseRecorder();
    const slot = leases.auth("gh");
    const hooked = interleave(createMemoryWorkflowStore(), "loadRun");
    const executed: unknown[] = [];
    const gh: WorkflowIntegration = {
      id: "gh",
      auth: {
        ...slot,
        async mint(grant, ctx) {
          const lease = await slot.mint(grant, ctx);
          hooked.arm(async () => {
            throw new Error("store read failed");
          });
          return lease;
        },
      },
      steps: {
        act: {
          inputSchema: { type: "object" },
          outcomes: ["ok"],
          async execute(input) {
            executed.push(input);
            return { status: "completed", outcome: "ok" };
          },
        },
      },
    };
    const wf = `
id: mint_read_fail
on: [{ event: manual.run, next: act }]
states:
  act:
    kind: gh.act
    auth: { gh: {} }
    input: {}
    on: { ok: success }
`;
    const host = createHost([wf], { store: hooked.store, engine: { integrations: [gh] } });

    const run = await host.engine.start({ workflowId: "mint_read_fail" });

    expect(run.status).toBe("failed");
    expect(executed).toEqual([]);
    expect(leases.active.size).toBe(0);
    expect(leases.revoked).toEqual(["gh_lease_1"]);
  });
});

describe("single-worker crash recovery", () => {
  it("advances to the next step without re-executing a completed step after a crash", async () => {
    const memory = createMemoryWorkflowStore();
    const crashAfterSettle = interleave(memory, "settleStepAttempt");
    const host = createHost([twoSteps], { store: crashAfterSettle.store });
    const run = await host.engine.start({ workflowId: "two" });
    crashAfterSettle.armAfter(async () => {
      throw new Error("worker crashed");
    });

    await expect(host.report(run.id, "ok")).rejects.toThrow("worker crashed");

    const restarted = createHost([twoSteps], { store: memory });
    const advanced = await restarted.engine.advance(run.id);
    expect(advanced).toMatchObject({ status: "running", currentState: "second" });
    expect(restarted.runner.requests.map((request) => request.stepId)).toEqual(["second"]);
  });

  it("opens exactly one gate on restart when a crash lands between beginStepAttempt and openGate", async () => {
    const memory = createMemoryWorkflowStore();
    const crashAfterBegin = interleave(memory, "beginStepAttempt");
    const host = createHost([gateThenWork], { store: crashAfterBegin.store });
    crashAfterBegin.armAfter(async () => {
      throw new Error("worker crashed before openGate");
    });

    await expect(host.engine.start({ workflowId: "gate_work" })).rejects.toThrow(
      "worker crashed before openGate",
    );
    const [stranded] = await memory.listRuns({ workflowId: "gate_work" });
    expect(await memory.listOpenGates({ runId: stranded!.id })).toEqual([]);

    const restarted = createHost([gateThenWork], { store: memory });
    const recovered = await restarted.engine.advance(stranded!.id);
    const openGates = await memory.listOpenGates({ runId: stranded!.id });
    expect(recovered?.status).toBe("waiting");
    expect(openGates).toHaveLength(1);
    expect(restarted.gates.opened).toHaveLength(1);
    expect(recovered?.attempts).toHaveLength(1);
  });

  it("recovers a sleep or branch step on restart when a crash lands right after beginStepAttempt", async () => {
    const branchWf = `
id: br
on: [{ event: manual.run, next: decide }]
states:
  decide:
    kind: branch
    cases: [{ if: "true", next: nap }]
    else: failed
  nap: { kind: sleep, duration: 1m, on: { done: success } }
`;
    const memory = createMemoryWorkflowStore();
    const crashAfterBegin = interleave(memory, "beginStepAttempt");
    const host = createHost([branchWf], { store: crashAfterBegin.store });
    crashAfterBegin.armAfter(async () => {
      throw new Error("worker crashed after branch admission");
    });
    await expect(host.engine.start({ workflowId: "br" })).rejects.toThrow(
      "worker crashed after branch admission",
    );
    const [run] = await memory.listRuns({ workflowId: "br" });

    // Crash again right after sleep admission, then recover to completion.
    const crashOnSleep = interleave(memory, "beginStepAttempt");
    crashOnSleep.armAfter(async () => {
      throw new Error("worker crashed after sleep admission");
    });
    const secondWorker = createHost([branchWf], { store: crashOnSleep.store });
    await expect(secondWorker.engine.advance(run!.id)).rejects.toThrow(
      "worker crashed after sleep admission",
    );

    const thirdWorker = createHost([branchWf], { store: memory });
    const waiting = await thirdWorker.engine.advance(run!.id);
    expect(waiting).toMatchObject({ status: "waiting", currentState: "nap" });
    thirdWorker.clock.advance(60_000);
    await thirdWorker.engine.tick();
    expect((await thirdWorker.load(run!.id)).status).toBe("succeeded");
  });

  it("leaves a waiting attempt if crash follows openGate before onGateOpened", async () => {
    const memory = createMemoryWorkflowStore();
    const crashAfterOpen = interleave(memory, "openGate");
    const host = createHost([gateThenWork], { store: crashAfterOpen.store });
    crashAfterOpen.armAfter(async () => {
      throw new Error("worker crashed before onGateOpened");
    });

    await expect(host.engine.start({ workflowId: "gate_work" })).rejects.toThrow(
      "worker crashed before onGateOpened",
    );

    const [run] = await memory.listRuns({ workflowId: "gate_work" });
    const openGates = await memory.listOpenGates({ runId: run!.id });
    expect(openGates).toHaveLength(1);
    expect(run?.status).toBe("waiting");
    expect(run?.attempts[0]).toMatchObject({
      status: "waiting",
      wait: { kind: "gate", gateId: openGates[0]!.id },
    });
  });

  it("never wedges a resolved gate when a worker crashes right after resolveGate commits", async () => {
    const memory = createMemoryWorkflowStore();
    const crashAfterResolve = interleave(memory, "settleStepAttempt");
    const host = createHost([gateThenWork], { store: crashAfterResolve.store });
    const run = await host.engine.start({ workflowId: "gate_work" });
    const gateId = host.gates.opened[0]!.id;
    crashAfterResolve.armAfter(async () => {
      throw new Error("worker crashed after resolveGate");
    });

    await expect(host.engine.resolveGate(gateId, { choice: "yes" })).rejects.toThrow(
      "worker crashed after resolveGate",
    );

    const restarted = createHost([gateThenWork], { store: memory });
    const advanced = await restarted.engine.advance(run.id);
    expect(advanced).toMatchObject({
      status: "running",
      currentState: "work",
      lastGate: { choice: "yes" },
    });
    expect(restarted.runner.requests[0]?.prompt).toBe("choice=yes");
  });
});

describe("pendingEnd on paused runs", () => {
  it("defers waking waiting callers and promoting queued runs until resume commits pendingEnd", async () => {
    const host = createHost([ciFinal, ciCaller], { engine: { integrations: [createCi()] } });
    const callerRun = await host.engine.start({ workflowId: "ci_caller" });
    const [first] = await host.runsOf("ci_final");
    const queued = await host.engine.start({ workflowId: "ci_final", inputs: { pr: "1" } });
    expect(queued.status).toBe("queued");
    await host.engine.pause(first!.id);

    const resumed = await host.engine.deliverEvent(event("ci.done", {}));

    expect(resumed).toEqual([]);
    expect((await host.load(first!.id)).status).toBe("paused");
    expect((await host.load(callerRun.id)).status).toBe("waiting");
    expect((await host.load(queued.id)).status).toBe("queued");

    const finished = await host.engine.resume(first!.id);

    expect(finished).toMatchObject({ status: "succeeded", finishOutcome: "approved" });
    expect(await host.load(callerRun.id)).toMatchObject({
      status: "succeeded",
      finishOutcome: "saw_approved",
      terminalOutputs: { pr: "1" },
    });
    expect((await host.load(queued.id)).status).toBe("waiting");
  });

  it("defers ending a paused run whose gate resolves to finish until resume commits pendingEnd", async () => {
    const host = createHost([gateToOutput]);
    const run = await host.engine.start({ workflowId: "gate_out" });
    await host.engine.pause(run.id);

    const afterResolve = await host.engine.resolveGate(host.gates.opened[0]!.id, {
      choice: "yes",
      actor: "mo",
    });
    expect(afterResolve.status).toBe("paused");

    const finished = await host.engine.resume(run.id);
    expect(finished).toMatchObject({
      status: "succeeded",
      finishOutcome: "approved",
      terminalOutputs: { choice: "yes", actor: "mo" },
    });
  });
});

describe("guarded bypassStep transitionState", () => {
  it("voids a stale bypassStep transition if another write already moved currentState", async () => {
    const hooked = interleave(createMemoryWorkflowStore(), "transitionState");
    const host = createHost([looped], { store: hooked.store });
    const run = await host.engine.start({ workflowId: "looped" });
    await host.engine.pause(run.id);
    // On resume, `work` already spent its single loop, so `bypassStep` calls `transitionState`.
    hooked.arm(async () => {
      await host.store.transitionState({
        runId: run.id,
        expectedStatus: ["running"],
        expectedState: "work",
        next: { kind: "continue", stateId: "other" },
        now: host.clock.now(),
      });
    });

    await host.engine.resume(run.id);

    expect(await host.load(run.id)).toMatchObject({ status: "running", currentState: "other" });
    expect(host.runner.requests.map((request) => request.stepId)).toEqual(["work"]);
  });

  it("does not consume a loop visit when pause beats beginStepAttempt", async () => {
    const hooked = interleave(createMemoryWorkflowStore(), "beginStepAttempt");
    const host = createHost([looped], { store: hooked.store });
    hooked.arm(async (input) => {
      await host.engine.pause(input.runId);
    });

    const run = await host.engine.start({ workflowId: "looped" });
    expect(run.status).toBe("paused");
    expect(run.loopCounts).toEqual({});
    expect(run.attempts).toEqual([]);

    const resumed = await host.engine.resume(run.id);
    expect(resumed).toMatchObject({ status: "running", currentState: "work" });
    expect(host.runner.requests.map((request) => request.stepId)).toEqual(["work"]);
  });
});

describe("compiler, input override, workflow update, and concurrency fairness", () => {
  it("refuses unquoted YAML dates as on_conflict policies", () => {
    expect(() =>
      compileWorkflowYaml(`
id: bad_date
on_conflict: 2026-01-01
on: [{ event: manual.run, next: work }]
states:
  work: { kind: agent, prompt: work, on: { ok: success } }
`),
    ).toThrow(/on_conflict/u);
  });

  it("skips evaluating a trigger input mapping when the caller supplies that input", () => {
    const workflow = compileWorkflowYaml(`
id: override_cycle
values:
  a: "\${{ values.b }}"
  b: "\${{ values.a }}"
inputs:
  pr: { type: string, required: true }
on:
  - event: manual.run
    inputs:
      pr: "\${{ values.a }}"
    next: work
states:
  work: { kind: agent, prompt: work, on: { ok: success } }
`);

    const start = resolveWorkflowStart(workflow, {
      trigger: workflow.on[0]!,
      inputs: { pr: "42" },
    });

    expect(start.inputs).toEqual({ pr: "42" });
  });

  it("fails a waiting workflow call cleanly when the re-registered workflow removed that state", async () => {
    const host = createHost([review, caller]);
    const run = await host.engine.start({ workflowId: "caller" });
    const replacement = compileWorkflowYaml(`
id: caller
on: [{ event: manual.run, next: other }]
states:
  other: { kind: agent, prompt: other, on: { ok: success } }
`);
    host.engine.registerWorkflow(replacement);

    const updated = await host.engine.advance(run.id);

    expect(updated).toMatchObject({
      status: "failed",
      terminalReason: 'unknown state "call_review"',
    });
  });

  it("yields to a queued concurrency waiter before a looping step re-enters itself", async () => {
    const order: string[] = [];
    const runner = createFakeAgentRunner((request) => {
      order.push(request.runId);
      return { status: "running", executionId: request.executionId };
    });
    const concurrentLoop = `
id: fair
on: [{ event: manual.run, next: work }]
states:
  work:
    kind: agent
    prompt: work
    concurrency: 1
    max_loops: 3
    outcomes: [again, done]
    on: { again: work, done: success }
    on_max_loops_exceeded: failed
`;
    const host = createHost([concurrentLoop], { engine: { runner } });
    // Hold first in flight while second and third queue behind concurrency: 1.
    const first = await host.engine.start({ workflowId: "fair" });
    const second = await host.engine.start({ workflowId: "fair" });
    const third = await host.engine.start({ workflowId: "fair" });
    expect(second.status).toBe("waiting");
    expect(third.status).toBe("waiting");

    const responses = new Map<string, ("again" | "done")[]>([
      [second.id, ["again", "done"]],
      [third.id, ["done"]],
    ]);
    runner.setHandler((request) => {
      order.push(request.runId);
      const outcome = responses.get(request.runId)?.shift() ?? "done";
      return { status: "completed", outcome };
    });
    // Completing first wakes second; second synchronously loops (`again`) and must yield to third.
    await host.engine.completeAgentStep({
      runId: first.id,
      executionId: first.attempts[0]!.executionId,
      outcome: "done",
    });

    expect(order).toEqual([first.id, second.id, third.id, second.id]);
    expect((await host.load(first.id)).status).toBe("succeeded");
    expect((await host.load(second.id)).status).toBe("succeeded");
    expect((await host.load(third.id)).status).toBe("succeeded");
  });

  it("still expires other timers in the same tick when one gate expiry callback rejects", async () => {
    const baseGates = createFakeGateSink();
    const flakyGates = {
      ...baseGates,
      async onGateExpired() {
        throw new Error("sink down");
      },
    };
    const sleeper = `
id: sleeper
on: [{ event: manual.run, next: nap }]
states:
  nap: { kind: sleep, duration: 1m, on: { done: success } }
`;
    const host = createHost([gateToOutput, sleeper], { engine: { gates: flakyGates } });
    await host.engine.start({ workflowId: "gate_out" });
    const sleepRun = await host.engine.start({ workflowId: "sleeper" });
    host.clock.advance(60_000);

    await expect(host.engine.tick()).rejects.toThrow("sink down");

    expect((await host.load(sleepRun.id)).status).toBe("succeeded");
  });
});

// Keep SettleStepAttemptInput type exercised by tests.
const _settleTypeCheck: SettleStepAttemptInput["next"] = { kind: "none" };
void _settleTypeCheck;
